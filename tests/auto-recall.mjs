// 自动召回（ZCode semantic recall）：每轮真人输入后用一次选择器挑最多 5 条记忆，
// 把正文作为 runtime-context/form=recall 消息推进 next-step inbox。
// 覆盖：注入形状、已召回去重、字符预算、短输入/斜杠命令跳过、换轮丢弃、
// 回合结束撤回、选择器失败退回关键词、设置页 autoRecall 开关、
// 行号回答（v1.4.2）、max-tokens 截断抢救与双倍重试。
// 用法: node tests/auto-recall.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const ok = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra === undefined ? "" : ` (got ${JSON.stringify(extra).slice(0, 400)})`));
};
const eq = (a, b, msg) => ok(a === b, `${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

const root = mkdtempSync(join(tmpdir(), "zcm-recall-"));
const cwd = join(mkdtempSync(join(tmpdir(), "zcm-recallc-")), "proj");
mkdirSync(cwd, { recursive: true });

// 与插件 projectHash 一致：win32 小写、反斜杠、去尾分隔符；POSIX 保留大小写。
function hashFor(p) {
  const s = String(p);
  const norm =
    process.platform === "win32"
      ? s.replace(/\//g, "\\").toLowerCase().replace(/\\+$/, "")
      : s.replace(/\\/g, "/").replace(/\/+$/, "");
  return createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 16);
}

const memDir = join(root, "projects", `zcode-${hashFor(cwd)}`, "memory");
mkdirSync(memDir, { recursive: true });
function seed(slug, title, desc, body, mtime) {
  const file = join(memDir, `${slug}.md`);
  writeFileSync(file, `---\nname: ${slug}\ndescription: ${desc}\ntype: project\n---\n\n${body}\n`, "utf8");
  return file;
}
seed("net-tools", "网络工具", "排查断网和代理的工具", "断网时先查 vgate0，再用 sing-box 的 2080 端口验证。".repeat(4));
seed("android-build", "安卓构建", "D 盘构建链与镜像", "JDK17 + SDK36 + Gradle8.13，华为镜像。".repeat(4));
seed("unrelated", "无关条目", "完全不同的主题", "午饭吃什么。".repeat(30));
writeFileSync(join(memDir, "MEMORY.md"), [
  "- [网络工具](net-tools.md) — 排查断网",
  "- [安卓构建](android-build.md) — 构建链",
  "- [无关条目](unrelated.md) — 无关",
  "",
].join("\n"), "utf8");

// 主根 foo（用于跨根同名冲突）与含镜像 net-tools 的外部只读根。
writeFileSync(join(memDir, "foo.md"), "---\nname: foo\ndescription: 主根 foo\n---\n\nMAIN-FOO\n", "utf8");
const extRoot = mkdtempSync(join(tmpdir(), "zcm-recall-ext-"));
const extMem = join(extRoot, "projects", `zcode-${hashFor(cwd)}`, "memory");
mkdirSync(extMem, { recursive: true });
writeFileSync(join(extMem, "foo.md"), "---\nname: foo\ndescription: 外部 foo\n---\n\nEXT-FOO\n", "utf8");
// 与主根 net-tools 同名同正文：清单/注入只应保留一份（可写主根优先）。
writeFileSync(
  join(extMem, "net-tools.md"),
  `---\nname: net-tools\ndescription: 排查断网和代理的工具\ntype: project\n---\n\n${"断网时先查 vgate0，再用 sing-box 的 2080 端口验证。".repeat(4)}\n`,
  "utf8",
);

/** 最小宿主：事件、工具、命令、llm、agents、设置路由。 */
function makeCtx({ llm, agents } = {}) {
  const reg = { handlers: new Map(), tools: [], commands: [], route: null, calls: [] };
  const ctx = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: (d) => reg.tools.push(d) },
    commands: { register: (c) => reg.commands.push(c) },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    get: (name) => (name === "agents" ? agents : undefined),
    llm: {
      stream: llm || async function* () {
        yield { type: "finish", reason: { kind: "stop" } };
      },
    },
    inject: (names, cb) => cb({
      webServer: { register: (r) => { reg.route = r; return () => {}; } },
      effect: (fn) => fn(),
      logger: { warn: () => {} },
    }),
    effect: (fn) => fn(),
    logger: { warn: () => {} },
  };
  const emit = (ev, ...args) => { for (const fn of reg.handlers.get(ev) || []) fn(...args); };
  const call = (method, body) => new Promise((resolve) => {
    const headers = { host: "127.0.0.1:3210", "content-type": "application/json" };
    const req = {
      method,
      url: "/dsh-zcode-memory-api",
      headers,
      socket: { remoteAddress: "127.0.0.1" },
      async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); },
    };
    const res = {
      writeHead(s) { this.status = s; },
      end(c) { resolve({ status: this.status, body: JSON.parse(String(c || "null")) }); },
    };
    reg.route.handler(req, res);
  });
  return { ctx, reg, emit, call };
}

function sessionOf(id = "sess-recall", cwdOverride = cwd) {
  return { header: { id, cwd: cwdOverride, createdAt: "2026-12-07T08:00:00.000Z", origin: "user", delegationDepth: 0 } };
}
function agentOf(session) {
  const state = { status: "running", inserted: [], removed: [] };
  const agent = {
    session,
    status: "running",
    model: { current: () => ({ provider: "mock", model: "mock-1" }) },
    inbox: {
      nextTurn: [],
      nextStep: [],
      prepend: (target, message) => { state.inserted.push({ target, message }); agent.inbox.nextStep.unshift(message); },
      remove: (id) => { state.removed.push(id); return true; },
      clear: () => {},
    },
    runMaintenance: async (fn) => fn(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  };
  Object.defineProperty(agent, "_state", { value: state });
  return agent;
}
const tick = (ms = 90) => new Promise((r) => setTimeout(r, ms));

function selectorLlm(names, calls) {
  return async function* (options) {
    calls.push(options);
    yield { type: "text-delta", text: JSON.stringify({ selected_memories: names }) };
    yield { type: "finish", reason: { kind: "stop" } };
  };
}

// ---- A. 基本注入 + 去重 + 预算 ----
{
  const calls = [];
  const session = sessionOf();
  const agent = agentOf(session);
  const agents = { get: (id) => (id === session.header.id ? agent : undefined), list: () => [agent] };
  const { ctx, reg, emit, call } = makeCtx({ llm: selectorLlm(["net-tools.md"], calls), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true, autoRecallMinChars: 2 });

  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, {
    type: "user/message", seq: 2,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "断网了，之前是怎么排查的？" }] },
  });
  await tick();

  eq(calls.length, 1, "selector should be called once");
  const prompt = JSON.stringify(calls[0]);
  ok(prompt.includes("net-tools.md"), "manifest should list candidate filenames", prompt.slice(0, 300));
  eq(agent._state.inserted.length, 1, "one recall message injected");
  const msg = agent._state.inserted[0]?.message;
  eq(msg?.role, "user", "recall message role");
  eq(msg?.source?.kind, "runtime-context", "recall source kind");
  eq(msg?.source?.form, "recall", "recall source form");
  eq(agent._state.inserted[0]?.target, "next-step", "recall goes to next-step");
  const text = msg?.content?.[0]?.text || "";
  ok(text.startsWith("Retrieved for possible relevance"), "recall preamble", text.slice(0, 120));
  ok(text.includes("Memory: net-tools.md:"), "recall header uses rel path", text.slice(0, 300));
  ok(!text.includes("android-build.md"), "only picked memories are injected");
  ok(!!msg?.id, "message must carry an id");

  // 同一文件再次被选中：已召回，不重复注入，也不再调用模型？仍会调用但结果被过滤。
  const before = agent._state.inserted.length;
  emit("session/event", session, { type: "turn/start", seq: 3, data: { turn: 2 } });
  emit("session/event", session, {
    type: "user/message", seq: 4,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "再把断网那条给我看看" }] },
  });
  await tick();
  eq(agent._state.inserted.length, before, "already recalled file must not be injected twice");

  // 设置页：autoRecall 可单独开关，且不覆盖 enabled。
  const get0 = await call("GET");
  eq(get0.body.enabled, true, "GET enabled");
  eq(get0.body.autoRecall, true, "GET autoRecall");
  eq(get0.body.stateAutoRecall, null, "stateAutoRecall follows profile");
  await call("POST", { enabled: true });
  const off = await call("POST", { autoRecall: false });
  eq(off.status, 200, "POST autoRecall false");
  eq(off.body.autoRecall, false, "effective autoRecall false");
  eq(off.body.enabled, true, "enabled must be preserved");
  const file = JSON.parse(readFileSync(join(root, "_settings.json"), "utf8"));
  eq(file.autoRecall, false, "state file persists autoRecall");
  eq(file.enabled, true, "state file preserves enabled");
  const get1 = await call("GET");
  eq(get1.body.autoRecall, false, "GET reflects autoRecall off");
  const bad = await call("POST", { autoRecall: "yes" });
  eq(bad.status, 400, "non-boolean autoRecall must be 400");
  const empty = await call("POST", {});
  eq(empty.status, 400, "empty patch must be 400");

  // 重新打开，给预算/换轮测试留一个干净状态。
  await call("POST", { autoRecall: true });
  ok(!!reg.route, "settings route registered");
}

// ---- B. 短输入 / 斜杠命令 / 子代理不触发 ----
{
  const calls = [];
  const session = sessionOf("sess-skip");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit } = makeCtx({ llm: selectorLlm(["net-tools.md"], calls), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true, autoRecallMinChars: 3 });

  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "好" }] } });
  emit("session/event", session, { type: "user/message", seq: 3, data: { source: { kind: "user" }, content: [{ type: "text", text: "/memory list" }] } });
  await tick();
  eq(calls.length, 0, "short input and slash commands must not call the selector");
  eq(agent._state.inserted.length, 0, "no injection for skipped inputs");

  // 子代理会话：不召回。
  const sub = sessionOf("sess-sub");
  sub.header.origin = "subagent";
  const subAgent = agentOf(sub);
  const { ctx: ctx2, emit: emit2 } = makeCtx({ llm: selectorLlm(["net-tools.md"], calls), agents: { get: () => subAgent, list: () => [subAgent] } });
  mod.apply(ctx2, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit2("session/event", sub, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit2("session/event", sub, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "给自己记一条" }] } });
  await tick();
  eq(calls.length, 0, "subagent sessions must not recall");
}

// ---- C. 换轮后返回：丢弃，不注入 ----
{
  let release;
  const session = sessionOf("sess-turn");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const llm = async function* (options) {
    await new Promise((r) => { release = r; });
    yield { type: "text-delta", text: JSON.stringify({ selected_memories: ["net-tools.md"] }) };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const { ctx, emit } = makeCtx({ llm, agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "这个项目怎么构建？" }] } });
  await tick(30);
  ok(typeof release === "function", "selector should be in flight");
  emit("session/event", session, { type: "turn/start", seq: 3, data: { turn: 2 } });
  release();
  await tick();
  eq(agent._state.inserted.length, 0, "recall resolving after the turn changed must be dropped");
}

// ---- D. 回合结束：撤回未领取的消息 ----
{
  const session = sessionOf("sess-stop");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit } = makeCtx({ llm: selectorLlm(["net-tools.md"], []), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网了怎么查？" }] } });
  await tick();
  eq(agent._state.inserted.length, 1, "message injected before turn stop");
  const id = agent._state.inserted[0].message.id;
  emit("agent/turn-stopping", { agent });
  ok(agent._state.removed.includes(id), "unclaimed recall must be removed on turn stop");
}

// ---- E. 选择器失败 → 关键词兜底 ----
{
  const session = sessionOf("sess-fallback");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const calls = [];
  const llm = async function* (options) {
    calls.push(options);
    throw new Error("provider down");
  };
  const { ctx, emit } = makeCtx({ llm, agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "安卓构建链是什么？" }] } });
  await tick(140);
  eq(calls.length, 1, "non-max-tokens failure must not be retried");
  eq(agent._state.inserted.length, 1, "keyword fallback should inject when selector fails");
  const text = agent._state.inserted[0]?.message?.content?.[0]?.text || "";
  ok(text.includes("Memory: android-build.md:"), "fallback should pick the keyword-matched memory", text.slice(0, 300));
}

// ---- F. 字符预算：总预算耗尽后不再注入 ----
{
  const session = sessionOf("sess-budget");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const calls = [];
  const { ctx, emit } = makeCtx({ llm: selectorLlm(["net-tools.md", "android-build.md"], calls), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true, autoRecallTotalChars: 260, autoRecallPerFileChars: 4096 });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网和构建链都说说" }] } });
  await tick();
  const injected = agent._state.inserted.map((x) => x.message.content[0].text).join("\n");
  ok(injected.length <= 260 || injected.length === 0, "injected text must fit the per-session budget", injected.length);
  const before = agent._state.inserted.length;
  emit("session/event", session, { type: "turn/start", seq: 3, data: { turn: 2 } });
  emit("session/event", session, { type: "user/message", seq: 4, data: { source: { kind: "user" }, content: [{ type: "text", text: "还有别的吗？" }] } });
  await tick();
  eq(agent._state.inserted.length, before, "budget exhaustion must stop further recall");
}

// ---- G. 跨根同名：裸文件名冲突不注入，唯一键精确命中主根 ----
{
  const calls = [];
  const session = sessionOf("sess-collide");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit } = makeCtx({ llm: selectorLlm(["foo.md"], calls), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true, extraReadRoots: [{ root: extRoot, cwd }] });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "看看 foo 那条记忆" }] } });
  await tick();
  eq(agent._state.inserted.length, 0, "ambiguous bare filename must not inject a guess");

  const session2 = sessionOf("sess-collide-key");
  const agent2 = agentOf(session2);
  const agents2 = { get: () => agent2, list: () => [agent2] };
  const calls2 = [];
  const { ctx: ctx2, emit: emit2 } = makeCtx({ llm: selectorLlm(["main:project:foo.md"], calls2), agents: agents2 });
  mod.apply(ctx2, { memoriesRoot: root, enabled: true, autoRecall: true, extraReadRoots: [{ root: extRoot, cwd }] });
  emit2("session/event", session2, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit2("session/event", session2, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "看看 foo 那条记忆" }] } });
  await tick();
  eq(agent2._state.inserted.length, 1, "unique key must resolve");
  const body = agent2._state.inserted[0]?.message?.content?.[0]?.text || "";
  ok(body.includes("MAIN-FOO"), "unique key must pick the main-root copy", body.slice(0, 300));
  ok(!body.includes("EXT-FOO"), "must not pick the external same-name copy");
}

// ---- H. 清单字符预算：只把最新能装下的条目交给选择器 ----
{
  const calls = [];
  const session = sessionOf("sess-manifest-budget");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit } = makeCtx({ llm: selectorLlm([], calls), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true, autoRecallManifestChars: 240 });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网排查要点" }] } });
  await tick();
  eq(calls.length, 1, "selector should still be called");
  const text = calls[0]?.messages?.[0]?.content?.[0]?.text || "";
  const manifest = text.split("\n\nSelect memories relevant to:")[0].replace(/^Available memories:\n/, "");
  ok(manifest.length <= 240 + 2, "manifest must respect autoRecallManifestChars", manifest.length);
  ok(manifest.trim().split("\n").length >= 1, "at least one manifest line should fit");
  // 空数组 = 模型明确说「都不相关」：不能再走关键词兜底（这条查询本来会命中 net-tools）。
  eq(agent._state.inserted.length, 0, "empty selection must inject nothing, not fall back to keywords");
}

// ---- I. claimed 的消息不再从 turn-stopping 撤回 ----
{
  const session = sessionOf("sess-claimed");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit } = makeCtx({ llm: selectorLlm(["net-tools.md"], []), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网怎么查？" }] } });
  await tick();
  const msg = agent._state.inserted[0]?.message;
  ok(!!msg, "recall injected before claim");
  emit("agent/inbox/claimed", { agent, message: msg, turn: 1 });
  emit("agent/turn-stopping", { agent });
  ok(!agent._state.removed.includes(msg.id), "claimed message must not be removed on turn stop");
}

// ---- J. 跨进程关掉 autoRecall：在途选择器被 abort，不再注入 ----
{
  let release;
  const session = sessionOf("sess-disable");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const llm = async function* () {
    await new Promise((r) => { release = r; });
    yield { type: "text-delta", text: JSON.stringify({ selected_memories: ["net-tools.md"] }) };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const { ctx, emit, call } = makeCtx({ llm, agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网怎么查？" }] } });
  await tick(30);
  ok(typeof release === "function", "selector should be in flight");
  const off = await call("POST", { autoRecall: false });
  eq(off.body.autoRecall, false, "autoRecall turned off");
  release();
  await tick();
  eq(agent._state.inserted.length, 0, "in-flight recall must be aborted when autoRecall is turned off");
  await call("POST", { autoRecall: true });
}

// ---- K. 跨根镜像折叠：同名同正文的只读副本不重复进清单 ----
{
  const calls = [];
  const session = sessionOf("sess-mirror");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit } = makeCtx({ llm: selectorLlm([], calls), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true, extraReadRoots: [{ root: extRoot, cwd }] });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网排查要点" }] } });
  await tick();
  const text = calls[0]?.messages?.[0]?.content?.[0]?.text || "";
  const manifest = text.split("\n\nSelect memories relevant to:")[0];
  const hits = (manifest.match(/net-tools\.md/g) || []).length;
  eq(hits, 1, "mirror copy must be folded to one manifest line", hits);
  ok(manifest.includes("main:project:net-tools.md"), "fold keeps the writable main copy", manifest.slice(0, 300));
}

// ---- L. 行号回答：清单带 #n，模型只回数字也能精确命中 ----
{
  const calls = [];
  const session = sessionOf("sess-index");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const llm = async function* (options) {
    calls.push(options);
    const text = options.messages[0].content[0].text;
    const line = text.split("\n").find((l) => l.includes("android-build.md"));
    const n = Number((line.match(/^-\s+#(\d+)/) || [])[1]);
    yield { type: "text-delta", text: JSON.stringify({ selected: [n] }) };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const { ctx, emit } = makeCtx({ llm, agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  // 查询与任何条目都没有关键词重叠：命中只能来自行号解析，不可能是关键词兜底。
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "zzzqqq" }] } });
  await tick();
  eq(calls.length, 1, "numbered selector should be called once");
  const manifest = calls[0]?.messages?.[0]?.content?.[0]?.text || "";
  ok(/- #1 /.test(manifest), "manifest lines must carry 1-based numbers", manifest.split("\n")[1]);
  ok(String(calls[0]?.system || "").includes('"selected"'), "system prompt must ask for the selected array");
  eq(agent._state.inserted.length, 1, "numbered answer must resolve to a memory");
  const text = agent._state.inserted[0]?.message?.content?.[0]?.text || "";
  ok(text.includes("Memory: android-build.md:"), "number must map to the matching line", text.slice(0, 200));
  ok(!text.includes("net-tools.md"), "must not inject an unrelated numbered line");

  // 越界行号：明确回答但解析不到条目 → 不注入，也不再走关键词兜底。
  const session2 = sessionOf("sess-index-oob");
  const agent2 = agentOf(session2);
  const agents2 = { get: () => agent2, list: () => [agent2] };
  const calls2 = [];
  const llm2 = async function* (options) {
    calls2.push(options);
    yield { type: "text-delta", text: JSON.stringify({ selected: [99] }) };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const { ctx: ctx2, emit: emit2 } = makeCtx({ llm: llm2, agents: agents2 });
  mod.apply(ctx2, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit2("session/event", session2, { type: "turn/start", seq: 1, data: { turn: 1 } });
  // 这条查询能被关键词命中：若越界行号错误地触发兜底，注入数会变成 1。
  emit2("session/event", session2, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网怎么查？" }] } });
  await tick();
  eq(calls2.length, 1, "out-of-range answer must not be retried");
  eq(agent2._state.inserted.length, 0, "out-of-range line number must not guess or fall back");
}

// ---- M. 截断但可抢救：max-tokens 的 partial 里完整元素直接用，不重试 ----
{
  const calls = [];
  const session = sessionOf("sess-salvage");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const llm = async function* (options) {
    calls.push(options);
    const text = options.messages[0].content[0].text;
    const line = text.split("\n").find((l) => l.includes("net-tools.md"));
    const n = Number((line.match(/^-\s+#(\d+)/) || [])[1]);
    // 走真实的 streamLlmTurn：先吐正文、再以 max-tokens 结束。这样测的是宿主 finish
    // 路径 + error.partial 的集成，而不是手搓一个假 partial。
    yield { type: "text-delta", text: `{"selected":[${n},` }; // 逗号在，数组没闭合
    yield { type: "finish", reason: { kind: "max-tokens" } };
  };  const { ctx, emit } = makeCtx({ llm, agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "zzzqqq" }] } });
  await tick();
  eq(calls.length, 1, "salvaged selection must not trigger a retry");
  eq(agent._state.inserted.length, 1, "salvaged partial answer must still inject");
  const text = agent._state.inserted[0]?.message?.content?.[0]?.text || "";
  ok(text.includes("Memory: net-tools.md:"), "salvage must resolve the complete element");
}

// ---- N. 预算被思考吃光：无 partial 时双倍预算重试一次 ----
{
  const calls = [];
  const session = sessionOf("sess-retry");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  let n = 0;
  const llm = async function* (options) {
    calls.push(options);
    const text = options.messages[0].content[0].text;
    const line = text.split("\n").find((l) => l.includes("android-build.md"));
    n = Number((line.match(/^-\s+#(\d+)/) || [])[1]);
    if (calls.length === 1) {
      yield { type: "finish", reason: { kind: "max-tokens" } };
      return;
    }
    yield { type: "text-delta", text: JSON.stringify({ selected: [n] }) };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const { ctx, emit } = makeCtx({ llm, agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "zzzqqq" }] } });
  await tick(160);
  eq(calls.length, 2, "max-tokens without salvage must retry exactly once");
  eq(calls[0]?.maxTokens, 800, "first attempt budget");
  eq(calls[1]?.maxTokens, 1600, "retry must double the budget");
  eq(agent._state.inserted.length, 1, "retry success must inject");
  const text = agent._state.inserted[0]?.message?.content?.[0]?.text || "";
  ok(text.includes("Memory: android-build.md:"), "retried answer must resolve", text.slice(0, 200));
}

// ---- O. 截断在数字中间：不猜行号，交给关键词兜底（此处关键词也命中不到） ----
{
  const calls = [];
  const session = sessionOf("sess-truncated-num");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const llm = async function* (options) {
    calls.push(options);
    // 真实 finish 路径：正文停在数字中间（可能是 1，也可能是 17）。
    yield { type: "text-delta", text: '{"selected":[1' };
    yield { type: "finish", reason: { kind: "max-tokens" } };
  };
  const { ctx, emit } = makeCtx({ llm, agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "zzzqqq" }] } });
  await tick(160);
  eq(calls.length, 2, "unparseable truncation must use the retry budget");
  eq(agent._state.inserted.length, 0, "half-written index must never be guessed into a memory");
}

// ---- P. profile 没写 autoRecall：设置页偏好能把默认 false 打开，且坏状态文件不丢另一字段 ----
{
  try { rmSync(join(root, "_settings.json"), { force: true }); } catch {}
  const calls = [];
  const session = sessionOf("sess-profile-default");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit, call } = makeCtx({ llm: selectorLlm([], calls), agents });
  // 注意：config 里**没有** autoRecall 键（等价于新装 profile）。
  mod.apply(ctx, { memoriesRoot: root, enabled: true });
  const g0 = await call("GET");
  ok(g0.body.configAutoRecall !== false, "profile 未写 autoRecall 不能被当成硬关闭", g0.body.configAutoRecall);
  eq(g0.body.autoRecall, false, "默认仍然是关");
  const on = await call("POST", { autoRecall: true });
  eq(on.body.autoRecall, true, "设置页偏好应能打开默认关闭的 autoRecall");

  // 坏状态文件：只 POST 一个字段，另一个字段要用当前有效值补齐，不能写出缺键文件。
  writeFileSync(join(root, "_settings.json"), "{broken", "utf8");
  const off = await call("POST", { autoRecall: false });
  eq(off.body.autoRecall, false, "坏文件时 autoRecall 仍按请求生效");
  const file = JSON.parse(readFileSync(join(root, "_settings.json"), "utf8"));
  eq(typeof file.enabled, "boolean", "坏文件重写后 enabled 不应丢键", Object.keys(file));
  eq(typeof file.autoRecall, "boolean", "坏文件重写后 autoRecall 应落盘", Object.keys(file));
  // 恢复偏好，后面的组要的是开启态（设置文件跨组共享）。
  await call("POST", { autoRecall: true, enabled: true });
}

// ---- Q. 撤回未领取的召回：recalled 回滚，下一轮还能再召回 ----
{
  const calls = [];
  const session = sessionOf("sess-rollback");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit } = makeCtx({ llm: selectorLlm(["net-tools.md"], calls), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网怎么查？" }] } });
  await tick();
  eq(agent._state.inserted.length, 1, "first turn injects");
  emit("agent/turn-stopping", { agent });
  ok(agent._state.removed.includes(agent._state.inserted[0].message.id), "unclaimed message removed");
  emit("session/event", session, { type: "turn/start", seq: 3, data: { turn: 2 } });
  emit("session/event", session, { type: "user/message", seq: 4, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网怎么查？" }] } });
  await tick();
  eq(agent._state.inserted.length, 2, "withdrawn recall must be available again next turn");
}

// ---- R. 关闭 autoRecall：已排队未领取的召回消息要撤掉 ----
{
  const session = sessionOf("sess-drop-on-off");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit, call } = makeCtx({ llm: selectorLlm(["net-tools.md"], []), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网怎么查？" }] } });
  await tick();
  const id = agent._state.inserted[0]?.message?.id;
  ok(!!id, "recall injected before turning off");
  const off = await call("POST", { autoRecall: false });
  eq(off.body.autoRecall, false, "autoRecall off");
  ok(agent._state.removed.includes(id), "queued recall must be removed when autoRecall is turned off");
  await call("POST", { autoRecall: true });
}

// ---- S. 半截字符串里的 `]` 不当作数组结束（复查 F2）----
{
  writeFileSync(
    join(memDir, "build2.md"),
    "---\nname: build2\ndescription: 第二个构建条目\ntype: project\n---\n\nBUILD2-BODY\n",
    "utf8",
  );
  const calls = [];
  const session = sessionOf("sess-bracket");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const llm = async function* (options) {
    calls.push(options);
    // 字符串里的 `]` 不是数组结束；旧解析会从 `"build2` 里捞到名字并注入错误条目。
    yield { type: "text-delta", text: '{"selected_memories":["build2],' };
    yield { type: "finish", reason: { kind: "max-tokens" } };
  };
  const { ctx, emit } = makeCtx({ llm, agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "zzzqqq" }] } });
  await tick(160);
  eq(calls.length, 2, "unterminated string yields no token; it must retry");
  eq(agent._state.inserted.length, 0, "`]` inside a string must not close the array");
}

