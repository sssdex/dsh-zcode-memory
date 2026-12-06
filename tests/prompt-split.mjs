// G9（v0.12）规则进 system、索引留 context：
// - `zcode-memory-rules` 走 systemPrompt.section；`zcode-memory` 走 context（索引）
// - 规则段只依赖配置/cwd/preset/工具集：索引文件增删不改变规则段文本（前缀缓存稳定）
// - agent memory 提示体在规则段、`## MEMORY.md` 索引在上下文段
// - writeEnabled=false：规则段只有只读 header（无 Notes），索引仍可读
// - v1.3.0：索引默认按会话冻结，直接改 MEMORY.md 不再刷新 context（写入工具/compaction 才重读）
// 用法: node prompt-split.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};

const root = mkdtempSync(join(tmpdir(), "zcm-split-"));
const cwd = mkdtempSync(join(tmpdir(), "zcm-splitcwd-"));

function makeCtx() {
  const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
  const ctx = {
    systemPrompt: {
      section: (o) => reg.sections.push(o),
      context: (o) => reg.contexts.push(o),
    },
    tools: {
      register: (d) => reg.tools.push(d),
      schemas: () => [{ name: "write" }, { name: "edit" }, { name: "read" }],
    },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  return { reg, ctx };
}

const cfg = { memoriesRoot: root, enabled: true, promptStyle: "native", writeEnabled: true };
const { reg, ctx } = makeCtx();
mod.apply(ctx, cfg);

const rulesSec = reg.sections.find((s) => s.name === "zcode-memory-rules");
const indexCtx = reg.contexts.find((c) => c.name === "zcode-memory");
check(!!rulesSec, "rules must be registered on the system channel (section)");
check(!!indexCtx, "index must be registered on the context channel");
check(!reg.contexts.some((c) => c.name === "zcode-memory-rules"), "rules must NOT be a user context snapshot");
// 基线（v0.11）只有一个注册，上面两条会失败：直接报错退出，别在 undefined 上崩。
if (!rulesSec || !indexCtx) {
  console.error("FAIL prompt-split");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}

const session = { header: { id: "sess-split", cwd, createdAt: "2026-12-05T09:00:00.000Z", agentPreset: "standard" } };
const arg = () => ({ agent: { session } });
const rules = () => String(rulesSec.text(arg()));
const index = () => String(indexCtx.text(arg()));

// 1. 空库：规则段有 header + Notes，索引段为空（原生不注入空 Contents 块）。
{
  const r = rules();
  check(r.includes("# Memory\n"), "rules must carry the # Memory header", r.slice(0, 200));
  check(r.includes("# Memory, notes and feedback"), "rules must carry the notes section");
  check(!r.includes("Contents of "), "rules must not contain the index block");
  check(index() === "", "empty index must not inject a context snapshot", index().slice(0, 200));
}

// 2. 写入后索引进 context，规则段文本保持逐字符不变（前缀缓存）。
const save = reg.tools.find((t) => t.name === "memory_save");
const exec = { agent: { session } };
const saved = await save.execute(
  { title: "SplitFact", description: "split hook", type: "project", body: "split body", scope: "project" },
  exec,
);
check(saved?.ok, "seed save failed", saved);
{
  const rBefore = rules();
  const iBefore = index();
  check(iBefore.includes("Contents of "), "index context must contain the Contents block", iBefore.slice(0, 300));
  check(iBefore.includes("SplitFact"), "index context must contain the saved entry");
  check(!iBefore.includes("# Memory, notes and feedback"), "notes must not leak into the index context");
  const idxFile = iBefore.match(/Contents of (.+?) \(/);
  check(!!idxFile, "cannot locate MEMORY.md path in index block", iBefore.slice(0, 200));
  if (idxFile) {
    appendFileSync(idxFile[1], "- [AppendedFact](appended.md) — appended\n");
    await new Promise((res) => setTimeout(res, 260));
    const rAfter = rules();
    const iAfter = index();
    // v1.3.0 起默认 indexRefresh:"session"：会话内**非本插件工具**造成的索引变化不重发快照
    // （外部进程 / autoExtract 写库）。工具写与 compaction 的表现见 index-freeze.mjs。
    check(iAfter === iBefore, "frozen index must not change on a plain file append", {
      lenBefore: iBefore.length,
      lenAfter: iAfter.length,
    });
    check(rAfter === rBefore, "rules text must stay byte-identical when the index changes");
    check(rBefore.length > 500, "rules text unexpectedly short", rBefore.length);
  }
}

// 3. agent memory：提示体在规则段，`## MEMORY.md` 在索引段。
{
  const cwd2 = mkdtempSync(join(tmpdir(), "zcm-splitagent-"));
  const agentDir = join(cwd2, ".zcode", "agent-memory", "reviewer");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "MEMORY.md"), "- [AgentFact](a.md) — agent hook\n");
  const { reg: reg3, ctx: ctx3 } = makeCtx();
  mod.apply(ctx3, {
    memoriesRoot: root,
    enabled: true,
    promptStyle: "native",
    agentMemoryEnabled: true,
    agentMemoryScope: "project",
    agentMemoryName: "reviewer",
  });
  const r3 = reg3.sections.find((s) => s.name === "zcode-memory-rules");
  const i3 = reg3.contexts.find((c) => c.name === "zcode-memory");
  const arg3 = { agent: { session: { header: { cwd: cwd2, agentPreset: "reviewer" } } } };
  const rt = String(r3?.text(arg3));
  const it = String(i3?.text(arg3));
  check(rt.includes("# Persistent Agent Memory"), "agent prompt must be in the rules section");
  check(!rt.includes("## MEMORY.md"), "agent index must not be in the rules section", rt.slice(-300));
  check(it.includes("## MEMORY.md"), "agent index belongs to the context section");
  check(it.includes("AgentFact"), "agent index must list the entry");
  rmSync(cwd2, { recursive: true, force: true });
}

