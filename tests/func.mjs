// 功能回归：mock-ctx 驱动真实插件，覆盖写/读/更新/删除/索引/命令/原生裁剪/编码守门
// 用法: node func.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const root = mkdtempSync(join(tmpdir(), "zcm-func-"));
const cwd = mkdtempSync(join(tmpdir(), "zcm-cwd-"));
const reg = { sections: [], tools: [], commands: [], handlers: new Map() };
const ctx = {
  systemPrompt: { section: (o) => reg.sections.push(o) },
  tools: { register: (d) => reg.tools.push(d) },
  commands: { register: (c) => reg.commands.push(c) },
  on: (ev, fn) => { if (!reg.handlers.has(ev)) reg.handlers.set(ev, []); reg.handlers.get(ev).push(fn); },
  llm: { stream: async function* () {} },
};
const cfg = { memoriesRoot: root, enabled: true, promptStyle: "native" };
mod.apply(ctx, cfg);

const tool = (n) => reg.tools.find((t) => t.name === n);
const sess = { header: { id: "sess-func", cwd, createdAt: new Date().toISOString() } };
const exec = { agent: { session: sess } };
const secText = () => reg.sections.find((s) => s.name === "zcode-memory").text({ agent: { session: { header: { cwd } } } });

const fails = [];
const check = (cond, msg, extra) => { if (!cond) fails.push(msg + (extra ? ` :: ${String(extra).slice(0, 400)}` : "")); };

// ---- 1. save ----
let r = await tool("memory_save").execute(
  { title: "项目路径约定", description: "ZCode 记忆目录位置", type: "project", body: "ZCode 记忆根在 E:\\zcode。", scope: "project" },
  exec,
);
check(r?.ok, "save ok", r);
const projDir = join(root, "projects");
check(existsSync(projDir), "projects dir created");
const dirs1 = existsSync(projDir) ? readdirSync(projDir) : [];
check(dirs1.length === 1, "project dir created", dirs1);
const pdir = join(projDir, dirs1[0] || "missing", "memory");
check(existsSync(pdir), "memory subdir created");
const files1 = readdirSync(pdir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md");
check(files1.length === 1, "memory file created", files1);
const memFile = join(pdir, files1[0]);
const memText = readFileSync(memFile, "utf8");
check(/node_type:\s*memory/.test(memText), "frontmatter node_type", memText.slice(0, 300));
check(/originSessionId:\s*"?sess-func"?/.test(memText), "frontmatter originSessionId", memText.slice(0, 300));

// ---- 2. 索引 ----
const idx = readFileSync(join(pdir, "MEMORY.md"), "utf8");
check(idx.includes("项目路径约定"), "index has title", idx);
const sec1 = secText();
check(sec1.includes("项目路径约定"), "injected section has title");
check(sec1.includes("Contents of"), "native index header");

// ---- 3. read ----
r = await tool("memory_read").execute({ name: "项目路径约定" }, exec);
check(r?.ok && r.hit, "read hit", r);
check(Array.isArray(r.matches) && r.matches.some((m) => String(m.body).includes("E:\\zcode")), "read body", r);

// ---- 4. update 合并 ----
r = await tool("memory_update").execute(
  { name: "项目路径约定", body: "补充：数据目录是 E:\\zcode，CLI 记忆在 C:\\Users\\Lenovo\\.zcode\\cli。" },
  exec,
);
check(r?.ok, "update ok", r);
const after = readFileSync(memFile, "utf8");
check(after.includes("CLI 记忆在"), "update merged", after);

// ---- 5. list / status ----
r = await tool("memory_list").execute({ scope: "project" }, exec);
check(r?.ok && JSON.stringify(r).includes("项目路径约定"), "list", r);

// ---- 6. reindex ----
writeFileSync(join(pdir, "MEMORY.md"), "# 记忆索引\n", "utf8");
r = await tool("memory_reindex").execute({ scope: "project", dryRun: false }, exec);
check(r?.ok, "reindex ok", r);
check(readFileSync(join(pdir, "MEMORY.md"), "utf8").includes("项目路径约定"), "reindex restored line");

// ---- 7. delete 归档 ----
r = await tool("memory_delete").execute({ name: "项目路径约定" }, exec);
check(r?.ok, "delete ok", r);
check(!existsSync(memFile), "file removed");
check(existsSync(join(pdir, "..", "_archive")), "_archive created (project root)");
check(!readFileSync(join(pdir, "MEMORY.md"), "utf8").includes("项目路径约定"), "index line removed");

// ---- 8. 命令 ----
const cmd = reg.commands[0];
r = await cmd.handler({ rawInput: "list", agent: { session: { header: { cwd } } } });
check(r?.kind === "success", "command list", r);
r = await cmd.handler({ rawInput: "status", agent: { session: { header: { cwd } } } });
check(r?.kind === "success" && r.text.includes("ZCode 记忆"), "command status", r);

// ---- 9. 原生裁剪：250 行索引触发 200 行 WARNING ----
const lines = ["# 记忆索引"];
for (let i = 0; i < 250; i++) lines.push(`- [条目 ${i}](m${i}.md) — 描述 ${i}`);
writeFileSync(join(pdir, "MEMORY.md"), lines.join("\n"), "utf8");
const sec2 = secText();
check(sec2.includes("WARNING: MEMORY.md"), "warning present", sec2.slice(-500));
check(/limit: 200/.test(sec2), "warning mentions 200", sec2.slice(-400));
const injected = sec2.split("Contents of")[1] || "";
const nLines = injected.split("\n").filter((l) => /^\s*- /.test(l)).length;
check(nLines <= 201, `clipped to <=200 lines, got ${nLines}`);

// ---- 10. GBK/非法 UTF-8 拒绝改写 ----
const gbkFile = join(pdir, "gbk-entry.md");
writeFileSync(gbkFile, Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00])); // UTF-16LE + BOM 但不合规范
const gbkBefore = readFileSync(gbkFile);
const gbkRes = await tool("memory_update").execute({ name: "gbk-entry", body: "新内容" }, exec);
check(gbkRes?.ok === false && /UTF-8/.test(String(gbkRes?.message || "")), "gbk guard rejects rewrite", gbkRes);
check(readFileSync(gbkFile).equals(gbkBefore), "gbk file bytes unchanged", null);

