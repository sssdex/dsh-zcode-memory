// N5 验收：真 tool-calling 抽取代理。
// mock llm 第 1 轮返回 memory_list(重复两次) + 不在白名单的 bash；断言：
//   - 请求里声明的工具只含 memory_list/recall/read（bash 被过滤）
//   - 同参数重复调用只执行一次，bash 不执行
//   - 每个 tool-call 都有 tool_result 回灌（跳过的带错误原因）
//   - 最后一轮不再声明 tools，模型给最终 JSON → 落盘 + 游标推进
// 用法: node native-tools.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, readdirSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const root = mkdtempSync(join(tmpdir(), "zcm-nt-"));
const cwd = mkdtempSync(join(tmpdir(), "zcm-ntcwd-"));
const state = { rounds: [], executed: [] };

const tools = {
  register: () => {},
  schemas: () => [
    { name: "memory_list", description: "list", parameters: { type: "object" } },
    { name: "memory_recall", description: "recall", parameters: { type: "object" } },
    { name: "memory_read", description: "read", parameters: { type: "object" } },
    // 主模型工具集里的破坏性工具：不得出现在抽取请求的 tools 里，也不得被执行。
    { name: "bash", description: "shell", parameters: { type: "object" } },
  ],
  execute: async ({ calls }) => {
    state.executed.push(...calls.map((c) => c.name));
    return {
      results: calls.map((c) => ({
        callId: c.id,
        result: { isError: false, value: null, content: [{ type: "text", text: `RESULT:${c.name}` }] },
      })),
      additionalContexts: [],
      concluded: false,
    };
  },
};
// DSH 0.2.3+ 用 ctx.tools.getAll()；用同一份定义覆盖新路径（schemas 保留以测回退）。
tools.getAll = tools.schemas;

const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
const ctx = {
  systemPrompt: { section: (o) => reg.sections.push(o), context: (o) => reg.contexts.push(o) },
  tools,
  commands: { register: (c) => reg.commands.push(c) },
  get: (name) => (name === "sandboxPolicy" ? undefined : undefined),
  on: (ev, fn) => { if (!reg.handlers.has(ev)) reg.handlers.set(ev, []); reg.handlers.get(ev).push(fn); },
  llm: {
    stream: async function* (opts) {
      state.rounds.push({ tools: (opts.tools || []).map((t) => t.name), messages: opts.messages });
      if (state.rounds.length === 1) {
        const call = (id, name, args) => ({
          type: "block-end",
          index: 0,
          block: { type: "tool-call", id, name, arguments: args },
        });
        yield call("c1", "memory_list", "{}");
        yield call("c2", "memory_list", "{}"); // 同参数重复
        yield call("c3", "bash", '{"command":"rm -rf /"}'); // 白名单外
        yield { type: "finish", reason: { kind: "tool-calls" } };
        return;
      }
      yield { type: "finish", reason: { kind: "stop" } };
      yield {
        type: "block-end",
        index: 0,
        block: {
          type: "text",
          text: JSON.stringify({
            writes: [
              {
                op: "create",
                title: "原生工具抽取条目",
                description: "tool-calling 抽取写入",
                type: "project",
                body: "这是 native tool agent 写入的正文。",
              },
            ],
          }),
        },
      };
    },
  },
};

const cfg = { memoriesRoot: root, enabled: true, promptStyle: "native", autoExtractAgentRounds: 2 };
mod.apply(ctx, cfg);

const emit = (ev, ...args) => { for (const fn of reg.handlers.get(ev) || []) fn(...args); };
const fails = [];
const check = (cond, msg, extra) => { if (!cond) fails.push(msg + (extra ? ` :: ${String(extra).slice(0, 300)}` : "")); };

const session = { header: { id: "sess-nt", cwd, createdAt: "2026-12-05T10:00:00.000Z" } };
const agent = {
  session, status: "idle", inbox: { nextTurn: [], nextStep: [] },
  model: { current: () => ({ provider: "mock", model: "mock-1" }) },
  whenIdle: () => Promise.resolve(),
  runMaintenance: async (fn) => fn(new AbortController().signal),
};

emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
emit("session/event", session, {
  type: "user/message", seq: 2,
  data: { source: { kind: "user" }, content: [{ type: "text", text: "这个项目的部署脚本路径是 scripts/deploy.ps1，记一下。" }] },
});
emit("session/event", session, {
  type: "assistant/message", seq: 3,
  data: { turn: 1, message: { content: [{ type: "text", text: "已确认部署脚本是 scripts/deploy.ps1。" }] } },
});
const memDirGuess = () => {
  const p = join(root, "projects");
  if (!existsSync(p)) return "";
  for (const d of readdirSync(p)) {
    const m = join(p, d, "memory");
    if (existsSync(m)) return m;
  }
  return "";
};
emit("agent/turn-stopping", { agent, turn: 1 });

for (let i = 0; i < 120; i++) {
  if (memDirGuess() && existsSync(join(memDirGuess(), "MEMORY.md"))) {
    const files = readdirSync(memDirGuess()).filter((f) => f.endsWith(".md") && f !== "MEMORY.md");
    if (files.length) break;
  }
  await new Promise((r) => setTimeout(r, 50));
}

check(state.rounds.length === 2, `llm rounds=${state.rounds.length}`);
const r1 = state.rounds[0] || { tools: [], messages: [] };
const r2 = state.rounds[1] || { tools: [], messages: [] };
check(
  JSON.stringify(r1.tools) === JSON.stringify(["memory_list", "memory_recall", "memory_read"]),
  "round1 declared tools must be the read-only allowlist",
  r1.tools,
);
check(r2.tools.length === 0, "last round must not declare tools", r2.tools);

check(state.executed.length === 1 && state.executed[0] === "memory_list", "only the fresh whitelisted call executes", state.executed);
const toolMsgs = (r2.messages || []).filter((m) => m.role === "tool");
check(toolMsgs.length === 3, `every call needs a tool result (got ${toolMsgs.length})`);
const errMsgs = toolMsgs.filter((m) => m.isError === true);
check(errMsgs.length === 2, "duplicate + non-whitelisted calls must come back as errors", errMsgs.map((m) => m.content));
check(
  toolMsgs.some((m) => JSON.stringify(m.content).includes("RESULT:memory_list")),
  "executed result must be fed back",
  toolMsgs,
);
check(
  toolMsgs.some((m) => JSON.stringify(m.content).includes("重复")),
  "duplicate call must be short-circuited",
  toolMsgs,
);
const assistantMsgs = (r2.messages || []).filter((m) => m.role === "assistant");
check(assistantMsgs.length === 1, "one assistant tool-call message", assistantMsgs.length);
check(
  (assistantMsgs[0]?.content || []).filter((b) => b.type === "tool-call").length === 3,
  "assistant message carries all three calls",
  assistantMsgs[0]?.content,
);

const memDir = memDirGuess();
const files = memDir ? readdirSync(memDir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md") : [];
check(files.length === 1, "memory file written", files);
if (files.length) {
  const body = readFileSync(join(memDir, files[0]), "utf8");
  check(body.includes("native tool agent 写入的正文"), "written body", body);
  check(readFileSync(join(memDir, "MEMORY.md"), "utf8").includes("原生工具抽取条目"), "index synced");
}
const stFile = join(root, "_extract-state.json");
const st = existsSync(stFile) ? JSON.parse(readFileSync(stFile, "utf8")) : {};
check(st.cursorBySession?.["sess-nt"]?.seq === 3, "cursor advanced only after final writes", st.cursorBySession);

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
if (!fails.length) {
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {}
}
process.exit(fails.length ? 1 : 0);
