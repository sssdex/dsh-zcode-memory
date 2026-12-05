// D（v0.11）长回合动态抽取窗口：
// - 默认窗口 48（v0.10 是 24）：60 条消息时第一次抽取覆盖前 48 条，游标停在 48 条的高水位
// - 30 条工具结果的回合：末尾工具结论仍在 prompt 里（尾部优先裁剪）
// - 超预算时从尾部保留，单条工具输出 2k 截断，prompt 不爆
// 用法: node extract-window.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 400)}` : ""));
};

async function runScenario({ overrides = {}, toolCount, toolText = (i) => `TOOL-${i}`, userText, userTexts }) {
  const users = Array.isArray(userTexts) ? userTexts : userText ? [userText] : [];
  const root = mkdtempSync(join(tmpdir(), "zcm-winroot-"));
  const cwd = mkdtempSync(join(tmpdir(), "zcm-wincwd-"));
  const seen = [];
  const reg = { handlers: new Map() };
  const ctx = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: () => {} },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: {
      stream: async function* (opts) {
        const text = (opts.messages || []).map((m) => (m.content || []).map((b) => b.text || "").join("")).join("\n");
        seen.push({ prompt: text, system: String(opts.system || "") });
        yield { type: "text-delta", text: JSON.stringify({ writes: [] }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    },
  };
  const cfg = { memoriesRoot: root, enabled: true, promptStyle: "native", ...overrides };
  mod.apply(ctx, cfg);
  const emit = async (ev, ...args) => {
    for (const fn of reg.handlers.get(ev) || []) await fn(...args);
  };
  const session = { header: { id: "sess-win", cwd, createdAt: "2026-12-05T11:00:00.000Z" } };
  const agent = {
    session,
    status: "idle",
    inbox: { nextTurn: [], nextStep: [] },
    model: { current: () => ({ provider: "mock", model: "mock-1" }) },
    whenIdle: () => Promise.resolve(),
    runMaintenance: async (fn) => fn(new AbortController().signal),
  };
  await emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  let seq = 2;
  for (const u of users) {
    await emit("session/event", session, {
      type: "user/message",
      seq: seq++,
      data: { source: { kind: "user" }, content: [{ type: "text", text: u }] },
    });
  }
  for (let i = 1; i <= toolCount; i++) {
    await emit("session/event", session, {
      type: "tool/result",
      seq: seq++,
      data: { turn: 1, message: { toolCallId: `c${i}`, content: [{ type: "text", text: toolText(i) }] } },
    });
  }
  await emit("agent/turn-stopping", { agent, turn: 1 });
  for (let i = 0; i < 400 && !seen.length; i++) await new Promise((r) => setTimeout(r, 10));
  // 状态文件在 runMaintenance 的 promise 里写：等游标落盘，别只等 llm 调用。
  for (let i = 0; i < 200; i++) {
    const f = join(root, "_extract-state.json");
    if (existsSync(f)) {
      try {
        const s = JSON.parse(readFileSync(f, "utf8"));
        if (s?.cursorBySession?.["sess-win"]?.seq) break;
      } catch {
        /* 写一半 */
      }
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  const stFile = join(root, "_extract-state.json");
  const state = existsSync(stFile) ? JSON.parse(readFileSync(stFile, "utf8")) : null;
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
  return { prompt: seen[0]?.prompt || "", system: seen[0]?.system || "", state, calls: seen.length, lastSeq: seq - 1 };
}

try {
  // 1. 60 条消息：默认窗口 48 → 覆盖 seq 2..49（工具有 RESULT-1..RESULT-47），不覆盖 RESULT-48。
  const big = await runScenario({
    toolCount: 59,
    toolText: (i) => `RESULT-${i}`,
    userText: "请把这个长回合里出现的发布命令和产物目录都记到长期记忆里，后面还要用。",
  });
  check(big.calls >= 1, "60-message turn should trigger extraction");
  check(big.prompt.includes("RESULT-47"), "window should cover the 48th message (RESULT-47)", big.prompt.slice(0, 200));
  check(!big.prompt.includes("RESULT-50"), "window of 48 must not cover seq 51+", big.prompt.slice(-300));
  const cur = big.state?.cursorBySession?.["sess-win"]?.seq;
  check(cur === 49, "cursor should advance to seq 49 (48 messages)", cur);

  // 2. 30 条工具结果：末尾事实仍在 prompt（尾部优先）。
  const tail = await runScenario({
    toolCount: 30,
    toolText: (i) => `RESULT-${i}`,
    userText: "请记住：这个项目用 pnpm release 发布，产物在 dist。",
  });
  check(tail.prompt.includes("RESULT-30"), "tail tool result must survive", tail.prompt.slice(-300));
  check(tail.prompt.includes("pnpm release"), "latest user message must survive");

  // 3. 超预算：maxChars 小 + 30 条 600 字符工具输出，prompt 仍不爆且保留末尾。
  const budget = await runScenario({
    overrides: { autoExtractMaxChars: 12000, autoExtractToolChars: 1000, autoExtractToolAgent: false },
    toolCount: 30,
    toolText: (i) => `${String(i).padStart(2, "0")}-` + "x".repeat(600),
    userText: "请记住这个项目的发布命令是 pnpm release，产物在 dist 目录。",
  });
  check(budget.calls >= 1, "budget scenario should call llm");
  check(
    budget.prompt.length <= 12000 + 1000,
    `prompt length ${budget.prompt.length} exceeds autoExtractMaxChars + toolChars`,
  );
  check(budget.prompt.includes("pnpm release"), "user message survives budget trimming");
  check(/省略|已截断/.test(budget.prompt), "omission note present when trimmed", budget.prompt.slice(-200));
  check(budget.prompt.includes("30-"), "newest tail tool result kept under budget", budget.prompt.slice(-400));

  // 4. 单条用户消息超过对话净预算：不得整条静默丢掉（v0.11 第一版会丢）。
  const longUser = await runScenario({
    overrides: { autoExtractMaxChars: 6000, autoExtractToolAgent: false },
    toolCount: 0,
    userText: "LONGUSER-MARK " + "甲".repeat(5000),
  });
  check(longUser.calls >= 1, "long-user scenario should call llm");
  check(longUser.prompt.includes("LONGUSER-MARK"), "long user message must not be dropped", longUser.prompt.slice(-200));
  check(/用户消息已截断/.test(longUser.prompt), "long user message should be marked truncated", longUser.prompt.slice(-200));

  // 5. 多用户积压 + 预算紧张：每条用户消息都要留下痕迹（尾部优先不能吃光旧用户消息）。
  const users = Array.from({ length: 6 }, (_, i) => `U${i + 1}: ` + "乙".repeat(800));
  const multi = await runScenario({
    overrides: { autoExtractMaxChars: 3000, autoExtractToolAgent: false },
    toolCount: 10,
    toolText: (i) => `T${i}`,
    userTexts: users,
  });
  check(multi.calls >= 1, "multi-user scenario should call llm");
  for (let i = 1; i <= 6; i++) check(multi.prompt.includes(`U${i}:`), `user message U${i} dropped`, multi.prompt.slice(0, 400));
  const marks = multi.prompt.split("用户消息已截断").length - 1;
  check(marks === 6, `each old user message should carry its truncation mark (got ${marks})`);
} finally {
  /* 清理在各 scenario 内完成 */
}

if (fails.length) {
  console.error("FAIL extract-window");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS extract-window");
