// 总开关的运行期语义：关闭期间不缓冲/不补抽、在途抽取不落盘、开关即时撤/补授权。
// 用法: node tests/settings-disable.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, basename } from "node:path";
import { createHash } from "node:crypto";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const root = mkdtempSync(join(tmpdir(), "zcm-off-"));
const cwd = mkdtempSync(join(tmpdir(), "zcm-offc-"));
const fails = [];
const ok = (c, m, e) => { if (!c) fails.push(m + (e === undefined ? "" : ` :: ${String(e).slice(0, 300)}`)); };

function mdFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) mdFiles(full, out);
    else if (ent.name.endsWith(".md")) out.push(full);
  }
  return out;
}

/** 记录 sections/tools/handlers，并把设置路由抓出来。 */
function makeCtx({ agents, policy, llm } = {}) {
  const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map(), route: null, prompt: [] };
  const ctx = {
    systemPrompt: { section: (o) => reg.sections.push(o), context: (o) => reg.contexts.push(o) },
    tools: { register: (d) => reg.tools.push(d) },
    commands: { register: (c) => reg.commands.push(c) },
    get: (name) => (name === "sandboxPolicy" ? policy : name === "agents" ? agents : undefined),
    effect: (fn) => { fn(); },
    on: (ev, fn) => { if (!reg.handlers.has(ev)) reg.handlers.set(ev, []); reg.handlers.get(ev).push(fn); },
    inject: (names, cb) => cb({
      webServer: { register: (r) => { reg.route = r; return () => {}; } },
      effect: (fn) => fn(),
      logger: { warn: () => {} },
    }),
    llm: { stream: llm || (async function* () {}) },
    logger: { warn: () => {} },
  };
  const emit = (ev, ...args) => { for (const fn of reg.handlers.get(ev) || []) fn(...args); };
  const call = (method, body) => new Promise((resolve) => {
    const req = {
      method,
      url: "/dsh-zcode-memory-api",
      headers: { host: "127.0.0.1:3210", "content-type": "application/json" },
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

function sessionOf(id, dir = cwd) {
  return { header: { id, cwd: dir, createdAt: "2026-12-05T12:00:00.000Z", origin: "user", delegationDepth: 0 } };
}
function agentOf(session, overrides = {}) {
  return {
    session, status: "idle", inbox: { nextTurn: [], nextStep: [] },
    model: { current: () => ({ provider: "mock", model: "mock-1" }) },
    whenIdle: () => Promise.resolve(),
    runMaintenance: async (fn) => fn(new AbortController().signal),
    ...overrides,
  };
}

// ---- A. 关闭期间的对话不缓冲、重开后不补抽 ----
{
  const regPrompts = [];
  const { ctx, reg, emit, call } = makeCtx({
    llm: async function* (options) {
      regPrompts.push(JSON.stringify(options));
      yield { type: "text-delta", text: '{"writes":[]}' };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoExtractMinIntervalMs: 0 });
  const session = sessionOf("sess-off");
  const agent = agentOf(session);

  // 先走一个开启状态的回合：证明抽取链路确实会调用模型，避免“关闭期没出现”只是因为整条链路坏了。
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, {
    type: "user/message", seq: 2,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "ON_PERIOD_ALLOWED 开启期间这条应该进入抽取 prompt。" }] },
  });
  emit("agent/turn-stopping", { agent, turn: 1 });
  await new Promise((r) => setTimeout(r, 80));
  ok(regPrompts.length > 0, "on-period extraction should call the model", regPrompts.length);
  ok(regPrompts.some((p) => p.includes("ON_PERIOD_ALLOWED")), "on-period message should reach extraction", regPrompts);

  const off = await call("POST", { enabled: false });
  ok(off.body.enabled === false, "disable via API", off.body);

  // 关闭期间产生完整回合：内容不能被缓冲。
  emit("session/event", session, { type: "turn/start", seq: 10, data: { turn: 2 } });
  emit("session/event", session, {
    type: "user/message", seq: 11,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "OFF_PERIOD_SECRET 这是一段关闭期间产生、绝不该被抽取的私密内容。" }] },
  });
  emit("session/event", session, {
    type: "assistant/message", seq: 12,
    data: { turn: 2, message: { content: [{ type: "text", text: "OFF_PERIOD_REPLY 关闭期间的回复。" }] } },
  });
  emit("agent/turn-stopping", { agent, turn: 2 });

  // 状态文件损坏不能让关闭开关 fail-open：1s 内重读后仍必须保持关闭。
  writeFileSync(join(root, "_settings.json"), "{broken", "utf8");
  await new Promise((r) => setTimeout(r, 1200));
  const rules = reg.sections.find((x) => x.name === "zcode-memory-rules");
  ok(!!rules, "rules section missing");
  ok(rules.text({ agent: { session: { header: { cwd } } } }) === "", "corrupt state file must not re-enable memory");

  const on = await call("POST", { enabled: true });
  ok(on.body.enabled === true, "re-enable via API");

  // 重开后再走一个回合：不应把关闭期间的 10–12 补抽进去。
  emit("session/event", session, { type: "turn/start", seq: 13, data: { turn: 3 } });
  emit("session/event", session, {
    type: "user/message", seq: 14,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "这是重开后的正常消息，长度足够触发抽取判断。" }] },
  });
  emit("agent/turn-stopping", { agent, turn: 3 });
  await new Promise((r) => setTimeout(r, 80));

  ok(regPrompts.some((p) => p.includes("ON_PERIOD_ALLOWED")), "on-period extraction must have run", regPrompts.length);
  ok(regPrompts.every((p) => !p.includes("OFF_PERIOD_SECRET")), "off-period content must not reach extraction", regPrompts);
  ok(mdFiles(root).length === 0, "off-period turn must not write memory files", mdFiles(root));
}

