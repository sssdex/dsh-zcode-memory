// 后台抽取回归：mock 事件流 + mock llm，验证 5 轮工具代理 → 落盘 → 游标持久化
// 用法: node extract.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import {
  mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, rmSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const root = mkdtempSync(join(tmpdir(), "zcm-ex-"));
const cwd = mkdtempSync(join(tmpdir(), "zcm-excwd-"));
const state = { llmCalls: 0, lastPrompt: "" };

const reg = { sections: [], tools: [], commands: [], handlers: new Map() };
const ctx = {
  systemPrompt: { section: (o) => reg.sections.push(o) },
  tools: { register: (d) => reg.tools.push(d) },
  commands: { register: (c) => reg.commands.push(c) },
  on: (ev, fn) => { if (!reg.handlers.has(ev)) reg.handlers.set(ev, []); reg.handlers.get(ev).push(fn); },
  llm: {
    stream: async function* (opts) {
      state.llmCalls++;
      state.lastPrompt = JSON.stringify(opts.messages || "").slice(0, 4000);
      yield {
        type: "text-delta",
        text: JSON.stringify({
          writes: [
            { op: "create", title: "抽取回归条目", description: "自动抽取写入的条目", type: "project", body: "这是后台抽取写入的正文。" },
          ],
        }),
      };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  },
};
const cfg = { memoriesRoot: root, enabled: true, promptStyle: "native" };
mod.apply(ctx, cfg);

const emit = (ev, ...args) => { for (const fn of reg.handlers.get(ev) || []) fn(...args); };
const fails = [];
const check = (cond, msg, extra) => { if (!cond) fails.push(msg + (extra ? ` :: ${String(extra).slice(0, 300)}` : "")); };

const session = { header: { id: "sess-ex", cwd, createdAt: "2026-12-05T10:00:00.000Z" } };
let maintenanceRan = false;
const agent = {
  session, status: "idle", inbox: { nextTurn: [], nextStep: [] },
  model: { current: () => ({ provider: "mock", model: "mock-1" }) },
  whenIdle: () => Promise.resolve(),
  runMaintenance: async (fn) => { maintenanceRan = true; return fn(new AbortController().signal); },
};

emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
emit("session/event", session, {
  type: "user/message", seq: 2,
  data: { source: { kind: "user" }, content: [{ type: "text", text: "请帮我把这个项目的构建命令和路径整理成长期记忆，后面还要用。" }] },
});
emit("session/event", session, {
  type: "assistant/message", seq: 3,
  data: { turn: 1, message: { content: [{ type: "text", text: "构建命令是 pnpm build，产物在 dist。" }] } },
});
emit("agent/turn-stopping", { agent, turn: 1 });

// 等待异步抽取完成（最多 5s）
for (let i = 0; i < 100 && !maintenanceRan; i++) await new Promise((r) => setTimeout(r, 50));
for (let i = 0; i < 100; i++) {
  const p = join(root, "projects");
  if (existsSync(p)) {
    const s = readdirSync(p);
    if (s.length) {
      const memDirs = readdirSync(join(p, s[0], "memory"), { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith(".md") && d.name !== "MEMORY.md");
      if (memDirs.length) break;
    }
  }
  await new Promise((r) => setTimeout(r, 50));
}

check(maintenanceRan, "runMaintenance not called");
check(state.llmCalls >= 1, "llm not called");

const projRoot = join(root, "projects");
const slugs = existsSync(projRoot) ? readdirSync(projRoot) : [];
check(slugs.length === 1, "project dir", slugs);
const memDir = join(projRoot, slugs[0] || "x", "memory");
const files = existsSync(memDir)
  ? readdirSync(memDir, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith(".md") && d.name !== "MEMORY.md").map((d) => d.name)
  : [];
check(files.length === 1, "extracted memory file", files);
if (files.length) {
  const t = readFileSync(join(memDir, files[0]), "utf8");
  check(t.includes("后台抽取写入的正文"), "extracted body", t);
  check(/node_type:\s*memory/.test(t), "extracted frontmatter node_type", t);
  check(/originSessionId:\s*"?sess-ex"?/.test(t), "extracted originSessionId", t);
  const idx = readFileSync(join(memDir, "MEMORY.md"), "utf8");
  check(idx.includes("抽取回归条目"), "index synced", idx);
}

// 游标持久化
const stFile = join(root, "_extract-state.json");
check(existsSync(stFile), "extract state file");
if (existsSync(stFile)) {
  const st = JSON.parse(readFileSync(stFile, "utf8"));
  check(st.lastOutcome && st.lastOutcome !== "", "lastOutcome", st);
  const cur = st.cursorBySession?.["sess-ex"];
  check(cur && cur.seq === 3, "cursor seq persisted = 3", JSON.stringify(st.cursorBySession));
  check(cur && cur.createdAt === Date.parse("2026-12-05T10:00:00.000Z"), "cursor createdAt", JSON.stringify(cur));
}

// 第二轮：短文本应跳过且不调 llm
const before = state.llmCalls;
emit("session/event", session, { type: "turn/start", seq: 4, data: { turn: 2 } });
emit("session/event", session, { type: "user/message", seq: 5, data: { source: { kind: "user" }, content: [{ type: "text", text: "嗯" }] } });
emit("agent/turn-stopping", { agent, turn: 2 });
await new Promise((r) => setTimeout(r, 300));
check(state.llmCalls === before, "short prose should skip extraction", { before, after: state.llmCalls });
if (existsSync(stFile)) {
  const st = JSON.parse(readFileSync(stFile, "utf8"));
  check(st.lastSkipReason === "short-prose", "skip reason recorded", st.lastSkipReason);
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
if (fails.length) console.error("root=" + root);
else { try { rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); } catch {} }
process.exit(fails.length ? 1 : 0);
