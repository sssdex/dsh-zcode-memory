// abort 不死循环：父 signal 永久 aborted 时，最多重试 2 次后停；事件循环必须还活着。
// 用法: node abort-loop.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const root = mkdtempSync(join(tmpdir(), "zcm-abt-"));
const cwd = mkdtempSync(join(tmpdir(), "zcm-abtc-"));
const state = { llmCalls: 0, maintenance: 0 };

const reg = { sections: [], tools: [], commands: [], handlers: new Map() };
const ctx = {
  systemPrompt: { section: (o) => reg.sections.push(o) },
  tools: { register: (d) => reg.tools.push(d) },
  commands: { register: (c) => reg.commands.push(c) },
  on: (ev, fn) => { if (!reg.handlers.has(ev)) reg.handlers.set(ev, []); reg.handlers.get(ev).push(fn); },
  llm: {
    stream: async function* () {
      state.llmCalls++;
      yield { type: "text-delta", text: '{"writes":[]}' };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  },
};
mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native" });

const emit = (ev, ...args) => { for (const fn of reg.handlers.get(ev) || []) fn(...args); };
const fails = [];
const check = (c, m, e) => { if (!c) fails.push(m + (e !== undefined ? ` :: ${String(e).slice(0, 200)}` : "")); };

const session = { header: { id: "sess-abt", cwd, createdAt: "2026-12-05T12:00:00.000Z" } };
const agent = {
  session, status: "idle", inbox: { nextTurn: [], nextStep: [] },
  model: { current: () => ({ provider: "mock", model: "mock-1" }) },
  whenIdle: () => Promise.resolve(),
  // 关键：maintenance 的 signal 一进来就是 aborted（模拟父 signal 永久 aborted）
  runMaintenance: async (fn) => {
    state.maintenance++;
    const ac = new AbortController();
    ac.abort();
    return fn(ac.signal);
  },
};

emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
emit("session/event", session, {
  type: "user/message", seq: 2,
  data: { source: { kind: "user" }, content: [{ type: "text", text: "这条消息足够长，应该触发一次后台抽取尝试。" }] },
});
emit("agent/turn-stopping", { agent, turn: 1 });

// 存活断言：300ms 后事件循环仍能执行（若紧循环，这里永远不 resolve）
let alive = false;
await Promise.race([
  new Promise((r) => setTimeout(() => { alive = true; r(); }, 300)),
  new Promise((r) => setTimeout(r, 5000)),
]);

check(alive, "event loop starved (abort retry tight loop)");
check(state.maintenance <= 3, "abort retried too many times", state.maintenance);
check(state.llmCalls <= 3, "llm called too many times under permanent abort", state.llmCalls);

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS", `(maintenance=${state.maintenance}, llm=${state.llmCalls})`);
if (fails.length) console.error("root=" + root);
else { try { rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); } catch {} }
process.exit(fails.length ? 1 : 0);
