// G2（v0.12）重启/恢复后补抽：
// - 恢复的会话 seed 事件不重放 session/event，首个 turn-stopping 要从 snapshotEvents 补缓冲
// - 有持久化游标时，只补游标之后的区间（不重抽已覆盖部分），且积压不再被裁到 1 窗
// - 游标落在回合中间时仍要恢复 turn（否则 userScore 缺失 → 误判 short-prose）
// - fork 子会话不重抽父会话前缀（header.isSeeded + inheritedEventCount）
// - 跳过的回合也要把游标落盘（重启后不重复分析）
// 用法: node resume-recovery.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 400)}` : ""));
};

const createdAt = "2026-12-05T12:00:00.000Z";
const DEFAULT_SEED = [
  { type: "turn/start", seq: 0, data: { turn: 1 } },
  {
    type: "user/message",
    seq: 1,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "HISTORY-FACT：这个项目用 pnpm release 发布，产物在 dist。" }] },
  },
  { type: "assistant/message", seq: 2, data: { turn: 1, message: { content: [{ type: "text", text: "记下了，发布命令是 pnpm release。" }] } } },
  { type: "tool/result", seq: 3, data: { turn: 1, message: { toolCallId: "c-old", content: [{ type: "text", text: "OLD-TOOL-OUTPUT" }] } } },
];
const DEFAULT_LIVE = [
  { type: "turn/start", seq: 4, data: { turn: 2 } },
  {
    type: "user/message",
    seq: 5,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "继续：把刚才那个结论和 NEW-FACT 都记到长期记忆。" }] },
  },
  { type: "assistant/message", seq: 6, data: { turn: 2, message: { content: [{ type: "text", text: "好的。" }] } } },
];