// ---- B. 在途抽取遇到关闭：不落盘 ----
{
  let started = null;
  let release = null;
  const startedP = new Promise((r) => { started = r; });
  const gate = new Promise((r) => { release = r; });
  const { ctx, reg, emit, call } = makeCtx({
    llm: async function* () {
      started();
      await gate;
      yield {
        type: "text-delta",
        text: JSON.stringify({ writes: [{ op: "create", title: "关闭中抽取的条目", description: "不该落盘", body: "关闭后仍被写入了。" }] }),
      };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  });
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoExtractMinIntervalMs: 0, autoExtractToolAgent: false });
  const session = sessionOf("sess-inflight");
  const agent = agentOf(session);

  emit("session/event", session, { type: "turn/start", seq: 20, data: { turn: 1 } });
  emit("session/event", session, {
    type: "user/message", seq: 21,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "这是一段足够长的消息，用来启动一次后台抽取，然后在中途关闭开关。" }] },
  });
  emit("agent/turn-stopping", { agent, turn: 1 });
  await started; // 抽取已经发出模型请求
  const off = await call("POST", { enabled: false });
  ok(off.body.enabled === false, "disable while extraction is in flight");
  release(); // 模型在关闭后才返回
  await new Promise((r) => setTimeout(r, 120));

  ok(mdFiles(root).length === 0, "in-flight extraction must not write after disable", mdFiles(root));
  const state = JSON.parse(readFileSync(join(root, "_extract-state.json"), "utf8"));
  ok(!String(state.lastOutcome || "").includes("ok") || Number(state.written) === 0,
    "state must not report a successful write after disable", state);
}

// ---- C. 开关即时撤/补 sandbox 授权（不等 agent/status） ----
{
  const log = [];
  const policy = {
    registerWritableRoot(_s, dir) { log.push(`grant ${dir}`); return () => log.push(`dispose ${dir}`); },
  };
  const session = sessionOf("sess-grant");
  const agent = agentOf(session);
  const agents = { list: () => [agent] };
  const { ctx, reg, emit, call } = makeCtx({ agents, policy });
  // 前两个场景可能把共享状态文件留在关闭态；这里先恢复，避免 grant 被开关拦住。
  writeFileSync(join(root, "_settings.json"), JSON.stringify({ version: 1, enabled: true }), "utf8");
  mod.apply(ctx, { memoriesRoot: root, enabled: true, grantScope: "root" });
  emit("agent/created", { agent });
  ok(log.length === 1 && log[0].startsWith("grant"), "initial grant", log);
  const off = await call("POST", { enabled: false });
  ok(off.body.enabled === false, "disable");
  ok(log[log.length - 1].startsWith("dispose"), "disable must revoke immediately", log);
  const on = await call("POST", { enabled: true });
  ok(on.body.enabled === true, "enable");
  ok(log[log.length - 1].startsWith("grant"), "enable must re-grant immediately", log);
}

