// 依赖与语法守卫：CI / 本地 `npm run check` 用。
// 1) 所有发布代码与测试都过 `node --check`；
// 2) 发布入口（index.js / client.js / lib/*.mjs）只允许 `node:` 内置模块与相对路径 import，
//    保证「零依赖」这条硬约束不会被无意破坏；
// 3) package.json 的 files 必须包含 lib/（拆分后漏发会让 npm 包直接坏掉）。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, extname, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fails = [];
const ok = (cond, msg) => {
  if (!cond) fails.push(msg);
};

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if ([".js", ".mjs", ".cjs"].includes(extname(name))) out.push(p);
  }
  return out;
}

const runtimeFiles = [
  join(root, "index.js"),
  join(root, "mcp.mjs"),
  join(root, "client.js"),
  ...walk(join(root, "lib")),
];
const testFiles = walk(join(root, "tests"));
const allFiles = [...runtimeFiles, ...testFiles];

// 1) syntax
for (const file of allFiles) {
  const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  ok(r.status === 0, `node --check 失败: ${file}\n${r.stderr || r.stdout}`);
}

// 2) import specifiers（只查发布入口；测试允许 import 测试辅助文件）
const IMPORT_RE = /(?:^|[^.\w$])(?:import|export)\s[^"'`]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|(?:^|[^.\w$])import\s*["']([^"']+)["']/g;
const BARE_OK = new Set([]); // 运行时不允许任何裸包名
for (const file of runtimeFiles) {
  const text = readFileSync(file, "utf8");
  for (const m of text.matchAll(IMPORT_RE)) {
    const spec = m[1] || m[2] || m[3];
    if (!spec) continue;
    const okSpec = spec.startsWith("node:") || spec.startsWith("./") || spec.startsWith("../");
    ok(okSpec && !BARE_OK.has(spec), `非零依赖 import: ${file} -> ${spec}`);
  }
}

// 3) package.json files
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const files = new Set(pkg.files || []);
ok(files.has("index.js"), "package.json files 缺少 index.js");
ok(files.has("mcp.mjs"), "package.json files 缺少 mcp.mjs（MCP 服务器不会进 npm 包）");
ok(files.has("lib"), "package.json files 缺少 lib（拆分后的模块不会进 npm 包）");
ok(files.has("client.js"), "package.json files 缺少 client.js");
for (const f of ["index.js", "client.js"]) {
  ok(statSync(join(root, f)).isFile(), `发布入口不存在: ${f}`);
}
for (const name of readdirSync(join(root, "lib"))) {
  if (name.endsWith(".mjs")) ok(files.has("lib"), `lib/${name} 不会被发布`);
}

if (fails.length) {
  for (const f of fails) console.error("FAIL " + f);
  process.exit(1);
}
console.log(`ALL PASS (${allFiles.length} files checked, ${runtimeFiles.length} runtime entries)`);
