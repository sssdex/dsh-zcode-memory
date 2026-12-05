// G2（v0.12）重启/恢复后补抽：
// - 恢复的会话 seed 事件不重放 session/event，首个 turn-stopping 要从 snapshotEvents 补缓冲
// - 有持久化游标时，只补游标之后的区间（不重抽已覆盖部分）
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

async function runScenario({ id, seedCursor }) {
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
      stream: async function* (opts) {
        const text = (opts.messages || []).map((m) => (m.content || []).map((b) => b.text || "").join("")).join("\n");
        seen.push(text);
        yield { type: "text-delta", text: JSON.stringify({ writes: [] }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    },
  };
  mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native" });

  // 持久化历史（seed）：seq 0..3，firstLiveSeq=4。seed 事件不会走 session/event。
  const seedEvents = [
    { type: "turn/start", seq: 0, data: { turn: 1 } },
    {
      type: "user/message",
      seq: 1,
      data: { source: { kind: "user" }, content: [{ type: "text", text: "HISTORY-FACT：这个项目用 pnpm release 发布，产物在 dist。" }] },
    },
    { type: "assistant/message", seq: 2, data: { turn: 1, message: { content: [{ type: "text", text: "记下了，发布命令是 pnpm release。" }] } } },
    { type: "tool/result", seq: 3, data: { turn: 1, message: { toolCallId: "c-old", content: [{ type: "text", text: "OLD-TOOL-OUTPUT" }] } } },
  ];
  const session = {
    header: { id, cwd, createdAt },
    firstLiveSeq: 4,
    snapshotEvents: () => seedEvents,
  };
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

  // 重启后的新回合（live 事件）。
  await emit("session/event", session, { type: "turn/start", seq: 4, data: { turn: 2 } });
  await emit("session/event", session, {
    type: "user/message",
    seq: 5,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "继续：把刚才那个结论和 NEW-FACT 都记到长期记忆。" }] },
  });
  await emit("session/event", session, {
    type: "assistant/message",
    seq: 6,
    data: { turn: 2, message: { content: [{ type: "text", text: "好的。" }] } },
  });
  await emit("agent/turn-stopping", { agent, turn: 2 });
  for (let i = 0; i < 400 && !seen.length; i++) await new Promise((r) => setTimeout(r, 10));
  for (let i = 0; i < 300; i++) {
    const f = join(root, "_extract-state.json");
    if (existsSync(f)) {
      try {
        const s = JSON.parse(readFileSync(f, "utf8"));
        if ((s?.cursorBySession?.[id]?.seq || 0) >= 6) break;
      } catch {
        /* 写一半 */
      }
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  const state = existsSync(join(root, "_extract-state.json"))
    ? JSON.parse(readFileSync(join(root, "_extract-state.json"), "utf8"))
    : null;
  const prompt = seen[0] || "";
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
  return { prompt, calls: seen.length, state, id };
}

// 1. 没有持久化游标：恢复的历史要补进这次抽取（seed 段 seq < firstLiveSeq）。
{
  const r = await runScenario({ id: "sess-resume-1" });
  check(r.calls >= 1, "resumed turn should trigger extraction");
  check(r.prompt.includes("HISTORY-FACT"), "seeded history must be recoverable", r.prompt.slice(0, 500));
  check(r.prompt.includes("pnpm release"), "seeded user fact must reach the prompt");
  check(r.prompt.includes("NEW-FACT"), "live message must still be included");
  check(r.prompt.includes("OLD-TOOL-OUTPUT"), "seeded tool output should be recoverable");
  check(r.state?.cursorBySession?.[r.id]?.seq === 6, "cursor must cover the live tail", r.state?.cursorBySession);
}

// 2. 有持久化游标 2：只补 seq > 2 的部分，已覆盖的 HISTORY-FACT（seq 1）不能再送一遍。
{
  const r = await runScenario({ id: "sess-resume-2", seedCursor: 2 });
  check(r.calls >= 1, "with cursor, extraction should still run");
  check(!r.prompt.includes("HISTORY-FACT"), "already-extracted interval must not be re-read", r.prompt.slice(0, 400));
  check(r.prompt.includes("NEW-FACT"), "live message must be included");
  check(r.state?.cursorBySession?.[r.id]?.seq === 6, "cursor must advance to live tail", r.state?.cursorBySession);
}

if (fails.length) {
  console.error("FAIL resume-recovery");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS resume-recovery");
