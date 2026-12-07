// 失败/abort 后自动重跑：第一次 llm 抛错 → pending 保留 → finally 里 idle 直接重试成功
// 用法: node extract-retry.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const root = mkdtempSync(join(tmpdir(), "zcm-rty-"));
const cwd = mkdtempSync(join(tmpdir(), "zcm-rtyc-"));
const state = { calls: 0 };

const reg = { sections: [], tools: [], commands: [], handlers: new Map() };
const ctx = {
  systemPrompt: { section: (o) => reg.sections.push(o) },
  tools: { register: (d) => reg.tools.push(d) },
  commands: { register: (c) => reg.commands.push(c) },
  on: (ev, fn) => { if (!reg.handlers.has(ev)) reg.handlers.set(ev, []); reg.handlers.get(ev).push(fn); },
  llm: {
    stream: async function* () {
      state.calls++;
      if (state.calls === 1) throw new Error("mock transient failure");
      yield {
        type: "text-delta",
        text: JSON.stringify({
          writes: [{ op: "create", title: "重试成功条目", description: "第二次调用写入", type: "project", body: "重试后的正文。" }],
        }),
      };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  },
};
mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native" });

const emit = (ev, ...args) => { for (const fn of reg.handlers.get(ev) || []) fn(...args); };
const fails = [];
const check = (c, m, e) => { if (!c) fails.push(m + (e ? ` :: ${String(e).slice(0, 300)}` : "")); };

const session = { header: { id: "sess-rty", cwd, createdAt: "2026-12-05T11:00:00.000Z" } };
const agent = {
  session, status: "idle", inbox: { nextTurn: [], nextStep: [] },
  model: { current: () => ({ provider: "mock", model: "mock-1" }) },
  whenIdle: () => Promise.resolve(),
  runMaintenance: async (fn) => fn(new AbortController().signal),
};

emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
emit("session/event", session, {
  type: "user/message", seq: 2,
  data: { source: { kind: "user" }, content: [{ type: "text", text: "请记住这个项目的部署方式，以后每次都要用到它。" }] },
});
emit("session/event", session, { type: "assistant/message", seq: 3, data: { turn: 1, message: { content: [{ type: "text", text: "部署用 pnpm deploy。" }] } } });
emit("agent/turn-stopping", { agent, turn: 1 });

// 等两次调用与落盘
// 首次失败后插件按 5s 退避重试（lib/extract.mjs 的 nextRetryAt），等待窗口必须明显大于
// 5s + 一次模型调用：c8 覆盖率插桩会把子进程拖慢，6s 太紧（CI coverage job 曾因此假红）。
const deadline = Date.now() + 20000;
while (Date.now() < deadline) {
  const p = join(root, "projects");
  if (existsSync(p)) {
    const s = readdirSync(p);
    if (s.length) {
      const md = join(p, s[0], "memory");
      if (existsSync(md) && readdirSync(md).some((f) => f.endsWith(".md") && f !== "MEMORY.md")) break;
    }
  }
  await new Promise((r) => setTimeout(r, 50));
}

check(state.calls >= 2, "retry attempted after transient failure", state.calls);
const slugs = existsSync(join(root, "projects")) ? readdirSync(join(root, "projects")) : [];
const memDir = join(root, "projects", slugs[0] || "x", "memory");
const files = existsSync(memDir) ? readdirSync(memDir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md") : [];
check(files.length === 1, "retry wrote memory", files);
if (files.length) {
  const t = readFileSync(join(memDir, files[0]), "utf8");
  check(t.includes("重试后的正文"), "retry body", t);
}
const stFile = join(root, "_extract-state.json");
if (existsSync(stFile)) {
  const st = JSON.parse(readFileSync(stFile, "utf8"));
  check(st.lastOutcome === "ok", "final outcome ok after retry", st.lastOutcome);
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
if (fails.length) console.error("root=" + root);
else { try { rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); } catch {} }
process.exit(fails.length ? 1 : 0);
