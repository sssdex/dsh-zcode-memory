// P4（2026-12-05）抽取成本默认值：
//   1. autoExtractMinIntervalMs 默认 300000（5 分钟合并一次，不再每个回合都抽）。
//   2. 默认配置下两个紧邻回合：第二个必须跳过，且 status 记 lastSkipReason="interval"。
//   3. 间隔过后再把两个回合的对话一起抽（跳过不动游标，消息不能丢）。
//   4. memory_save / memory_update 的 body 超过 6000 字符要被截断并明确提示。
//   5. memory_recall 默认单条正文 2500 字符（recallBodyChars）。
// 用法: node extract-cost.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 400)}` : ""));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeHarness(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "zcm-cost-"));
  const cwd = mkdtempSync(join(tmpdir(), "zcm-cost-cwd-"));
  const seen = [];
  const reg = { handlers: new Map(), tools: [] };
  const ctx = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: (d) => reg.tools.push(d), schemas: () => [{ name: "write" }] },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: {
      stream: async function* (opts) {
        const text = (opts.messages || [])
          .map((m) => (Array.isArray(m.content) ? m.content : []).map((b) => b.text || "").join(""))
          .join("\n");
        seen.push(text);
        yield { type: "text-delta", text: JSON.stringify({ writes: [] }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    },
  };
  mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native", ...overrides });
  const emit = async (ev, ...args) => {
    for (const fn of reg.handlers.get(ev) || []) await fn(...args);
  };
  const session = { header: { id: "sess-cost", cwd, createdAt: "2026-12-05T11:00:00.000Z" } };
  const agent = {
    session,
    status: "idle",
    inbox: { nextTurn: [], nextStep: [] },
    model: { current: () => ({ provider: "mock", model: "mock-1" }) },
    whenIdle: () => Promise.resolve(),
    runMaintenance: async (fn) => fn(new AbortController().signal),
  };
  const statePath = join(root, "_extract-state.json");
  const state = () => {
    try {
      return JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      return null;
    }
  };
  let seq = 0;
  // 跑一个回合：turn/start → user 消息 →（工具结果）→ turn-stopping。
  const runTurn = async (turn, userText, toolTexts = []) => {
    await emit("session/event", session, { type: "turn/start", seq: ++seq, data: { turn } });
    await emit("session/event", session, {
      type: "user/message",
      seq: ++seq,
      data: { source: { kind: "user" }, content: [{ type: "text", text: userText }] },
    });
    let i = 0;
    for (const t of toolTexts) {
      i++;
      await emit("session/event", session, {
        type: "tool/result",
        seq: ++seq,
        data: { turn, message: { toolCallId: `c${turn}-${i}`, content: [{ type: "text", text: t }] } },
      });
    }
    const lastSeq = seq;
    await emit("agent/turn-stopping", { agent, turn });
    return lastSeq;
  };
  const waitFor = async (fn, ms = 4000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (fn()) return true;
      await sleep(10);
    }
    return false;
  };
  const cleanup = () => {
    try {
      rmSync(root, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    } catch {
      /* noop */
    }
  };
  const tool = (name) => reg.tools.find((t) => t.name === name);
  const exec = { agent: { session } };
  return { root, cwd, session, agent, seen, state, runTurn, waitFor, cleanup, tool, exec, emit };
}

// --- 1. 默认配置：紧邻两个回合，第二个必须跳过抽取，且状态可解释 ---
{
  const h = makeHarness();
  const s1 = await h.runTurn(1, "记住：这个项目的发布命令是 pnpm release，产物在 dist 目录。");
  const ok1 = await h.waitFor(() => (h.state()?.cursorBySession?.["sess-cost"]?.seq || 0) >= s1);
  check(ok1, "1: 第一回合应当抽取并把游标推进到本回合末条", h.state());
  check(h.seen.length === 1, `1: 第一回合应有 1 次抽取调用（实际 ${h.seen.length}）`);
  const s2 = await h.runTurn(2, "顺便说一下：测试用 pnpm test，别用 npm test 跑全量。");
  await h.waitFor(() => h.state()?.lastSkipReason === "interval");
  const st = h.state();
  check(st?.lastSkipReason === "interval", "1: 第二个回合应因默认间隔跳过（lastSkipReason=interval）", st);
  check(h.seen.length === 1, `1: 跳过时不得调用抽取模型（实际调用 ${h.seen.length} 次）`);
  check((st?.cursorBySession?.["sess-cost"]?.seq || 0) === s1, "1: 跳过时不得推进游标（消息要留到下次）", st?.cursorBySession);
  h.cleanup();
}

// --- 2. 间隔过后：两个回合的对话一起抽，不丢第一个回合的消息 ---
{
  const h = makeHarness({ autoExtractMinIntervalMs: 300 });
  const s1 = await h.runTurn(1, "U1-MARK 记住发布命令是 pnpm release。");
  await h.waitFor(() => (h.state()?.cursorBySession?.["sess-cost"]?.seq || 0) >= s1);
  check(h.seen.length === 1, "2: 第一回合应抽取一次");
  await h.runTurn(2, "U2-MARK 测试命令是 pnpm test。");
  await h.waitFor(() => h.state()?.lastSkipReason === "interval");
  check(h.seen.length === 1, "2: 间隔内第二回合应跳过抽取");
  await sleep(360);
  const s3 = await h.runTurn(3, "U3-MARK 产物目录是 dist。");
  await h.waitFor(() => (h.state()?.cursorBySession?.["sess-cost"]?.seq || 0) >= s3);
  check(h.seen.length === 2, `2: 间隔过后应再抽一次（实际 ${h.seen.length} 次调用）`);
  const last = h.seen.at(-1) || "";
  check(last.includes("U2-MARK"), "2: 跳过的那一回合消息必须一起进下一窗（不能丢）", last.slice(0, 400));
  check(last.includes("U3-MARK"), "2: 本次回合消息也应在同一窗", last.slice(0, 400));
  check((h.state()?.cursorBySession?.["sess-cost"]?.seq || 0) === s3, "2: 游标应覆盖到第三回合末条（跨过被跳过的区间）", h.state()?.cursorBySession);
  h.cleanup();
}

// --- 3. memory_save 超长 body：截断 + 明确提示（不静默丢尾部） ---
{
  const h = makeHarness();
  const body = "A".repeat(4000) + "B".repeat(4000);
  const saved = await h.tool("memory_save").execute({ title: "长正文探针", description: "cap", body, scope: "project" }, h.exec);
  check(saved?.ok, "3: 超长 body 仍应保存成功", saved);
  check(/截断/.test(String(saved?.message || "")), "3: message 必须提示已截断", saved?.message);
  const rd = await h.tool("memory_read").execute({ name: "长正文探针" }, h.exec);
  const kept = rd?.matches?.[0]?.body || "";
  check(kept.length === 6000, `3: 正文应保留前 6000 字符（实际 ${kept.length}）`);
  // 必须逐字等于前缀：endsWith/includes 这类断言在「错误地保留尾部」时也会通过。
  check(kept === body.slice(0, 6000), "3: 截断必须保留前缀 6000 字符（不能保留尾部或拼接）");
  // 截断点落在代理对中间时不能写出孤立代理（读回会出现 U+FFFD）。
  const emojiBody = "a" + "😀".repeat(4000);
  const saved2 = await h.tool("memory_save").execute({ title: "emoji 探针", description: "cap", body: emojiBody, scope: "project" }, h.exec);
  check(saved2?.ok, "3b: emoji 正文应保存成功", saved2);
  const rd2 = await h.tool("memory_read").execute({ name: "emoji 探针" }, h.exec);
  const kept2 = rd2?.matches?.[0]?.body || "";
  check(kept2.length === 5999, `3b: 代理对必须整对保留（实际 ${kept2.length} 个 UTF-16 单元）`);
  check(!kept2.includes("\uFFFD"), "3b: 截断处不得产生替换字符 U+FFFD");
  h.cleanup();
}

// --- 4. memory_update：显式传超长 body 也截断；只改描述时不得动既有正文 ---
{
  const h = makeHarness();
  await h.tool("memory_save").execute(
    { title: "更新探针", description: "d0", body: "C".repeat(6000), scope: "project" },
    h.exec,
  );
  const up = await h.tool("memory_update").execute({ name: "更新探针", body: "D".repeat(7000) }, h.exec);
  check(up?.ok, "4: 超长 body 更新仍应成功", up);
  check(/截断/.test(String(up?.message || "")), "4: update 也必须提示截断", up?.message);
  const r1 = await h.tool("memory_read").execute({ name: "更新探针" }, h.exec);
  check((r1?.matches?.[0]?.body || "").length === 6000, "4: 更新后正文应是 6000 字符", (r1?.matches?.[0]?.body || "").length);
  // 直接往盘上补 2000 字符模拟历史遗留的超长正文，再只改 description。
  const memDir = join(h.root, "projects");
  const { readdirSync } = await import("node:fs");
  const projDir = join(memDir, readdirSync(memDir)[0], "memory");
  const file = join(projDir, "更新探针.md");
  writeFileSync(file, readFileSync(file, "utf8") + "E".repeat(2000), "utf8");
  const up2 = await h.tool("memory_update").execute({ name: "更新探针", description: "d1" }, h.exec);
  check(up2?.ok, "4: 只改描述应成功", up2);
  const after = readFileSync(file, "utf8");
  check(after.includes("E".repeat(2000)), "4: 只改描述时不得截断既有正文（不能借更新偷偷削正文）");
  h.cleanup();
}

// --- 5. memory_recall 默认单条正文 2500 字符 ---
{
  const h = makeHarness();
  const body = "x".repeat(5000);
  const saved = await h.tool("memory_save").execute({ title: "召回预算探针", description: "recall", body, scope: "project" }, h.exec);
  check(saved?.ok, "5: 前置保存应成功", saved);
  const r = await h.tool("memory_recall").execute({ query: "召回预算探针" }, h.exec);
  const m = r?.matches?.[0];
  check(!!m, "5: 应召回该条记忆", r);
  check((m?.body || "").length <= 2500, `5: 默认单条正文应 ≤2500（实际 ${(m?.body || "").length}）`);
  check(m?.truncated === true, "5: 应标记 truncated");
  h.cleanup();
}

// --- 6. 抽取失败后紧接重试：不受 5 分钟间隔限制（否则毒丸要跨 15 分钟才判） ---
{
  const root = mkdtempSync(join(tmpdir(), "zcm-cost-fail-"));
  const cwd = mkdtempSync(join(tmpdir(), "zcm-cost-fail-cwd-"));
  const seen = [];
  const reg = { handlers: new Map(), tools: [] };
  const ctx = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: (d) => reg.tools.push(d), schemas: () => [{ name: "write" }] },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: {
      stream: async function* () {
        seen.push(1);
        throw new Error("mock llm failure");
      },
    },
  };
  mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native" });
  const emit = async (ev, ...args) => {
    for (const fn of reg.handlers.get(ev) || []) await fn(...args);
  };
  const session = { header: { id: "sess-fail", cwd, createdAt: "2026-12-05T11:00:00.000Z" } };
  const agent = {
    session,
    status: "idle",
    inbox: { nextTurn: [], nextStep: [] },
    model: { current: () => ({ provider: "mock", model: "mock-1" }) },
    whenIdle: () => Promise.resolve(),
    runMaintenance: async (fn) => fn(new AbortController().signal),
  };
  const state = () => {
    try {
      return JSON.parse(readFileSync(join(root, "_extract-state.json"), "utf8"));
    } catch {
      return null;
    }
  };
  let seq = 0;
  const turn = async (n, text) => {
    await emit("session/event", session, { type: "turn/start", seq: ++seq, data: { turn: n } });
    await emit("session/event", session, {
      type: "user/message",
      seq: ++seq,
      data: { source: { kind: "user" }, content: [{ type: "text", text }] },
    });
    await emit("agent/turn-stopping", { agent, turn: n });
  };
  const waitFor = async (fn, ms = 4000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (fn()) return true;
      await sleep(10);
    }
    return false;
  };
  await turn(1, "第一次抽取会失败：记住发布命令是 pnpm release。");
  await waitFor(() => Number(state()?.consecutiveFailures) >= 1);
  check(Number(state()?.consecutiveFailures) >= 1, "6: 第一次应写失败状态", state());
  await turn(2, "第二次：测试命令是 pnpm test，不要再失败。");
  await waitFor(() => seen.length >= 2);
  check(seen.length >= 2, `6: 失败后的重试必须立即发生（不受 5 分钟间隔限制，实际调用 ${seen.length} 次）`);
  check(state()?.lastSkipReason !== "interval", "6: 失败重试不应被间隔跳过", state()?.lastSkipReason);
  // 失败的异步处理器可能还要落一次状态：先等一拍再删，否则 writeExtractState 会把目录重建出来。
  await sleep(120);
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