// ---- T. 清单预算小到一行都装不下：仍保留最新一条，不能静默关死（复查 F3）----
{
  const calls = [];
  const session = sessionOf("sess-tiny-manifest");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit } = makeCtx({ llm: selectorLlm([1], calls), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true, autoRecallManifestChars: 40 });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网怎么查？" }] } });
  await tick();
  eq(calls.length, 1, "tiny manifest budget must still call the selector");
  const manifest = (calls[0]?.messages?.[0]?.content?.[0]?.text || "").split("\n\nSelect memories relevant to:")[0];
  ok(manifest.includes("#1 "), "at least the newest entry must stay in the manifest", manifest.slice(0, 120));
  eq(agent._state.inserted.length, 1, "one entry must still be selectable");
}

// ---- U. 纯数字文件名不会被当成行号（复查 F7）----
{
  writeFileSync(join(memDir, "2024.md"), "---\nname: 2024\ndescription: 年度归档\ntype: reference\n---\n\nYEAR-MEM\n", "utf8");
  const calls = [];
  const session = sessionOf("sess-numeric-name");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit } = makeCtx({ llm: selectorLlm(["2024"], calls), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "zzzqqq" }] } });
  await tick();
  eq(agent._state.inserted.length, 1, "numeric string must resolve as a name");
  ok(agent._state.inserted[0].message.content[0].text.includes("YEAR-MEM"), "numeric name must pick that file, not index 2024");
}