async function runScenario(opts = {}) {
  const { id } = opts;
  const seedCursor = opts.seedCursor || 0;
  const seedEvents = opts.seedEvents || DEFAULT_SEED;
  const liveEvents = opts.liveEvents || DEFAULT_LIVE;
  const firstLive = opts.firstLiveSeq ?? 4;
  const inherited = opts.inheritedEventCount;
  const headerExtra = opts.headerExtra || {};
  const turn = opts.turn ?? 2;
  const root = mkdtempSync(join(tmpdir(), "zcm-resroot-"));
  const cwd = mkdtempSync(join(tmpdir(), "zcm-rescwd-"));
  if (seedCursor) {
    writeFileSync(
      join(root, "_extract-state.json"),
      JSON.stringify({ cursorBySession: { [id]: { seq: seedCursor, createdAt: Date.parse(createdAt) } } }),
      "utf8",
    );
  }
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
      stream: async function* (opts2) {
        const text = (opts2.messages || []).map((m) => (m.content || []).map((b) => b.text || "").join("")).join("\n");
        seen.push(text);
        yield { type: "text-delta", text: JSON.stringify({ writes: [] }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    },
  };
  mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native" });

  const session = {
    header: { id, cwd, createdAt, ...headerExtra },
    firstLiveSeq: firstLive,
    snapshotEvents: opts.snapshot === false ? undefined : () => seedEvents,
  };
  if (inherited !== undefined) session.inheritedEventCount = inherited;
  const agent = {
    session,
    status: "idle",
    inbox: { nextTurn: [], nextStep: [] },
    model: { current: () => ({ provider: "mock", model: "mock-1" }) },
    whenIdle: () => Promise.resolve(),
    runMaintenance: async (fn) => fn(new AbortController().signal),
  };
  const emit = async (ev, ...args) => {
    for (const fn of reg.handlers.get(ev) || []) await fn(...args);
  };
  for (const ev of liveEvents) await emit("session/event", session, ev);
  await emit("agent/turn-stopping", { agent, turn });
  for (let i = 0; i < 400 && !seen.length; i++) await new Promise((r) => setTimeout(r, 10));
  const lastSeq = Math.max(...liveEvents.map((e) => Number(e.seq) || 0), ...seedEvents.map((e) => Number(e.seq) || 0));
  for (let i = 0; i < 300; i++) {
    const f = join(root, "_extract-state.json");
    if (existsSync(f)) {
      try {
        const s = JSON.parse(readFileSync(f, "utf8"));
        if ((s?.cursorBySession?.[id]?.seq || 0) >= lastSeq) break;
      } catch {
        /* 写一半 */
      }
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  const state = existsSync(join(root, "_extract-state.json"))
    ? JSON.parse(readFileSync(join(root, "_extract-state.json"), "utf8"))
    : null;
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
  return { prompt: seen[0] || "", prompts: seen, calls: seen.length, state, id, lastSeq };
}

// 1. 没有持久化游标：恢复的历史要补进这次抽取（seed 段 seq < firstLiveSeq）。
{
  const r = await runScenario({ id: "sess-resume-1" });
  check(r.calls >= 1, "resumed turn should trigger extraction");
  check(r.prompt.includes("HISTORY-FACT"), "seeded history must be recoverable", r.prompt.slice(0, 500));
  check(r.prompt.includes("pnpm release"), "seeded user fact must reach the prompt");
  check(r.prompt.includes("NEW-FACT"), "live message must still be included");
  check(r.prompt.includes("OLD-TOOL-OUTPUT"), "seeded tool output should be recoverable");
  check(r.state?.cursorBySession?.[r.id]?.seq === r.lastSeq, "cursor must cover the live tail", r.state?.cursorBySession);
}

// 2. 有持久化游标 2：只补 seq > 2 的部分，已覆盖的 HISTORY-FACT（seq 1）不能再送一遍。
{
  const r = await runScenario({ id: "sess-resume-2", seedCursor: 2 });
  check(r.calls >= 1, "with cursor, extraction should still run");
  check(!r.prompt.includes("HISTORY-FACT"), "already-extracted interval must not be re-read", r.prompt.slice(0, 400));
  check(r.prompt.includes("NEW-FACT"), "live message must be included");
  check(r.state?.cursorBySession?.[r.id]?.seq === r.lastSeq, "cursor must advance to live tail", r.state?.cursorBySession);
}

// 3. 恢复积压 > 1 窗：seed 120 条、游标 2——必须全部补抽，不能被 trim 丢成 48 条后游标越过。
{
  const seed = [{ type: "turn/start", seq: 0, data: { turn: 1 } }];
  seed.push({ type: "user/message", seq: 1, data: { source: { kind: "user" }, content: [{ type: "text", text: "SEED#USER# 请把下面这些工具结论都整理好。" }] } });
  for (let i = 1; i <= 120; i++) {
    seed.push({ type: "tool/result", seq: i + 1, data: { turn: 1, message: { toolCallId: `c${i}`, content: [{ type: "text", text: `SEED#${i}#` }] } } });
  }
  const live = [
    { type: "turn/start", seq: 122, data: { turn: 2 } },
    { type: "user/message", seq: 123, data: { source: { kind: "user" }, content: [{ type: "text", text: "把新事实 LIVE#FACT# 也记下来。" }] } },
  ];
  const r = await runScenario({ id: "sess-resume-3", seedCursor: 2, seedEvents: seed, liveEvents: live, firstLiveSeq: 122 });
  check(r.calls >= 1, `recovered backlog should be extracted (calls=${r.calls})`);
  check(r.state?.cursorBySession?.[r.id]?.seq === r.lastSeq, "cursor must cover the recovered backlog tail");
  check((r.state?.droppedUnextracted || 0) === 0, "recovered backlog must not be trimmed away", r.state?.droppedUnextracted);
  const joined = r.prompts.join("\n---\n");
  check(joined.includes("SEED#120#"), "oldest-to-newest recovery must reach the last seed message", joined.slice(-300));
  // cursor=2 表示 seq≤2 已抽过：SEED#1 在 seq2，不应再送；从 SEED#2（seq3）开始。
  check(!joined.includes("SEED#1#"), "already-extracted seed edge must not be re-read");
  check(joined.includes("SEED#2#"), "recovery must start from the cursor edge", joined.slice(0, 300));
}

// 4. 游标落在回合中间、且没有 live turn/start：仍要恢复 st.turn，否则误判 short-prose。
{
  const seed = [
    { type: "turn/start", seq: 890, data: { turn: 2 } },
    { type: "user/message", seq: 901, data: { source: { kind: "user" }, content: [{ type: "text", text: "MIDTURN#USER# 这段是游标之后很长的用户消息，不应该被跳过。" }] } },
  ];
  for (let i = 1; i <= 40; i++) {
    seed.push({ type: "tool/result", seq: 901 + i, data: { turn: 2, message: { toolCallId: `m${i}`, content: [{ type: "text", text: `MIDTURN#${i}#` }] } } });
  }
  const r = await runScenario({
    id: "sess-resume-4",
    seedCursor: 900,
    seedEvents: seed,
    liveEvents: [{ type: "tool/result", seq: 942, data: { turn: 2, message: { toolCallId: "m41", content: [{ type: "text", text: "MIDTURN#41#" }] } } }],
    firstLiveSeq: 941,
    turn: 2,
  });
  check(r.calls >= 1, "mid-turn resume must not be skipped as short-prose", r.calls);
  check(r.prompt.includes("MIDTURN#USER#"), "mid-turn user message must reach the prompt", r.prompt.slice(0, 400));
}

// 5. fork 子会话：父会话前缀（< inheritedEventCount）不能重抽。
{
  const seed = [
    { type: "turn/start", seq: 0, data: { turn: 1 } },
    { type: "user/message", seq: 1, data: { source: { kind: "user" }, content: [{ type: "text", text: "PARENT#FACT# 父会话已经抽过的内容。" }] } },
    { type: "assistant/message", seq: 2, data: { turn: 1, message: { content: [{ type: "text", text: "父会话回复。" }] } } },
    { type: "tool/result", seq: 3, data: { turn: 1, message: { toolCallId: "p1", content: [{ type: "text", text: "PARENT#TOOL#" }] } } },
    { type: "user/message", seq: 4, data: { source: { kind: "user" }, content: [{ type: "text", text: "PARENT#FACT2# 父会话第二条。" }] } },
    { type: "turn/start", seq: 5, data: { turn: 2 } },
    { type: "user/message", seq: 6, data: { source: { kind: "user" }, content: [{ type: "text", text: "CHILD#FACT# 分叉后子会话自己的事实。" }] } },
    { type: "assistant/message", seq: 7, data: { turn: 2, message: { content: [{ type: "text", text: "子会话回复。" }] } } },
    { type: "tool/result", seq: 8, data: { turn: 2, message: { toolCallId: "c1", content: [{ type: "text", text: "CHILD#TOOL#" }] } } },
  ];
  const live = [
    { type: "turn/start", seq: 9, data: { turn: 3 } },
    { type: "user/message", seq: 10, data: { source: { kind: "user" }, content: [{ type: "text", text: "LIVE#FACT# 继续子会话。" }] } },
  ];
  const r = await runScenario({
    id: "sess-resume-5",
    seedEvents: seed,
    liveEvents: live,
    firstLiveSeq: 9,
    inheritedEventCount: 6,
    headerExtra: { isSeeded: true, parentSession: "sess-parent" },
    turn: 3,
  });
  const joined = r.prompts.join("\n---\n");
  check(!joined.includes("PARENT#FACT#"), "fork must not re-extract the parent prefix", joined.slice(0, 400));
  check(!joined.includes("PARENT#FACT2#"), "fork must not re-extract parent messages after inherited cut");
  check(joined.includes("CHILD#FACT#"), "fork must keep its own child events");
  check(joined.includes("LIVE#FACT#"), "fork must include live events");
}

// 6. 跳过回合（用户文本太短）也要把推进后的游标落盘，重启后不重复分析。
{
  const live = [
    { type: "turn/start", seq: 7, data: { turn: 2 } },
    { type: "user/message", seq: 8, data: { source: { kind: "user" }, content: [{ type: "text", text: "ok" }] } },
  ];
  const r = await runScenario({
    id: "sess-resume-6",
    seedEvents: [],
    liveEvents: live,
    firstLiveSeq: 0,
    turn: 2,
  });
  check(r.calls === 0, "short prose turn must not call the model", r.calls);
  check(r.state?.lastSkipReason === "short-prose", "skip reason recorded", r.state?.lastSkipReason);
  check(r.state?.cursorBySession?.[r.id]?.seq === 8, "skipped turn must persist the advanced cursor", r.state?.cursorBySession);
}

if (fails.length) {
  console.error("FAIL resume-recovery");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS resume-recovery");
