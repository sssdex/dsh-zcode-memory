// G7（v0.12）：项目记忆默认按 workspaceRoot 精确哈希（对齐原生 Oqe）。
// - 子目录会话默认不读、也不写祖先目录的记忆
// - ancestorLookup:true 时才向上回溯，且注入文本标注「来自祖先工作区」
// - fallbackCwd 始终精确哈希，并标注「fallback 工作区」
// 用法: node ancestor-lookup.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 400)}` : ""));
};
const cleanups = [];
const mkTmp = (p) => {
  const d = mkdtempSync(join(tmpdir(), p));
  cleanups.push(d);
  return d;
};

// 每个场景独立 root/parent/sub：上一个场景在子目录写下的记忆不能影响下一个。
function newWorkspace() {
  const root = mkTmp("zcm-anc-");
  const parent = mkTmp("zcm-ancparent-");
  const sub = join(parent, "pkg", "sub");
  mkdirSync(sub, { recursive: true });
  return { root, parent, sub };
}

function makeCtx() {
  const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
  const ctx = {
    systemPrompt: { section: (o) => reg.sections.push(o), context: (o) => reg.contexts.push(o) },
    tools: { register: (d) => reg.tools.push(d), schemas: () => [{ name: "write" }] },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  return { reg, ctx };
}

function sessionFor(id, cwd) {
  return { header: { id, cwd, createdAt: "2026-12-05T10:00:00.000Z" } };
}

function indexText(reg, session) {
  const idx = reg.contexts.find((c) => c.name === "zcode-memory");
  return String(idx?.text({ agent: { session } }) || "");
}

async function seedParent(reg, ws, id = "sess-parent", title = "AncestorFact") {
  const save = reg.tools.find((t) => t.name === "memory_save");
  const session = sessionFor(id, ws.parent);
  const r = await save.execute(
    { title, description: "ancestor hook", body: "ancestor body", scope: "project" },
    { agent: { session } },
  );
  if (!r?.ok) {
    console.error("FAIL ancestor-lookup: seed save failed", r);
    process.exit(1);
  }
  return { parentDir: dirname(r.file), session };
}

// 1. 默认精确哈希：子目录不读祖先目录；写入也不能落进祖先目录。
{
  const ws = newWorkspace();
  const { reg, ctx } = makeCtx();
  mod.apply(ctx, { memoriesRoot: ws.root, enabled: true, promptStyle: "native" });
  const { parentDir } = await seedParent(reg, ws);
  const text = indexText(reg, sessionFor("sess-sub", ws.sub));
  check(text === "", "subdirectory session must not inherit ancestor memory by default", text.slice(0, 300));

  const save = reg.tools.find((t) => t.name === "memory_save");
  const before = readFileSync(join(parentDir, "MEMORY.md"), "utf8");
  const r = await save.execute(
    { title: "SubFact", description: "sub hook", body: "sub body", scope: "project" },
    { agent: { session: sessionFor("sess-sub", ws.sub) } },
  );
  check(r?.ok, "sub save ok", r);
  check(dirname(r.file) !== parentDir, "subdirectory save must create its own project dir", dirname(r.file));
  check(readFileSync(join(parentDir, "MEMORY.md"), "utf8") === before, "ancestor index must stay untouched");
  check(existsSync(join(dirname(r.file), "MEMORY.md")), "sub project index created");
}

// 2. ancestorLookup:true：回溯并把来源标出来。
{
  const ws = newWorkspace();
  const { reg, ctx } = makeCtx();
  mod.apply(ctx, { memoriesRoot: ws.root, enabled: true, promptStyle: "native", ancestorLookup: true });
  await seedParent(reg, ws, "sess-parent-lookup");
  const text = indexText(reg, sessionFor("sess-sub-lookup", ws.sub));
  check(text.includes("AncestorFact"), "ancestorLookup:true must reuse the ancestor index", text.slice(0, 300));
  check(/ancestor workspace/i.test(text), "ancestor index must be labeled", text.slice(0, 300));

  // plugin 风格：目录行已移入索引段（system 规则段必须与目录存在性无关）。
  const { reg: regP, ctx: ctxP } = makeCtx();
  mod.apply(ctxP, { memoriesRoot: ws.root, enabled: true, promptStyle: "plugin", ancestorLookup: true });
  const sessionP = sessionFor("sess-sub-plugin", ws.sub);
  const rulesP = String(regP.sections.find((s) => s.name === "zcode-memory-rules")?.text({ agent: { session: sessionP } }));
  const indexP = indexText(regP, sessionP);
  check(!/来自祖先工作区/.test(rulesP), "plugin rules must not depend on which project dir was found", rulesP.slice(0, 400));
  check(/来自祖先工作区/.test(indexP), "plugin index must label the ancestor workspace", indexP.slice(0, 400));
}

// 3. fallbackCwd：精确哈希 + 标注 fallback 工作区；fallback 指向子目录时不回溯。
{
  const ws = newWorkspace();
  const { reg, ctx } = makeCtx();
  mod.apply(ctx, { memoriesRoot: ws.root, enabled: true, promptStyle: "native", fallbackCwd: ws.parent });
  await seedParent(reg, ws, "sess-parent-fb");
  const text = indexText(reg, sessionFor("sess-fb", ws.sub));
  check(text.includes("AncestorFact"), "fallbackCwd must still be readable", text.slice(0, 300));
  check(/fallback workspace/i.test(text), "fallback index must be labeled", text.slice(0, 300));

  const ws2 = newWorkspace();
  const { reg: reg2, ctx: ctx2 } = makeCtx();
  mod.apply(ctx2, { memoriesRoot: ws2.root, enabled: true, promptStyle: "native", fallbackCwd: ws2.sub });
  await seedParent(reg2, ws2, "sess-parent-fb2");
  const t2 = indexText(reg2, sessionFor("sess-fb2", ws2.sub));
  check(t2 === "", "fallbackCwd must be exact: no ancestor walk-up", t2.slice(0, 300));
}

// 4. P2-2：fallback 是只读次级 project scope。子会话保存了自己的项目记忆后，
//    fallback 工作区的记忆不能被「精确目录」整段遮住（数据没丢，但注入/read/recall 都看不见）。
{
  const ws = newWorkspace();
  const { reg, ctx } = makeCtx();
  mod.apply(ctx, { memoriesRoot: ws.root, enabled: true, promptStyle: "native", fallbackCwd: ws.parent });
  const { parentDir } = await seedParent(reg, ws, "sess-parent-fb3");
  const subSession = sessionFor("sess-fb3", ws.sub);
  const save = reg.tools.find((t) => t.name === "memory_save");
  const r = await save.execute(
    { title: "SubFact", description: "sub hook", body: "sub body", scope: "project" },
    { agent: { session: subSession } },
  );
  check(r?.ok, "fallback case: sub save ok", r);
  check(dirname(r.file) !== parentDir, "fallback case: sub save must not write into the fallback dir", dirname(r.file));
  const text = indexText(reg, subSession);
  check(text.includes("SubFact"), "fallback case: sub index must be injected", text.slice(0, 500));
  check(
    text.includes("AncestorFact"),
    "fallback memory must stay visible after the sub session creates its own project dir",
    text.slice(0, 500),
  );
  check(/fallback workspace/i.test(text), "fallback block must stay labeled", text.slice(0, 500));
}

for (const d of cleanups) {
  try {
    rmSync(d, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

if (fails.length) {
  console.error("FAIL ancestor-lookup");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS ancestor-lookup");