// --- 7. 间隔合并期间积压不能丢：多个大回合合起来超过 24k 时，间隔要让位于数据完整性 ---
// 旧实现里会话缓冲按 24k 裁剪，被跳过的回合会被删掉、游标随后越过它们 → 永久漏抽。
{
  // 显式给 5 分钟间隔（与新的默认值一致）：基线也认这个键，所以这条能被基线区分出来。
  const h = makeHarness({ autoExtractMinIntervalMs: 300000 });
  const big = (mark) => Array.from({ length: 8 }, (_, i) => `${mark} ${i} ` + "x".repeat(1980));
  const s1 = await h.runTurn(1, "记住第一回合的事。", big("T1-MARK"));
  await h.waitFor(() => (h.state()?.cursorBySession?.["sess-cost"]?.seq || 0) >= s1);
  check(h.seen.length >= 1, "7: 第一回合应抽取");
  await h.runTurn(2, "记住第二回合的事。", big("T2-MARK"));
  const s3 = await h.runTurn(3, "记住第三回合的事。", big("T3-MARK"));
  await h.waitFor(() => (h.state()?.cursorBySession?.["sess-cost"]?.seq || 0) >= s3, 8000);
  const all = h.seen.join("\n---\n");
  for (const m of ["T2-MARK", "T3-MARK"]) {
    check(all.includes(m), `7: 被间隔跳过的回合（${m}）必须最终被抽取，不能因缓冲裁剪丢失`);
  }
  check(Number(h.state()?.droppedUnextracted || 0) === 0, "7: 不应丢弃任何未抽取消息（droppedUnextracted=0）", {
    dropped: h.state()?.droppedUnextracted,
  });
  check((h.state()?.cursorBySession?.["sess-cost"]?.seq || 0) >= s3, "7: 游标必须覆盖到第三回合末条", h.state()?.cursorBySession);
  h.cleanup();
}

if (fails.length) {
  console.error("FAIL extract-cost");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS extract-cost");