// ---- 11. update 保留未知 frontmatter 键 ----
const custom = join(pdir, "custom-fields.md");
writeFileSync(
  custom,
  '---\nname: custom-name\ndescription: "原始摘要"\nmetadata:\n  node_type: memory\n  type: "reference"\n  tags: [a, b]\n  created: "2026-01-01"\n---\n\n原始正文\n',
  "utf8",
);
writeFileSync(join(pdir, "MEMORY.md"), "- [自定义](custom-fields.md) — 原始摘要\n", "utf8");
r = await tool("memory_update").execute({ name: "custom-name", body: "更新后的正文" }, exec);
check(r?.ok, "update custom ok", r);
const ct = readFileSync(custom, "utf8");
check(ct.includes("tags: [a, b]"), "unknown frontmatter kept", ct);
check(ct.includes("created:") && ct.includes("2026-01-01"), "created kept", ct);
check(/name:\s*"?custom-name"?/.test(ct), "name not rewritten to slug", ct);
check(ct.includes("更新后的正文"), "body replaced", ct);

// ---- 12. 未闭合 HTML 注释不吞后续索引行 ----
writeFileSync(join(pdir, "MEMORY.md"), "# 索引\n<!-- 未闭合\n- [后续条目](later.md) — 不应消失\n", "utf8");
const sec3 = secText();
check(sec3.includes("后续条目"), "unclosed comment keeps following lines", sec3.slice(-400));

// ---- 13. 空索引不写 "# Memory Index" 标题 ----
writeFileSync(join(pdir, "MEMORY.md"), "", "utf8");
r = await tool("memory_save").execute({ title: "空索引后第一条", description: "x", type: "project", body: "b", scope: "project" }, exec);
check(r?.ok, "save into empty index ok", r);
const idxNew = readFileSync(join(pdir, "MEMORY.md"), "utf8");
check(!idxNew.includes("# Memory Index"), "no synthetic index heading", idxNew);
check(idxNew.startsWith("- ["), "index starts with list line", idxNew);