// 4. writeEnabled=false：规则只读，Notes 不注入；索引仍注入。
{
  const { reg: reg4, ctx: ctx4 } = makeCtx();
  mod.apply(ctx4, { memoriesRoot: root, enabled: true, promptStyle: "native", writeEnabled: false });
  const r4 = String(reg4.sections.find((s) => s.name === "zcode-memory-rules")?.text(arg()));
  const i4 = String(reg4.contexts.find((c) => c.name === "zcode-memory")?.text(arg()));
  check(/Memory is read-only in this session/.test(r4), "read-only header missing", r4.slice(0, 200));
  check(!r4.includes("# Memory, notes and feedback"), "notes must not appear when writeEnabled=false");
  check(i4.includes("SplitFact"), "index should still be readable when write is disabled");
}

// 5. plugin 风格：中文指引在规则段，索引 + 日期在上下文段。
{
  const { reg: reg5, ctx: ctx5 } = makeCtx();
  mod.apply(ctx5, { memoriesRoot: root, enabled: true, promptStyle: "plugin" });
  const r5 = String(reg5.sections.find((s) => s.name === "zcode-memory-rules")?.text(arg()));
  const i5 = String(reg5.contexts.find((c) => c.name === "zcode-memory")?.text(arg()));
  check(r5.includes("[ZCode 记忆]"), "plugin rules missing");
  check(!r5.includes("### 项目记忆索引"), "plugin index must not be in the rules section");
  check(!/今天是 \d{4}-\d{2}-\d{2}/.test(r5), "volatile date must not be in the system rules section");
  check(i5.includes("### 项目记忆索引"), "plugin index missing from context");
  check(/今天是 \d{4}-\d{2}-\d{2}/.test(i5), "plugin date belongs to the context section");
}

