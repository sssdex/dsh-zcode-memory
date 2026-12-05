// N1 边界：memory_save 的 O_APPEND 追加与永久失败回滚。
// 覆盖：末尾无换行、CRLF 保持、GBK/BOM 索引回滚、同名 rel 回 upsert 不重复、
//       MEMORY.md 为 symlink 时拒绝写入且回滚正文（无 symlink 权限则 skip）。
// 用法: node save-append-edges.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const root = mkdtempSync(join(tmpdir(), "zcm-append-"));
const cwd = mkdtempSync(join(tmpdir(), "zcm-appendcwd-"));
const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
const ctx = {
  systemPrompt: { section: (o) => reg.sections.push(o), context: (o) => reg.contexts.push(o) },
  tools: { register: (d) => reg.tools.push(d) },
  commands: { register: (c) => reg.commands.push(c) },
  on: (ev, fn) => { if (!reg.handlers.has(ev)) reg.handlers.set(ev, []); reg.handlers.get(ev).push(fn); },
  llm: { stream: async function* () {} },
};
mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native" });

const save = reg.tools.find((t) => t.name === "memory_save");
const exec = { agent: { session: { id: "sess-append", header: { cwd, createdAt: "2026-12-05T10:00:00.000Z" } } } };
const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};

const seed = await save.execute({ title: "Seed", description: "seed", body: "seed body", scope: "project" }, exec);
check(seed.ok, "seed save", seed);
function dirnameOf(p) {
  const i = Math.max(String(p).lastIndexOf("/"), String(p).lastIndexOf("\\"));
  return String(p).slice(0, i);
}
const projectDir = dirnameOf(seed.file);
const mem = join(projectDir, "MEMORY.md");
check(existsSync(projectDir), "project dir", projectDir);

// 工具函数：重置索引为给定内容（直接覆盖，绕过插件）。
function setIndex(content) {
  writeFileSync(mem, content, { encoding: "utf8" });
}
function readIndex() {
  return readFileSync(mem, "utf8");
}

// ---------- 1. 末尾无换行：追加行不能并进上一行 ----------
{
  setIndex("- [A](a.md) — a");
  writeFileSync(join(projectDir, "a.md"), "---\nname: a\n---\n\nA\n");
  const r = await save.execute({ title: "NoTrail", description: "d", body: "b", scope: "project" }, exec);
  const lines = readIndex().split(/\r?\n/).filter((l) => l !== "");
  check(r.ok, "no-trailing-newline save ok", r);
  check(lines.length === 2 && lines[0].startsWith("- [A]") && lines[1].startsWith("- [NoTrail]"), "no-trailing-newline appended as own line", lines);
}

// ---------- 2. CRLF 索引：追加行沿用 CRLF ----------
{
  setIndex("- [A](a.md)\r\n");
  const r = await save.execute({ title: "Crlf", description: "d", body: "b", scope: "project" }, exec);
  const bytes = readFileSync(mem, "utf8");
  const crlf = (bytes.match(/\r\n/g) || []).length;
  const bareLf = (bytes.match(/(?<!\r)\n/g) || []).length;
  check(r.ok, "crlf save ok", r);
  check(crlf === 2 && bareLf === 0, "appended line keeps CRLF", { crlf, bareLf, text: JSON.stringify(bytes) });
}

// ---------- 3. GBK 索引：拒绝写入并回滚正文 ----------
{
  const gbk = Buffer.from([0x2d, 0x20, 0xb2, 0xe2, 0xca, 0xd4, 0x0a]); // "- 测试\n" (GBK)
  writeFileSync(mem, gbk);
  const r = await save.execute({ title: "GbkDenied", description: "d", body: "b", scope: "project" }, exec);
  check(r.ok === false && /UTF-8/.test(r.message), "GBK index rejected", r);
  check(readFileSync(mem).equals(gbk), "GBK index bytes untouched");
  check(!existsSync(join(projectDir, "GbkDenied.md")), "body rolled back after permanent index failure");
}

// ---------- 4. BOM 索引：同上 ----------
{
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("- [A](a.md)\n")]);
  writeFileSync(mem, withBom);
  const r = await save.execute({ title: "BomDenied", description: "d", body: "b", scope: "project" }, exec);
  check(r.ok === false && /UTF-8/.test(r.message), "BOM index rejected", r);
  check(readFileSync(mem).equals(withBom), "BOM index bytes untouched");
  check(!existsSync(join(projectDir, "BomDenied.md")), "body rolled back on BOM index");
}

// ---------- 5. 索引已有同名 rel（正文不存在）：回退 upsert，不产生重复行 ----------
{
  setIndex("- [Dup](dup.md) — old hook\n");
  const r = await save.execute({ title: "Dup", description: "fresh hook", body: "b", scope: "project" }, exec);
  const lines = readIndex().split(/\r?\n/).filter((l) => l.trim());
  check(r.ok, "upsert fallback save ok", r);
  check(lines.filter((l) => l.includes("(dup.md)")).length === 1, "existing rel upserted without duplicate", lines);
  check(lines[0].includes("fresh hook"), "upsert refreshes hook", lines);
}