// ---- 14. UTF-16 / NUL 不当记忆文本（避免乱码进注入/召回） ----
writeFileSync(
  join(pdir, "utf16-entry.md"),
  Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("UTF16 记忆正文", "utf16le")]),
);
r = await tool("memory_list").execute({ scope: "project" }, exec);
check(!JSON.stringify(r).includes("UTF16 记忆正文"), "utf16 not parsed as text", r);
check(!JSON.stringify(r).includes("\uFFFD"), "utf16 no replacement chars", r);

// ---- 15. GBK 文本仍可读（回归） ----
writeFileSync(join(pdir, "gbk-ok.md"), Buffer.from([0xd6, 0xd0, 0xce, 0xc4])); // "中文" GBK
r = await tool("memory_read").execute({ name: "gbk-ok" }, exec);
check(
  Array.isArray(r.matches) && r.matches.some((m) => String(m.body).includes("中文")),
  "gbk still decodable",
  r,
);

// ---- 16. 缺 name + flow metadata：update 后必须仍是合法 YAML（单个 metadata 键） ----
const broken = join(pdir, "broken.md");
writeFileSync(broken, "---\ndescription: foo\nmetadata: {type: user}\n---\n\n旧正文\n", "utf8");
r = await tool("memory_update").execute({ name: "broken", body: "新正文", type: "feedback" }, exec);
check(r?.ok, "update broken-file ok", r);
const bt = readFileSync(broken, "utf8");
check((bt.match(/^metadata:/gm) || []).length === 1, "single metadata key", bt);
check(/^name:/m.test(bt), "missing name backfilled", bt);
check(!/^name:[^\n]*\n[ \t]+originSessionId/m.test(bt), "no orphan indented key after name", bt);
check(/type:\s*"?feedback"?/.test(bt), "type updated from flow to block", bt);

// ---- 17. 索引里的 ./x.md 与 .\x.md 要匹配同一行（不产生重复） ----
writeFileSync(join(pdir, "dot.md"), '---\nname: "dot"\ndescription: d\n---\n\nx\n', "utf8");
writeFileSync(join(pdir, "MEMORY.md"), "- [dot](./dot.md) — d\n", "utf8");
r = await tool("memory_update").execute({ name: "dot", description: "d2" }, exec);
check(r?.ok, "update with ./ index ok", r);
const di = readFileSync(join(pdir, "MEMORY.md"), "utf8");
check((di.match(/dot\.md\)/g) || []).length === 1, "no duplicate index line for ./", di);

// ---- 18. injectGlobal=false 时 global 写入必须被拒绝（不是写进黑洞） ----
r = await tool("memory_save").execute({ title: "全局被拒", description: "x", body: "b", scope: "global" }, exec);
check(r && r.ok === false, "global write rejected when injectGlobal=false", r);

// ---- 19. flow metadata 含列表：展开后 YAML 仍合法、列表不被逗号切坏 ----
const flowList = join(pdir, "flow-list.md");
writeFileSync(
  flowList,
  "---\nname: flow-list\ndescription: d\nmetadata: {type: user, tags: [a, b]}\n---\n\nbody\n",
  "utf8",
);
r = await tool("memory_update").execute({ name: "flow-list", body: "new body" }, exec);
check(r?.ok, "update flow-list ok", r);
const fl = readFileSync(flowList, "utf8");
check((fl.match(/^metadata:/gm) || []).length === 1, "single metadata after flow list", fl);
check(/tags: \[a, b\]/.test(fl), "nested list preserved", fl);
check(!/tags: \[a\n/.test(fl), "list not split on comma", fl);

// ---- 20. 多行 description（块标量）替换后不留续行 ----
const multi = join(pdir, "multi-desc.md");
writeFileSync(
  multi,
  "---\nname: multi-desc\ndescription: >\n  old line one\n  old line two\nmetadata:\n  node_type: memory\n  type: project\n---\n\nbody\n",
  "utf8",
);
r = await tool("memory_update").execute({ name: "multi-desc", description: "new desc", body: "body2" }, exec);
check(r?.ok, "update multi-desc ok", r);
const md2 = readFileSync(multi, "utf8");
check(/description: "?new desc"?/.test(md2), "desc replaced", md2);
check(!md2.includes("old line one"), "block scalar continuation removed", md2);
check((md2.match(/^metadata:/gm) || []).length === 1, "single metadata in multi-desc", md2);

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
console.error("root=" + root);
try { if (!fails.length) { rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); } } catch {}
process.exit(fails.length ? 1 : 0);