// 6. G8：无 cwd + user scope agent memory 仍要注入（规则与索引都不依赖 workspaceRoot）；
//    project/local 没有 cwd 则整段跳过（agentMemoryRoot 会回落到 process.cwd()）。
{
  const store = mkdtempSync(join(tmpdir(), "zcm-splitstore-"));
  const agentDir = join(store, "agent-memory", "reviewer");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "MEMORY.md"), "- [UserScopeFact](u.md) — user scope hook\n");
  const { reg: reg6, ctx: ctx6 } = makeCtx();
  mod.apply(ctx6, {
    memoriesRoot: root,
    enabled: true,
    promptStyle: "native",
    agentMemoryEnabled: true,
    agentMemoryScope: "user",
    agentMemoryStorageRoot: store,
    agentMemoryName: "reviewer",
  });
  const r6 = reg6.sections.find((s) => s.name === "zcode-memory-rules");
  const i6 = reg6.contexts.find((c) => c.name === "zcode-memory");
  const arg6 = { agent: { session: { header: { agentPreset: "reviewer" } } } };
  const rt6 = String(r6?.text(arg6));
  const it6 = String(i6?.text(arg6));
  check(rt6.includes("# Persistent Agent Memory"), "no-cwd user scope must still get agent memory rules", rt6.slice(0, 200));
  check(it6.includes("## MEMORY.md"), "no-cwd user scope must still get the agent memory index");
  check(it6.includes("UserScopeFact"), "no-cwd user scope index must list entries");
  check(!rt6.includes("# Memory\n"), "no-cwd must not inject a project Memory header", rt6.slice(0, 200));
  check(!it6.includes("Contents of "), "no-cwd must not inject a project index block");

  // project scope 无 cwd：整段跳过。
  const { reg: reg7, ctx: ctx7 } = makeCtx();
  mod.apply(ctx7, {
    memoriesRoot: root,
    enabled: true,
    promptStyle: "native",
    agentMemoryEnabled: true,
    agentMemoryScope: "project",
    agentMemoryName: "reviewer",
  });
  const rt7 = String(reg7.sections.find((s) => s.name === "zcode-memory-rules")?.text(arg6));
  const it7 = String(reg7.contexts.find((c) => c.name === "zcode-memory")?.text(arg6));
  check(!rt7.includes("# Persistent Agent Memory"), "project scope without cwd must be skipped");
  check(!it7.includes("## MEMORY.md"), "project scope without cwd must not get an agent index");
  rmSync(store, { recursive: true, force: true });
}

// 7. G6：native + injectGlobal:true 时 global 索引也要可见（并标注 global）；
//    injectGlobal:false（默认）时仍不注入，避免把 ZCode 永不加载的全局记忆当项目事实。
{
  const globalDir = join(root, "global", "memory");
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(join(globalDir, "MEMORY.md"), "- [GlobalFact](g.md) — global hook\n");
  const { reg: reg8, ctx: ctx8 } = makeCtx();
  mod.apply(ctx8, { memoriesRoot: root, enabled: true, promptStyle: "native", injectGlobal: true });
  const i8 = String(reg8.contexts.find((c) => c.name === "zcode-memory")?.text(arg()));
  check(i8.includes("GlobalFact"), "injectGlobal:true must expose the global index in native style", i8.slice(0, 400));
  check(/scope="global"|global memory/i.test(i8), "global index must be labeled", i8.slice(0, 400));

  const { reg: reg9, ctx: ctx9 } = makeCtx();
  mod.apply(ctx9, { memoriesRoot: root, enabled: true, promptStyle: "native" });
  const i9 = String(reg9.contexts.find((c) => c.name === "zcode-memory")?.text(arg()));
  check(!i9.includes("GlobalFact"), "injectGlobal:false must not inject the global index", i9.slice(0, 400));
}

// 8. 复查 P2-A：plugin 规则段在「项目目录从无到有」时必须逐字符不变（目录行归索引段）。
{
  const cwd8 = mkdtempSync(join(tmpdir(), "zcm-splitplugin-"));
  const { reg: reg8p, ctx: ctx8p } = makeCtx();
  mod.apply(ctx8p, { memoriesRoot: root, enabled: true, promptStyle: "plugin" });
  const r8 = reg8p.sections.find((s) => s.name === "zcode-memory-rules");
  const i8 = reg8p.contexts.find((c) => c.name === "zcode-memory");
  const sess8 = { header: { id: "sess-plugin-stable", cwd: cwd8, createdAt: "2026-12-05T09:00:00.000Z" } };
  const arg8 = { agent: { session: sess8 } };
  const before = String(r8?.text(arg8));
  const idxBefore = String(i8?.text(arg8));
  check(!idxBefore.includes("项目记忆目录："), "plugin index must not announce a project dir before it exists", idxBefore.slice(0, 300));
  const save8 = reg8p.tools.find((t) => t.name === "memory_save");
  const saved8 = await save8.execute(
    { title: "PluginStable", description: "d", body: "b", scope: "project" },
    { agent: { session: sess8 } },
  );
  check(saved8?.ok, "plugin seed save failed", saved8);
  await new Promise((res) => setTimeout(res, 260));
  const after = String(r8?.text(arg8));
  const idxAfter = String(i8?.text(arg8));
  check(after === before, "plugin rules must stay byte-identical when the project dir appears");
  check(idxAfter.includes("项目记忆目录："), "plugin index should now announce the project dir", idxAfter.slice(0, 300));
  rmSync(cwd8, { recursive: true, force: true });
}

try {
  rmSync(root, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
} catch {
  /* noop */
}

if (fails.length) {
  console.error("FAIL prompt-split");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS prompt-split");