// ---- V. 非 max-tokens 失败的 partial 不采信（复查 F9）----
{
  const calls = [];
  const session = sessionOf("sess-bad-partial");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const llm = async function* (options) {
    calls.push(options);
    const error = new Error("provider down");
    error.partial = '{"selected":[1]}'; // 结构完整，但这次调用是失败的
    throw error;
  };
  const { ctx, emit } = makeCtx({ llm, agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网怎么查？" }] } });
  await tick(140);
  eq(calls.length, 1, "provider failure must not be retried");
  const text = agent._state.inserted[0]?.message?.content?.[0]?.text || "";
  ok(text.includes("Memory: net-tools.md:"), "failed call must fall back to keywords, not salvage its partial", text.slice(0, 200));
}

// ---- W. 撤回后字符预算也回滚（复查 F13）----
{
  const calls = [];
  const names = ["net-tools.md"];
  const session = sessionOf("sess-chars-rollback");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit } = makeCtx({ llm: selectorLlm(names, calls), agents });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true, autoRecallTotalChars: 400 });
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, { type: "user/message", seq: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "断网怎么查？" }] } });
  await tick();
  eq(agent._state.inserted.length, 1, "first turn injects");
  emit("agent/turn-stopping", { agent });
  names[0] = "android-build.md";
  emit("session/event", session, { type: "turn/start", seq: 3, data: { turn: 2 } });
  emit("session/event", session, { type: "user/message", seq: 4, data: { source: { kind: "user" }, content: [{ type: "text", text: "安卓构建链是什么？" }] } });
  await tick();
  eq(agent._state.inserted.length, 2, "withdrawn recall must return its character budget");
}