// ---------- 6. MEMORY.md 为 symlink：拒绝写入并回滚正文 ----------
{
  const sentinel = join(root, "sentinel.txt");
  writeFileSync(sentinel, "SENTINEL\n");
  unlinkSync(mem);
  let linked = false;
  try {
    symlinkSync(sentinel, mem, "file");
    linked = true;
  } catch {
    // Windows 无开发者模式/管理员：无权限建 symlink，跳过这一项。
  }
  if (linked) {
    const r = await save.execute({ title: "SymDenied", description: "d", body: "b", scope: "project" }, exec);
    check(r.ok === false && /symlink/i.test(r.message), "symlink index rejected", r);
    check(readFileSync(sentinel, "utf8") === "SENTINEL\n", "symlink target untouched");
    check(!existsSync(join(projectDir, "SymDenied.md")), "body rolled back on symlink index");
  } else {
    writeFileSync(mem, "- [A](a.md)\n");
    console.log("skip: symlink capability unavailable");
  }
}

// ---------- 7. G5：flow-map frontmatter 补戳（单行标量支持；嵌套/多行仍跳过） ----------
{
  const sess = { header: { id: "sess-append", cwd, createdAt: "2026-12-05T10:00:00.000Z" } };
  // 多个插件钩子都挂在 tools/post-execute（autoRemember 在补戳之前注册），逐个跑。
  const handlers = reg.handlers.get("tools/post-execute") || [];
  check(handlers.length > 0, "post-execute hook missing");
  const runStamp = async (file) => {
    const exec = { name: "write", arguments: { file_path: file }, agent: { session: sess } };
    for (const h of handlers) await h(exec, { isError: false }, async () => ({ kind: "accept" }));
    return readFileSync(file, "utf8");
  };

  const flow = join(projectDir, "flowmap.md");
  writeFileSync(flow, "---\nname: flowmap\ndescription: d\nmetadata: {type: user}\n---\n\nbody\n");
  const out = await runStamp(flow);
  check(/node_type:\s*memory/.test(out), "flow-map should be stamped with node_type", out.slice(0, 300));
  check(/originSessionId:\s*"?sess-append"?/.test(out), "flow-map should be stamped with originSessionId", out.slice(0, 300));
  check(/type:\s*user/.test(out), "flow-map existing key must be preserved", out.slice(0, 300));
  check(/^metadata:\s*$/m.test(out), "flow map should be expanded to a block map", out.slice(0, 300));

  const nested = join(projectDir, "nestedflow.md");
  const nestedSrc = "---\nname: nested\ndescription: d\nmetadata: {type: user, tags: [a, b]}\n---\n\nbody\n";
  writeFileSync(nested, nestedSrc);
  check((await runStamp(nested)) === nestedSrc, "nested flow-map must be left untouched");

  const multiline = join(projectDir, "multiflow.md");
  const multiSrc = "---\nname: multi\ndescription: d\nmetadata: {type: user,\n  tags: x}\n---\n\nbody\n";
  writeFileSync(multiline, multiSrc);
  check((await runStamp(multiline)) === multiSrc, "multi-line flow-map must be left untouched");

  const already = join(projectDir, "alreadystamped.md");
  const alreadySrc = "---\nname: done\ndescription: d\nmetadata:\n  node_type: memory\n  type: user\n  originSessionId: \"sess-append\"\n---\n\nbody\n";
  writeFileSync(already, alreadySrc);
  check((await runStamp(already)) === alreadySrc, "already-stamped file must not be rewritten");

  // 复查 P1：plain scalar 里的撇号不是引号——不能把两个键合并成一行写坏 YAML。
  const apos = join(projectDir, "apostrophe.md");
  writeFileSync(apos, "---\nname: apos\ndescription: d\nmetadata: {author: O'Neil, type: project}\n---\n\nbody\n");
  const aposOut = await runStamp(apos);
  check(/node_type:\s*memory/.test(aposOut), "apostrophe flow-map should be stamped", aposOut.slice(0, 300));
  check(/^ {2}author: O'Neil$/m.test(aposOut), "apostrophe value must stay on its own line", aposOut.slice(0, 300));
  check(/^ {2}type: project$/m.test(aposOut), "second key must not be merged into the first", aposOut.slice(0, 300));

  // 复查 P3：行尾注释的 flow map 也支持（注释不进入展开结果）。
  const tailNote = join(projectDir, "tailnote.md");
  writeFileSync(tailNote, "---\nname: tn\ndescription: d\nmetadata: {type: user} # note\n---\n\nbody\n");
  const tnOut = await runStamp(tailNote);
  check(/node_type:\s*memory/.test(tnOut), "flow-map with trailing comment should be stamped", tnOut.slice(0, 300));
  check(!tnOut.includes("# note"), "trailing comment must not leak into the expanded block");

  // 复查 P3：重复键本来就非法，整文件跳过（不猜保留哪个）。
  const dupKey = join(projectDir, "dupkey.md");
  const dupSrc = "---\nname: dup\ndescription: d\nmetadata: {a: 1, a: 2}\n---\n\nbody\n";
  writeFileSync(dupKey, dupSrc);
  check((await runStamp(dupKey)) === dupSrc, "duplicate-key flow-map must be left untouched");
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
if (!fails.length) {
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {}
}
process.exit(fails.length ? 1 : 0);
