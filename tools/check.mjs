// 依赖与语法守卫：CI / 本地 `npm run check` 用。
// 1) 所有发布代码与测试都过 `node --check`；
// 2) 发布入口（index.js / client.js / lib/*.mjs）只允许 `node:` 内置模块与相对路径 import，
//    保证「零依赖」这条硬约束不会被无意破坏；
// 3) package.json 的 files 必须包含 lib/（拆分后漏发会让 npm 包直接坏掉）。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, extname, dirname, resolve, relative } from "node:path";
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

// 2) import/require specifiers（只查发布入口；测试允许 import 测试辅助文件）
// 先剥注释，避免 `// import "x"` 这种文档示例误报；再同时检查静态 import、import()、
// 模板 import(`...`)、require()/createRequire()（client.js 的宿主 require("react") 例外）。
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
const STATIC_RE =
  /(?:^|[^.\w$])(?:import|export)\s[^"'`]*?from\s*["']([^"']+)["']|(?:^|[^.\w$])import\s*["']([^"']+)["']/g;
// 不要求紧跟 `)`：import("x",) / import("x", { with: {} }) 都是合法语法，同样要检查。
// 非字面量 import()/require()/createRequire 一律拒绝（无法静态判断是否裸包名）。
const DYN_LITERAL_RE = /\bimport\s*\(\s*["']([^"']+)["']/g;
const DYN_TEMPLATE_RE = /\bimport\s*\(\s*`([^`]*)`/g;
const NON_LITERAL_IMPORT_RE = /\bimport\s*\(\s*(?!["'`])/;
const REQUIRE_RE = /\brequire\s*\(\s*["']([^"']+)["']/g;
const NON_LITERAL_REQUIRE_RE = /\brequire\s*\(\s*(?!["'`])/;
const CREATE_REQUIRE_RE = /\bcreateRequire\b/;
const BARE_OK = new Set([]); // 运行时不允许任何裸包名
const isRelOrBuiltin = (spec) => spec.startsWith("node:") || spec.startsWith("./") || spec.startsWith("../");
for (const file of runtimeFiles) {
  const text = stripComments(readFileSync(file, "utf8"));
  const client = file.endsWith("client.js");
  for (const re of [STATIC_RE, DYN_LITERAL_RE]) {
    for (const m of text.matchAll(re)) {
      const spec = m[1] || m[2];
      if (spec) ok(isRelOrBuiltin(spec) && !BARE_OK.has(spec), `非零依赖 import: ${file} -> ${spec}`);
    }
  }
  for (const m of text.matchAll(DYN_TEMPLATE_RE)) {
    const spec = m[1] || "";
    ok(isRelOrBuiltin(spec) && !spec.includes("${"), `非字面量/非相对 import(): ${file} -> \`${spec}\``);
  }
  if (NON_LITERAL_IMPORT_RE.test(text)) ok(false, `动态 import() 无法静态校验: ${file}`);
  for (const m of text.matchAll(REQUIRE_RE)) {
    const spec = m[1];
    if (client && spec === "react") continue; // 客户端 bundle 由宿主 ModuleLoader 提供
    ok(isRelOrBuiltin(spec) && !BARE_OK.has(spec), `非零依赖 require: ${file} -> ${spec}`);
  }
  if (!client && NON_LITERAL_REQUIRE_RE.test(text)) ok(false, `动态 require() 无法静态校验: ${file}`);
  if (!client && CREATE_REQUIRE_RE.test(text)) ok(false, `createRequire() 绕过零依赖守卫: ${file}`);
}

// 3) package.json files / bin
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const files = new Set(pkg.files || []);
ok(files.has("index.js"), "package.json files 缺少 index.js");
ok(files.has("mcp.mjs"), "package.json files 缺少 mcp.mjs（MCP 服务器不会进 npm 包）");
ok(files.has("lib"), "package.json files 缺少 lib（拆分后的模块不会进 npm 包）");
ok(files.has("client.js"), "package.json files 缺少 client.js");
ok(files.has("cordis.patch.yml"), "package.json files 缺少 cordis.patch.yml（dsh.bundle.patch 指向它）");
for (const f of ["index.js", "mcp.mjs", "client.js", "cordis.patch.yml"]) {
  ok(statSync(join(root, f)).isFile(), `发布入口不存在: ${f}`);
}
for (const [name, target] of Object.entries(pkg.bin || {})) {
  const rel = String(target).replace(/^\.\//, "");
  const top = rel.split("/")[0];
  ok(files.has(rel) || files.has(top), `bin ${name} 的目标不在 files: ${target}`);
  ok(statSync(join(root, rel)).isFile(), `bin ${name} 的目标不存在: ${target}`);
}

// 4) tests 目录的每个套件都必须在 npm test 里（新增测试文件不会被静默漏跑）
const testScript = String(pkg.scripts?.test || "");
for (const file of testFiles) {
  const rel = relative(root, file).replace(/\\/g, "/");
  ok(testScript.includes(rel), `测试未接入 npm test: ${rel}`);
}

if (fails.length) {
  for (const f of fails) console.error("FAIL " + f);
  process.exit(1);
}
console.log(`ALL PASS (${allFiles.length} files checked, ${runtimeFiles.length} runtime entries)`);
