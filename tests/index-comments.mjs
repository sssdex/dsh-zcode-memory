// G4（v0.12）索引注释剥离只删顶层：
// - 行首（0–3 空格）整块注释删除
// - 列表项缩进内的 `<!-- -->` 保留（原生 marked 只把行首块当 html token）
// - 未闭合的顶层注释不能吞掉后面的索引行
// 用法: node index-comments.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};

const PLANTED = [
  "<!-- top-level comment -->",
  "- [Alpha](alpha.md) — alpha hook",
  "  <!-- indented inside item -->",
  "- [Beta](beta.md) — beta hook",
  "  - [Nested](nested.md) — nested hook",
  "  <!-- after sublist, still inside Beta -->",
  "<!--",
  "block top",
  "-->",
  "- [Gamma](gamma.md) — gamma hook",
  "<!-- unclosed at end",
  "- [Delta](delta.md) — delta hook",
  "",
].join("\n");

async function capture(style) {
  const root = mkdtempSync(join(tmpdir(), `zcm-cmt-${style}-`));
  const cwd = mkdtempSync(join(tmpdir(), "zcm-cmtcwd-"));
  const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
  const ctx = {
    systemPrompt: {
      section: (o) => reg.sections.push(o),
      context: (o) => reg.contexts.push(o),
    },
    tools: { register: (d) => reg.tools.push(d), schemas: () => [{ name: "write" }] },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: style });
  const session = { header: { id: `sess-cmt-${style}`, cwd, createdAt: "2026-12-05T10:00:00.000Z" } };
  const save = reg.tools.find((t) => t.name === "memory_save");
  const saved = await save.execute({ title: "Seed", description: "seed", body: "seed body", scope: "project" }, { agent: { session } });
  if (!saved?.ok) {
    console.error("FAIL index-comments: seed save failed", saved);
    process.exit(1);
  }
  const projRoot = join(root, "projects");
  const projectDir = join(projRoot, readdirSync(projRoot)[0], "memory");
  writeFileSync(join(projectDir, "MEMORY.md"), PLANTED, "utf8");
  const idx = reg.contexts.find((c) => c.name === "zcode-memory");
  const text = String(idx?.text({ agent: { session } }) || "");
  mkdirSync(projectDir, { recursive: true });
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
  return text;
}

for (const style of ["plugin", "native"]) {
  const text = await capture(style);
  check(text.length > 0, `${style}: no index injected`);
  check(!text.includes("top-level comment"), `${style}: top-level comment must be stripped`, text.slice(0, 300));
  check(!text.includes("block top"), `${style}: multi-line top-level comment must be stripped`);
  check(text.includes("indented inside item"), `${style}: indented comment inside a list item must be kept`);
  // 复查 P3：子列表结束后缩进回到父项内容列，这条注释属于父项，不能被当顶层删掉。
  check(text.includes("after sublist, still inside Beta"), `${style}: comment after a nested sublist must stay in the parent item`);
  check(text.includes("Alpha") && text.includes("Beta") && text.includes("Gamma"), `${style}: entries lost`);
  check(text.includes("Delta"), `${style}: unclosed comment must not swallow later lines`, text.slice(-300));
}

if (fails.length) {
  console.error("FAIL index-comments");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS index-comments");