// ---- Z. autoRecallSelector:"keyword"：不调模型、毫秒级注入，并有计数可查 ----
// 选择器（模型）要 1–3 秒，单步回答的回合经常等不到；关键词模式是「提高注入率」的开关。
{
  const calls = [];
  const session = sessionOf("sess-keyword");
  const agent = agentOf(session);
  const agents = { get: () => agent, list: () => [agent] };
  const { ctx, emit, call } = makeCtx({ llm: selectorLlm(["net-tools.md"], calls), agents });
  // 大小写归一：KEYWORD 也应走本地打分。
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: true, autoRecallSelector: "KEYWORD" });
  const before = ((await call("GET")).body || {}).autoRecallStats || {};
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, {
    type: "user/message", seq: 2,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "断网时先查什么？" }] },
  });
  await tick();
  eq(calls.length, 0, "keyword 模式不得调用选择器模型");
  eq(agent._state.inserted.length, 1, "keyword 模式应注入本地打分的命中");
  const after = ((await call("GET")).body || {}).autoRecallStats || {};
  eq((after.turns || 0) - (before.turns || 0), 1, "turns 计数应 +1");
  eq((after.injected || 0) - (before.injected || 0), 1, "injected 计数应 +1");
  ok((after.keywordHits || 0) - (before.keywordHits || 0) >= 1, "keywordHits 计数应 +1", after);
  eq(after.lastInjectedAt > 0, true, "lastInjectedAt 应被记录");
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
try { rmSync(root, { recursive: true, force: true }); } catch {}
try { rmSync(extRoot, { recursive: true, force: true }); } catch {}
process.exit(fails.length ? 1 : 0);