// ---- D. 直写守卫：开关状态文件永远拒绝；记忆 .md 在关闭时拒绝 ----
{
  const { ctx, reg, call } = makeCtx();
  mod.apply(ctx, { memoriesRoot: root, enabled: true });
  const handler = reg.handlers.get("tools/pre-execute")[0];
  ok(typeof handler === "function", "pre-execute guard missing");
  const session = sessionOf("sess-guard");
  const execOf = (p) => ({ name: "write", arguments: { path: p }, agent: { session } });
  const next = async () => undefined;

  const settingsPath = join(root, "_settings.json");
  const denySettings = await handler(execOf(settingsPath), next);
  ok(denySettings && denySettings.kind === "deny", "direct write to _settings.json must be denied", denySettings);

  const memPath = join(root, "projects", "x", "memory", "note.md");
  const allowed = await handler(execOf(memPath), next);
  ok(!allowed || allowed.kind !== "deny", "memory write should be allowed while enabled", allowed);

  await call("POST", { enabled: false });
  const deniedOff = await handler(execOf(memPath), next);
  ok(deniedOff && deniedOff.kind === "deny", "memory write must be denied while disabled", deniedOff);
  await call("POST", { enabled: true });

  // shell 不能改控制面文件（best-effort）；普通命令不受影响。
  const bashDeny = await handler({ name: "bash", arguments: { command: "echo x > _settings.json" }, agent: { session } }, next);
  ok(bashDeny && bashDeny.kind === "deny", "shell write to _settings.json must be denied", bashDeny);
  const bashAllow = await handler({ name: "bash", arguments: { command: "echo hello" }, agent: { session } }, next);
  ok(!bashAllow || bashAllow.kind !== "deny", "unrelated shell command should pass", bashAllow);
}

// ---- E. 锁等待期间关闭：拿到锁后复查，不落盘 ----
{
  const rootE = mkdtempSync(join(tmpdir(), "zcm-off-lock-"));
  const cwdE = mkdtempSync(join(tmpdir(), "zcm-off-lockc-"));
  const norm = process.platform === "win32"
    ? resolve(cwdE).replace(/\//g, "\\").toLowerCase()
    : resolve(cwdE);
  const hash = createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 16);
  const dir = join(rootE, "projects", `${basename(cwdE)}-${hash}`, "memory");
  mkdirSync(dir, { recursive: true });
  // 预置一把未过期的锁：让 applyExtraction 在“检查开关之后、真正写盘之前”卡住。
  writeFileSync(join(dir, ".dsh-memory.lock"), `999999-${Date.now()}`, "utf8");

  let started = null;
  const startedP = new Promise((r) => { started = r; });
  const { ctx, reg, emit, call } = makeCtx({
    llm: async function* () {
      started();
      yield {
        type: "text-delta",
        text: JSON.stringify({ writes: [{ op: "create", title: "TOCTOU", description: "锁等待期间关闭", body: "不该落盘。" }] }),
      };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  });
  mod.apply(ctx, { memoriesRoot: rootE, enabled: true, autoExtractMinIntervalMs: 0, autoExtractToolAgent: false });
  const session = sessionOf("sess-lock", cwdE);
  const agent = agentOf(session);

  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, {
    type: "user/message", seq: 2,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "这条消息会触发抽取，并在锁等待期间被关闭开关。" }] },
  });
  emit("agent/turn-stopping", { agent, turn: 1 });
  await started;
  await new Promise((r) => setTimeout(r, 200)); // 让它进入 withLock 等待
  const off = await call("POST", { enabled: false });
  ok(off.body.enabled === false, "disable while waiting on lock");
  rmSync(join(dir, ".dsh-memory.lock"), { force: true });
  await new Promise((r) => setTimeout(r, 600));
  ok(mdFiles(rootE).length === 0, "close during lock wait must not write", mdFiles(rootE));
  try { rmSync(rootE, { recursive: true, force: true }); rmSync(cwdE, { recursive: true, force: true }); } catch {}
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
if (!fails.length) {
  try { rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); } catch {}
}
process.exit(fails.length ? 1 : 0);
