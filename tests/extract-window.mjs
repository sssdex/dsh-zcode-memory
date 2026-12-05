// D（v0.11）长回合动态抽取窗口：
// - 默认窗口 48（v0.10 是 24）：60 条消息时第一次抽取覆盖前 48 条，游标停在 48 条的高水位
// - 30 条工具结果的回合：末尾工具结论仍在 prompt 里（尾部优先裁剪）
// - 超预算时从尾部保留，单条工具输出 2k 截断，prompt 不爆
// G1（v0.12）积压续抽：
// - 单回合 100 条消息、之后没有新回合：同一次 idle 内续抽到末条（游标覆盖全部）
// - 续抽必须在同一个 runMaintenance 里完成（跨 job 接续会让 headless 在窗口之间退出）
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

async function runScenario({ overrides = {}, toolCount, toolText = (i) => `TOOL-${i}`, userText, userTexts, dateJumpMs }) {
  const users = Array.isArray(userTexts) ? userTexts : userText ? [userText] : [];
  const realNow = Date.now;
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
        // 模拟「每窗耗时超过 300s 总时限」：第一窗后把时钟拨快，触发 deadline 分支。
        if (dateJumpMs && seen.length === 1) Date.now = () => realNow() + dateJumpMs;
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
  // 续抽（G1）后一次 idle 会有多次 llm 调用：等到游标覆盖到本回合末条再断言。
  const lastSeq = seq - 1;
  await emit("agent/turn-stopping", { agent, turn: 1 });
  for (let i = 0; i < 600 && !seen.length; i++) await new Promise((r) => setTimeout(r, 10));
  // 状态文件在 runMaintenance 的 promise 里写：等游标覆盖末条落盘，别只等 llm 调用。
  for (let i = 0; i < 300; i++) {
    const f = join(root, "_extract-state.json");
    if (existsSync(f)) {
      try {
        const s = JSON.parse(readFileSync(f, "utf8"));
        if (s?.cursorBySession?.["sess-win"]?.seq >= lastSeq) break;
      } catch {
        /* 写一半 */
      }
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  const stFile = join(root, "_extract-state.json");
  const state = existsSync(stFile) ? JSON.parse(readFileSync(stFile, "utf8")) : null;
  Date.now = realNow;
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
  return {
    prompt: seen[0]?.prompt || "",
    system: seen[0]?.system || "",
    prompts: seen.map((x) => x.prompt),
    state,
    calls: seen.length,
    lastSeq,
  };
}

try {
  // 1. 60 条消息：默认窗口 48 → 第一窗覆盖 seq 2..49（RESULT-1..47），然后续抽剩余 12 条。
  const big = await runScenario({
    toolCount: 59,
    toolText: (i) => `RESULT-${i}`,
    userText: "请把这个长回合里出现的发布命令和产物目录都记到长期记忆里，后面还要用。",
  });
  check(big.calls >= 2, `60-message turn should continue past the first window (calls=${big.calls})`);
  check(big.prompt.includes("RESULT-47"), "window should cover the 48th message (RESULT-47)", big.prompt.slice(0, 200));
  check(!big.prompt.includes("RESULT-50"), "window of 48 must not cover seq 51+", big.prompt.slice(-300));
  const cur = big.state?.cursorBySession?.["sess-win"]?.seq;
  // G1：续抽后游标必须覆盖本回合末条，否则结尾结论永不落盘。
  check(cur === big.lastSeq, `cursor should advance to the turn's last seq (${big.lastSeq})`, cur);
  check(big.prompts.at(-1).includes("RESULT-59"), "continuation window must cover the tail", big.prompts.at(-1).slice(-300));

  // 2. 30 条工具结果：末尾事实仍在 prompt（尾部优先）。
  const tail = await runScenario({
    toolCount: 30,
    toolText: (i) => `RESULT-${i}`,
    userText: "请记住：这个项目用 pnpm release 发布，产物在 dist。",
  });
  check(tail.prompt.includes("RESULT-30"), "tail tool result must survive", tail.prompt.slice(-300));
  check(tail.prompt.includes("pnpm release"), "latest user message must survive");

  // 3. 超预算：maxChars 小 + 30 条 600 字符工具输出。G1 复查后改为「前缀优先、绝不省略」：
  //    第一窗只带得下前若干条，余下由续抽继续；所有窗口合计覆盖全部消息，游标到末条。
  const budget = await runScenario({
    overrides: { autoExtractMaxChars: 12000, autoExtractToolChars: 1000, autoExtractToolAgent: false },
    toolCount: 30,
    toolText: (i) => `${String(i).padStart(2, "0")}-` + "x".repeat(600),
    userText: "请记住这个项目的发布命令是 pnpm release，产物在 dist 目录。",
  });
  check(budget.calls >= 2, `budget scenario should continue (calls=${budget.calls})`);
  check(budget.prompt.length <= 12000 + 1000, `prompt length ${budget.prompt.length} exceeds autoExtractMaxChars + toolChars`);
  check(budget.prompt.includes("pnpm release"), "user message survives budget trimming");
  check(budget.prompt.includes("01-"), "prefix must start from the oldest unextracted message", budget.prompt.slice(0, 400));
  check(/只带前|已截断/.test(budget.prompt), "truncation/deferral note present when trimmed", budget.prompt.slice(-200));
  check(budget.prompts.at(-1).includes("30-"), "continuation must eventually cover the newest tail", budget.prompts.at(-1).slice(-400));
  check(budget.state?.cursorBySession?.["sess-win"]?.seq === budget.lastSeq, "continuation must reach the tail", budget.state?.cursorBySession?.["sess-win"]);

  // 4. 单条用户消息超过对话净预算：不得整条静默丢掉（v0.11 第一版会丢）。
  const longUser = await runScenario({
    overrides: { autoExtractMaxChars: 6000, autoExtractToolAgent: false },
    toolCount: 0,
    userText: "LONGUSER-MARK " + "甲".repeat(5000),
  });
  check(longUser.calls >= 1, "long-user scenario should call llm");
  check(longUser.prompt.includes("LONGUSER-MARK"), "long user message must not be dropped", longUser.prompt.slice(-200));
  check(/用户消息已截断/.test(longUser.prompt), "long user message should be marked truncated", longUser.prompt.slice(-200));

  // 5. 多用户积压 + 预算紧张：G1 复查后按前缀续抽——每条用户消息最终都要被覆盖
  //    （不要求同一条 prompt 里；旧版「单窗口内全部用户消息」在 200 字符净预算下不可能）。
  const users = Array.from({ length: 6 }, (_, i) => `U${i + 1}: ` + "乙".repeat(800));
  const multi = await runScenario({
    overrides: { autoExtractMaxChars: 3000, autoExtractToolAgent: false },
    toolCount: 10,
    toolText: (i) => `T${i}`,
    userTexts: users,
  });
  check(multi.calls >= 2, `multi-user scenario should continue (calls=${multi.calls})`);
  const multiJoined = multi.prompts.join("\n---\n");
  for (let i = 1; i <= 6; i++) check(multiJoined.includes(`U${i}:`), `user message U${i} dropped`, multiJoined.slice(0, 400));
  check(/用户消息已截断/.test(multiJoined), "long user messages should be marked truncated");
  check(multi.state?.cursorBySession?.["sess-win"]?.seq === multi.lastSeq, "multi-user backlog must be fully covered");

  // 6. G1：100 条消息单回合、无新回合 → 同一 idle 内续抽，游标覆盖末条，无中间缺口。
  const huge = await runScenario({
    toolCount: 99,
    toolText: (i) => `RESULT-${i}`,
    userText: "这个回合很长：请把发布命令、产物目录和验证过的环境坑都记到长期记忆。",
  });
  check(huge.calls >= 3, `100-message turn should need >=3 windows (calls=${huge.calls})`);
  check(huge.calls <= 6, `continuation must be bounded (calls=${huge.calls})`);
  check(huge.state?.cursorBySession?.["sess-win"]?.seq === huge.lastSeq, "cursor must reach turn tail", huge.state?.cursorBySession?.["sess-win"]);
  const joined = huge.prompts.join("\n---\n");
  const missing = [];
  for (let i = 1; i <= 99; i++) if (!joined.includes(`RESULT-${i}`)) missing.push(i);
  check(missing.length === 0, `continuation must not leave gaps (missing ${JSON.stringify(missing.slice(0, 10))})`);
  check(huge.prompts.at(-1).includes("RESULT-99"), "last window must contain the newest message", huge.prompts.at(-1).slice(-300));

  // 7. 触到 300s 总时限：剩余区间记为 backlog（游标停在已覆盖处，不伪造「已抽」）。
  const stalled = await runScenario({
    overrides: { autoExtractMaxMessages: 10, autoExtractToolAgent: false },
    toolCount: 29,
    toolText: (i) => `RESULT-${i}`,
    userText: "这次要记住很多东西：把发布命令和产物目录都记下来。",
    dateJumpMs: 400000,
  });
  check(stalled.calls === 1, `deadline should stop after the first window (calls=${stalled.calls})`);
  check(stalled.state?.lastOutcome === "backlog", "deadline must be recorded as backlog", stalled.state?.lastOutcome);
  check(stalled.state?.lastLimit === "deadline", "deadline must be recorded in lastLimit", stalled.state?.lastLimit);
  check(!stalled.state?.lastSkipReason, "backlog must not borrow lastSkipReason", stalled.state?.lastSkipReason);
  check(stalled.state?.backlogCount === 20, `backlog count should be 20 (got ${stalled.state?.backlogCount})`);
  check(
    stalled.state?.cursorBySession?.["sess-win"]?.seq === 11,
    "cursor must stop at the last covered message (10 messages)",
    stalled.state?.cursorBySession?.["sess-win"],
  );

  // 8. 500 条单回合：缓冲不再按 3× 窗口裁剪（坏消息是没有抽就丢 356 条），
  //    续抽在 12 窗内覆盖全部消息且没有 dropped。
  const monster = await runScenario({
    toolCount: 499,
    toolText: (i) => `RESULT-${i}`,
    userText: "超长工具回合：把所有验证过的结论都记下来。",
  });
  check(monster.calls >= 10 && monster.calls <= 12, `long turn should use 10-12 windows (calls=${monster.calls})`);
  check(monster.state?.cursorBySession?.["sess-win"]?.seq === monster.lastSeq, "500-message turn cursor must reach tail");
  check(
    (monster.state?.droppedUnextracted || 0) === 0,
    "buffer cap must not drop unextracted current-turn messages",
    monster.state?.droppedUnextracted,
  );
} finally {
  /* 清理在各 scenario 内完成 */
}

if (fails.length) {
  console.error("FAIL extract-window");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS extract-window");
