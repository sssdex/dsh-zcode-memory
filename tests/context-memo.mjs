// N2 memo 作用域：同 cwd 不同 agentPreset 不能串注入；不同 cwd 不串；子代理不注入。
// 用法: node context-memo.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const root = mkdtempSync(join(tmpdir(), "zcm-memo-"));
const cwdA = mkdtempSync(join(tmpdir(), "zcm-memoA-"));
const cwdB = mkdtempSync(join(tmpdir(), "zcm-memoB-"));
const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
const ctx = {
  systemPrompt: { section: (o) => reg.sections.push(o), context: (o) => reg.contexts.push(o) },
  tools: { register: (d) => reg.tools.push(d) },
  commands: { register: (c) => reg.commands.push(c) },
  on: (ev, fn) => { if (!reg.handlers.has(ev)) reg.handlers.set(ev, []); reg.handlers.get(ev).push(fn); },
  llm: { stream: async function* () {} },
};
mod.apply(ctx, {
  memoriesRoot: root,
  enabled: true,
  promptStyle: "native",
  writeEnabled: true,
  agentMemoryEnabled: true,
  agentMemoryScope: "project",
  agentMemoryName: "reviewer",
});

const save = reg.tools.find((t) => t.name === "memory_save");
const exec = { agent: { session: { id: "sess-memo", header: { cwd: cwdA, createdAt: "2026-12-05T10:00:00.000Z" } } } };
const saved = await save.execute({ title: "MemoAlpha", description: "alpha", body: "alpha body", scope: "project" }, exec);
if (!saved.ok) {
  console.log("FAIL seed save:", saved.message);
  process.exit(1);
}

const mem = reg.contexts.find((c) => c.name === "zcode-memory");
const rulesSec = reg.sections.find((c) => c.name === "zcode-memory-rules");
if (!mem || !rulesSec) {
  console.log("FAIL: zcode-memory context/rules registration missing");
  process.exit(1);
}
// G9：规则在 section、索引在 context；断言看两段拼起来的完整注入文本。
const text = (cwd, preset, extra = {}) => {
  const arg = { agent: { session: { header: { cwd, agentPreset: preset, ...extra } } } };
  return `${String(rulesSec.text(arg))}\n\n${String(mem.text(arg))}`;
};
const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};

// 1. 自定义 agent → 有 Persistent Agent Memory；紧随其后的 standard 会话必须是纯项目索引。
const reviewer = text(cwdA, "reviewer");
const standard = text(cwdA, "standard");
check(reviewer.includes("Persistent Agent Memory"), "custom preset gets agent memory section", reviewer.length);
check(!standard.includes("Persistent Agent Memory"), "standard preset must not inherit agent section", standard.length);
check(reviewer.includes("MemoAlpha") && standard.includes("MemoAlpha"), "both sessions see the project index");

// 2. 反方向：先 standard 再 reviewer（间隔为 0，必须分别求值）。
const standard2 = text(cwdA, "standard");
const reviewer2 = text(cwdA, "reviewer");
check(!standard2.includes("Persistent Agent Memory"), "standard first must stay clean", standard2.length);
check(reviewer2.includes("Persistent Agent Memory"), "custom preset still gets its section after standard", reviewer2.length);

// 3. 不同 cwd：不能看到 A 的项目索引。
const other = text(cwdB, "standard");
check(!other.includes("MemoAlpha"), "different cwd must not share memo text", other.length);

// 4. 子代理不注入。
const sub = String(mem.text({ agent: { session: { header: { cwd: cwdA, agentPreset: "reviewer", origin: "subagent" } } } }));
check(sub === "", "subagent gets no memory context", sub);

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
if (!fails.length) {
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwdA, { recursive: true, force: true });
    rmSync(cwdB, { recursive: true, force: true });
  } catch {}
}
process.exit(fails.length ? 1 : 0);
