#!/usr/bin/env node
// dsh-zcode-memory MCP server — 把同一套记忆引擎（索引/召回/写入/自愈）通过 MCP stdio
// 暴露给任何支持 Model Context Protocol 的客户端（ZCode / Claude Desktop / Cursor…）。
//
// 零依赖：只 import node: 内置模块与本地 lib；协议是 newline-delimited JSON-RPC 2.0。
//
// 用法：
//   node mcp.mjs --root ~/.zcode/cli/memories --cwd D:/zcode文件
//   ZCODE_MEMORY_ROOT=... ZCODE_MEMORY_CWD=... node mcp.mjs
// 参数：
//   --root <dir>       记忆根（默认 ~/.zcode/cli/memories）
//   --cwd <dir>        项目工作区（默认进程 cwd；决定项目库哈希）
//   --fallback-cwd <dir> 只读回退工作区（读不到当前 cwd 的项目库时用它）
//   --extra-root <dir> 额外只读根，可重复；或 ZCODE_MEMORY_EXTRA_ROOTS（JSON 数组）
//   --global           注入/允许 global scope
//   --read-only        禁止写入（memory_save/update/delete/reindex 拒绝）
//   --pretty           工具结果用 2 空格缩进（默认关闭：minify 省 18% 左右字符）
//   --version / --help
//
// stdout 只写协议消息；日志一律走 stderr。

import { createInterface } from "node:readline";
import { randomUUID, createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve, dirname, basename, relative, isAbsolute, sep } from "node:path";
import { readFileSync, lstatSync, mkdirSync, writeFileSync, openSync, readSync, closeSync } from "node:fs";

import * as plugin from "./index.js";
import { expandHome, normCfg, readScopes, readText, safeSliceChars } from "./lib/base.mjs";
import { NATIVE_INDEX_MAX_CHARS } from "./lib/index-render.mjs";
import { readSettingsState, settingsStatePath } from "./lib/settings-state.mjs";
import { normalizeTotpSecret, remainingSeconds, totp } from "./lib/totp.mjs";

const PKG = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const VERSION = PKG.version;

function die(message) {
  process.stderr.write(`[zcode-memory-mcp] ${message}\n`);
  process.exit(2);
}

// 严格解析：支持 `--flag value` 与 `--flag=value`；--extra-root 可重复；
// 未知参数/缺值直接退出（拼错 `--readonly` 不能静默退化成可写模式）。
function parseArgs(list) {
  const opts = { extraRoots: [], global: false, readOnly: false, pretty: false, help: false, version: false, setNpmTotp: false };
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (raw === "-h" || raw === "--help") {
      opts.help = true;
      continue;
    }
    if (raw === "-v" || raw === "--version") {
      opts.version = true;
      continue;
    }
    if (typeof raw !== "string" || !raw.startsWith("--")) die(`未知参数：${raw}（--help 查看用法）`);
    const eq = raw.indexOf("=");
    const name = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const value = () => {
      if (inline !== undefined) {
        if (!inline) die(`${name} 缺少参数值`);
        return inline;
      }
      const next = list[++i];
      if (next === undefined || String(next).startsWith("--")) die(`${name} 缺少参数值`);
      return next;
    };
    // 布尔参数也接受 --flag=true/false：否则 `--global=false` 会被当成开启（方向相反）。
    const boolFlag = () => {
      if (inline === undefined) return true;
      const v = inline.toLowerCase();
      if (v === "true" || v === "1") return true;
      if (v === "false" || v === "0") return false;
      return die(`${name} 只接受 true/false/1/0`);
    };
    switch (name) {
      case "--root":
        opts.root = value();
        break;
      case "--cwd":
        opts.cwd = value();
        break;
      case "--fallback-cwd":
        opts.fallbackCwd = value();
        break;
      case "--extra-root":
        opts.extraRoots.push(value());
        break;
      case "--global":
        opts.global = boolFlag();
        break;
      case "--read-only":
        opts.readOnly = boolFlag();
        break;
      case "--pretty":
        opts.pretty = boolFlag();
        break;
      case "--set-npm-totp":
        opts.setNpmTotp = boolFlag();
        break;
      default:
        die(`未知参数：${name}（--help 查看用法）`);
    }
  }
  return opts;
}

const argv = process.argv.slice(2);
const OPTS = parseArgs(argv);
if (OPTS.help) {
  process.stderr.write(
    [
      "dsh-zcode-memory MCP server",
      "",
      "用法: node mcp.mjs [--root DIR] [--cwd DIR] [--fallback-cwd DIR] [--extra-root DIR]... [--global] [--read-only] [--pretty]",
      "      node mcp.mjs --set-npm-totp    # 从 stdin 读 otpauth:// 或 base32，写入本机 npm-totp.json",
      "",
      "环境变量: ZCODE_MEMORY_ROOT / ZCODE_MEMORY_CWD / ZCODE_MEMORY_FALLBACK_CWD / ZCODE_MEMORY_EXTRA_ROOTS(JSON) / ZCODE_MEMORY_READ_ONLY=1",
      "          ZCODE_NPM_TOTP_SECRET（otpauth:// 或 base32）/ ZCODE_NPM_TOTP_FILE（覆盖密钥文件路径）",
      "工具: memory_read / memory_recall / memory_save / memory_update / memory_delete / memory_list / memory_status / memory_reindex",
      "      （配置了 npm TOTP 密钥时另有 npm_totp）",
      "",
    ].join("\n"),
  );
  process.exit(0);
}
if (OPTS.version) {
  process.stdout.write(VERSION + "\n");
  process.exit(0);
}

// npm TOTP 密钥只存本机（默认 ~/.zcode/mcp/zcode-memory/npm-totp.json），不进仓库/npm 包。
// 测试可用 ZCODE_NPM_TOTP_FILE 指到临时文件，避免碰真实配置。
const TOTP_FILE = process.env.ZCODE_NPM_TOTP_FILE || join(homedir(), ".zcode", "mcp", "zcode-memory", "npm-totp.json");

if (OPTS.setNpmTotp) {
  process.stderr.write(`把 npm 的 otpauth:// 链接或 base32 密钥粘贴进来，回车结束（写入 ${TOTP_FILE}）: `);
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let gotLine = false;
  input.once("line", (line) => {
    gotLine = true;
    try {
      const secret = normalizeTotpSecret(line);
      totp(secret); // 先验证能解码（严格校验见 lib/totp.mjs）
      mkdirSync(dirname(TOTP_FILE), { recursive: true });
      writeFileSync(TOTP_FILE, JSON.stringify({ secret, updatedAt: new Date().toISOString() }, null, 2) + "\n", {
        mode: 0o600,
      });
      const now = Date.now();
      process.stderr.write(`\n已写入 ${TOTP_FILE}\n当前验证码：${totp(secret, { time: now })}（${remainingSeconds(now)} 秒后轮换）\n`);
      process.exit(0);
    } catch (error) {
      process.stderr.write(`\n失败：${error?.message || error}\n`);
      process.exit(1);
    }
  });
  // stdin 直接 EOF（无输入）时不能永远挂起：readline 的 line 永远不会触发。
  input.once("close", () => {
    if (gotLine) return;
    process.stderr.write("\n失败：没有读到密钥（stdin 已关闭）\n");
    process.exit(1);
  });
  // 顶层 await 保持进程存活，等 stdin 一行后由 handler 退出。
  await new Promise(() => {});
}

function parseExtraRoots(cliRoots) {
  const out = Array.isArray(cliRoots) ? [...cliRoots] : [];
  const raw = process.env.ZCODE_MEMORY_EXTRA_ROOTS;
  if (!raw) return out;
  const text = raw.trim();
  if (text.startsWith("[")) {
    try {
      const arr = JSON.parse(text);
      if (Array.isArray(arr)) out.push(...arr);
    } catch (error) {
      process.stderr.write(`[zcode-memory-mcp] 忽略非法 ZCODE_MEMORY_EXTRA_ROOTS: ${error.message}\n`);
    }
    return out;
  }
  out.push(...text.split(/[;\n]+/).map((s) => s.trim()).filter(Boolean));
  return out;
}

const root = expandHome(OPTS.root || process.env.ZCODE_MEMORY_ROOT || "~/.zcode/cli/memories");
const cwd = resolve(OPTS.cwd || process.env.ZCODE_MEMORY_CWD || process.cwd());
const fallbackCwd = OPTS.fallbackCwd || process.env.ZCODE_MEMORY_FALLBACK_CWD || "";
const readOnly = OPTS.readOnly || process.env.ZCODE_MEMORY_READ_ONLY === "1";
const injectGlobal = OPTS.global;
const extraReadRoots = parseExtraRoots(OPTS.extraRoots);

const cfg = {
  memoriesRoot: root,
  enabled: true,
  writeEnabled: !readOnly,
  injectGlobal,
  extraReadRoots,
  fallbackCwd: fallbackCwd ? resolve(fallbackCwd) : "",
  // MCP 进程没有宿主 LLM 路由：关掉后台抽取/召回，只做显式工具调用。
  autoExtract: false,
  autoRecall: false,
  // 允许外部记忆根（只读）参与 read/recall/list/status。
  promptStyle: "plugin",
};

// 最小 mock 宿主：只为了实现插件注册面。settings API / sandbox / 抽取都不会真正运行。
const registry = { tools: [], sections: [], contexts: [], commands: [], handlers: new Map() };
const mockCtx = {
  systemPrompt: { section: (s) => registry.sections.push(s), context: (c) => registry.contexts.push(c) },
  tools: { register: (t) => registry.tools.push(t), schemas: () => [{ name: "write" }, { name: "edit" }] },
  commands: { register: (c) => registry.commands.push(c) },
  on: (event, fn) => {
    if (!registry.handlers.has(event)) registry.handlers.set(event, []);
    registry.handlers.get(event).push(fn);
  },
  get: () => undefined,
  llm: { stream: async function* () {} },
};

plugin.apply(mockCtx, cfg);
// 资源列举直接用归一化后的配置（raw cfg 没有 injectProject 默认值，会漏掉项目库）。
const scopedCfg = normCfg(cfg);

const tools = new Map(registry.tools.filter((t) => t && typeof t.name === "string").map((t) => [t.name, t]));

// npm 2FA 便利工具：密钥优先环境变量，其次本机文件；只暴露 npm_totp，不回显密钥。
function loadNpmTotpSecret() {
  const env = process.env.ZCODE_NPM_TOTP_SECRET;
  if (env) {
    try {
      return normalizeTotpSecret(env);
    } catch (error) {
      process.stderr.write(`[zcode-memory-mcp] 忽略非法 ZCODE_NPM_TOTP_SECRET: ${error.message}\n`);
    }
  }
  try {
    const raw = JSON.parse(readFileSync(TOTP_FILE, "utf8"));
    if (raw && typeof raw.secret === "string" && raw.secret.trim()) return normalizeTotpSecret(raw.secret);
  } catch {
    /* 未配置或不可读：不启用 npm_totp */
  }
  return "";
}
const npmTotpSecret = loadNpmTotpSecret();
if (npmTotpSecret) {
  tools.set("npm_totp", {
    name: "npm_totp",
    description:
      "生成 npm 发布用的 6 位 TOTP 验证码（30 秒轮换，返回剩余秒数）。仅在配置了本机 npm TOTP 密钥时可用。" +
      "验证码等同第二因素，只应用于本机 npm 发布，不要转发给不可信的第三方。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      const now = Date.now();
      return { ok: true, code: totp(npmTotpSecret, { time: now }), remaining: remainingSeconds(now) };
    },
  });
}

function makeSession() {
  return {
    header: { id: `mcp-${randomUUID()}`, cwd, createdAt: new Date().toISOString(), origin: "user", delegationDepth: 0 },
    surface: {},
  };
}

// ---------- MCP 层的输出整形（省 token） ----------
// 工具实现（lib/tools.mjs）与插件本体、自动抽取子代理共用同一份定义和返回值，
// 改那边的默认值会同时改变插件行为并打红既有断言。所以裁剪只放在这里：
// 工具照旧执行，MCP 在回包前按 name 投影。
const MCP_LIST_DEFAULT_LIMIT = 50;
const MCP_LIST_MAX_LIMIT = 200;
// ZCode 对 MCP 工具结果有 50,000 字节的模型预算（resultBudget.maxModelBytes），超了会截断成
// 非法 JSON。列表分页同时受条数与序列化字节数约束，留 5k 余量。
const MCP_LIST_MAX_BYTES = 45000;
const MCP_STATUS_LINK_PREVIEW = 5;
const MCP_STATUS_EXTRACT_FIELDS = ["lastOutcome", "lastError", "backlogCount", "consecutiveFailures"];
// MEMORY.md 是索引不是正文：与注入预算同口径封顶，避免手写大文件整段回灌。
const MCP_RESOURCE_MAX_CHARS = NATIVE_INDEX_MAX_CHARS;
const MCP_RESOURCE_MAX_BYTES = 45000;

// 布尔参数显式识别 true/false/1/0（含字符串形式），其余回退默认值——
// brief 与 detail 必须同口径，否则 "false"/"true" 会静默走到相反分支。
function asBoolFlag(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  if (raw === true || raw === 1 || raw === "true" || raw === "1") return true;
  if (raw === false || raw === 0 || raw === "false" || raw === "0") return false;
  return fallback;
}

// 记忆条目的绝对路径换成相对所属记忆目录的 path：省掉每条 ~90 字符的公共前缀，
// 又保留「同名消歧 / 传给 memory_update|delete 的 rel」的用途。
function relFromScopes(file, dirs) {
  if (typeof file !== "string" || !file) return "";
  const abs = resolve(file);
  for (const entry of dirs) {
    const rel = relative(resolve(entry.dir), abs);
    if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return rel.split(sep).join("/");
  }
  return basename(abs);
}

function mcpListLimit(raw) {
  if (raw === undefined || raw === null || raw === "") return MCP_LIST_DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return MCP_LIST_DEFAULT_LIMIT;
  // 0.5 这类小数向下取整会变 0 条：至少给 1 条，上限 200。
  return Math.max(1, Math.min(Math.floor(n), MCP_LIST_MAX_LIMIT));
}

function projectList(value, args) {
  if (!value || typeof value !== "object" || value.ok === false) return value;
  const all = Array.isArray(value.items) ? value.items : [];
  const brief = asBoolFlag(args?.brief, true); // 默认 brief；brief:false 回完整字段（含 file）
  const limit = mcpListLimit(args?.limit);
  const dirs = readScopes(scopedCfg, cwd);
  // 两种模式用同一排序（精确 mtime 降序，相同按 name 码点）：分页截出来的才是有意义的前 N 条。
  const rows = all.map((x) => {
    // updated 只到天（localDate 返回 YYYY-MM-DD）：排序用精确 mtime，输出仍只给日期。
    let mtimeMs = 0;
    try {
      mtimeMs = lstatSync(x.file).mtimeMs;
    } catch {
      /* 文件刚被删：按 0 排到最后 */
    }
    return { x, mtimeMs };
  });
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.x.name < b.x.name ? -1 : a.x.name > b.x.name ? 1 : 0));
  const page = [];
  for (const { x } of rows) {
    if (page.length >= limit) break;
    const item = brief
      ? {
          name: x.name,
          // 索引行缺失时 title 会是空串：回退到 name，避免 brief 条目只剩一个字段可读。
          title: x.title || x.name,
          type: x.type,
          scope: x.scope,
          updated: x.updated,
          readOnly: x.readOnly === true,
          rel: relFromScopes(x.file, dirs),
        }
      : x;
    const next = page.concat([item]);
    if (page.length > 0 && Buffer.byteLength(JSON.stringify(next)) > MCP_LIST_MAX_BYTES) break;
    page.push(item);
  }
  return {
    ok: true,
    message: `${all.length} 条${page.length < all.length ? `（显示前 ${page.length} 条）` : ""}`,
    total: all.length,
    hasMore: page.length < all.length,
    items: page,
  };
}

function projectStatus(value, args) {
  if (!value || typeof value !== "object" || value.ok === false) return value;
  if (asBoolFlag(args?.detail, false)) return value; // 排障要全量：19 条断链全名 + extract 16 字段
  const links = Array.isArray(value.brokenLinks) ? value.brokenLinks : [];
  const extract = value.extract && typeof value.extract === "object" ? value.extract : {};
  const preview = {};
  for (const key of MCP_STATUS_EXTRACT_FIELDS) if (extract[key] !== undefined) preview[key] = extract[key];
  return {
    ok: true,
    message: value.message,
    dirs: value.dirs,
    files: value.files,
    indexLines: value.indexLines,
    brokenLinkCount: links.length,
    brokenLinks: links.slice(0, MCP_STATUS_LINK_PREVIEW),
    ...(links.length > MCP_STATUS_LINK_PREVIEW ? { brokenLinksMore: links.length - MCP_STATUS_LINK_PREVIEW } : {}),
    extract: preview,
  };
}

// 仅供 MCP 暴露的参数：不在共享工具定义里，避免影响插件/抽取代理的 schema 与选择行为。
const MCP_PARAM_PATCH = {
  memory_list: {
    limit: { type: "number", description: "最多返回条数（默认 50，最大 200）。" },
    brief: {
      type: "boolean",
      description: "默认 true：只回 name/title/type/scope/updated/readOnly/rel；false 回完整字段（含 file 绝对路径）。",
    },
  },
  memory_status: {
    detail: { type: "boolean", description: "true 时返回完整诊断（全部断链与 extract 全字段）。默认 false。" },
  },
};

// 工具级描述在 MCP 层补一句默认行为：共享 description 由插件与抽取代理共用，不能在那里改。
const MCP_DESCRIPTION_SUFFIX = {
  memory_list: " Returns brief rows (no absolute path) by default; pass brief:false for full fields and limit for page size.",
  memory_status: " Returns a summary by default; pass detail:true for full diagnostics.",
};

function mcpToolDescription(tool) {
  const suffix = MCP_DESCRIPTION_SUFFIX[tool.name];
  return suffix ? `${tool.description || ""}${suffix}` : tool.description || "";
}

function mcpInputSchema(tool) {
  const base = tool.parameters || { type: "object", properties: {}, additionalProperties: false };
  const patch = MCP_PARAM_PATCH[tool.name];
  // 必须新建对象：t.parameters 与插件注册面共享，原地改会污染其它调用路径。
  return patch
    ? { ...base, properties: { ...(base.properties || {}), ...patch } }
    : { ...base, properties: { ...(base.properties || {}) } };
}

function projectToolValue(name, value, args) {
  if (name === "memory_list") return projectList(value, args);
  if (name === "memory_status") return projectStatus(value, args);
  return value;
}

function toolResult(value) {
  let text;
  if (typeof value === "string") text = value;
  else {
    try {
      // 默认 minify：缩进对模型无信息增益，占 10–19% 字符（memory_list/status 尤其明显）。
      text = JSON.stringify(value, null, OPTS.pretty ? 2 : undefined);
    } catch {
      text = String(value);
    }
  }
  return { content: [{ type: "text", text }], isError: value && typeof value === "object" && value.ok === false };
}

async function callTool(name, args) {
  const tool = tools.get(name);
  if (!tool) return { __notFound: true, available: [...tools.keys()].sort() };
  try {
    const value = await tool.execute(args && typeof args === "object" ? args : {}, {
      agent: { session: makeSession(), status: "running", model: { current: () => undefined } },
      toolName: name,
      toolCallId: randomUUID(),
    });
    return toolResult(projectToolValue(name, value, args));
  } catch (error) {
    return { content: [{ type: "text", text: `工具执行失败：${error?.message || String(error)}` }], isError: true };
  }
}

// 设置页的总开关（<root>/_settings.json）对 MCP 同样有效：工具侧由 readCfg 每次叠加，
// resources 侧原本绕过了它（关闭后仍能枚举/读出 MEMORY.md）。坏文件/链接/过大按关闭处理，
// 与插件启动时的 fail-closed 一致。
function settingsDisabled() {
  // 用归一化配置的 memoriesRoot：--root 是 junction/UNC 别名时与工具侧 readCfg 指向同一文件。
  const cfg = { memoriesRoot: scopedCfg.memoriesRoot || root };
  const st = readSettingsState(cfg);
  if (st.error !== "") return true; // 坏 JSON/符号链接/过大：fail-closed
  if (st.enabled === false) return true;
  // 文件存在且能解析，但 enabled 不是布尔（如 {"enabled":"false"} / {"enabled":0}）：
  // readSettingsState 把它当「没有偏好」→ 原来会 fail-open。这里按关闭处理。
  if (st.enabled === null && !st.missing) {
    try {
      const raw = JSON.parse(readFileSync(settingsStatePath(cfg), "utf8"));
      if (raw && Object.prototype.hasOwnProperty.call(raw, "enabled") && typeof raw.enabled !== "boolean") return true;
    } catch {
      return true;
    }
  }
  return false;
}

// 资源 URI 必须唯一：同一 scope 可能对应多个目录（cwd 与 fallbackCwd 都是 project，
// 外部根可能同时有 project/global）。目录哈希去掉歧义，tag 只负责可读性。
function resourceTag(entry) {
  const kind = entry.external ? "external" : entry.scope === "global" ? "global" : "project";
  const hash = createHash("sha1").update(String(entry.dir)).digest("hex").slice(0, 8);
  return `${kind}-${hash}`;
}

function buildResources() {
  const map = new Map();
  if (settingsDisabled()) return map;
  for (const entry of readScopes(scopedCfg, cwd)) {
    const file = join(entry.dir, "MEMORY.md");
    // list 与 read 必须同口径：目录/symlink 不能列出来后又读不了。
    try {
      const st = lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) continue;
    } catch {
      continue;
    }
    const uri = `memory://${resourceTag(entry)}/MEMORY.md`;
    if (!map.has(uri)) map.set(uri, { file, scope: entry.scope, external: !!entry.external });
  }
  return map;
}

function listResources() {
  return [...buildResources()].map(([uri, hit]) => ({
    uri,
    name: `${hit.external ? "只读记忆索引" : "记忆索引"} (${hit.scope})`,
    description: hit.file,
    mimeType: "text/markdown",
  }));
}

// readText 对 UTF-16/32 BOM、首字节 NUL、二进制统一返回空串；但「只有 BOM/空白」的文件
// 是合法的空索引（新建项目还没写条目），不能当成不可读。扫描整个文件（>1MB 不可能是空索引），
// 只看前几个字节会把「前 64 字节空白、后面有 NUL」的二进制误判成空索引。
function emptyIndexIsLegit(file, size) {
  if (size === 0) return true;
  const want = Math.min(size, 1 << 20);
  let buf;
  try {
    const fd = openSync(file, "r");
    try {
      buf = Buffer.alloc(want);
      let got = 0;
      while (got < want) {
        const n = readSync(fd, buf, got, want - got, got);
        if (n <= 0) break;
        got += n;
      }
      buf = buf.subarray(0, got);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  if (buf.length < size) return false; // 没读全：不能断言是空索引
  if (buf.includes(0x00)) return false; // 任意位置 NUL：UTF-16/32 或二进制
  if (buf[0] === 0xff && buf[1] === 0xfe) return false; // UTF-16LE BOM
  if (buf[0] === 0xfe && buf[1] === 0xff) return false; // UTF-16BE BOM
  return buf.toString("utf8").replace(/^\uFEFF/, "").trim() === "";
}

function readResource(uri) {
  const hit = buildResources().get(uri);
  if (!hit) return { error: `资源不存在或记忆功能已关闭：${uri}` };
  let st;
  try {
    st = lstatSync(hit.file);
  } catch {
    return { error: `资源已不存在：${uri}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { error: `资源不是普通文件：${uri}` };
  // 与 memory_read 共用 readText：GBK 回退、剥 BOM、UTF-16/NUL 拒绝、8MB 上限。
  const text = readText(hit.file);
  // readText 对 UTF-16 / 首字节 NUL / 读取失败统一返回空串；非空文件读出空串必须报错，
  // 不能假装成功——但纯 BOM/空白的空索引例外。
  if (text === "" && st.size > 0 && !emptyIndexIsLegit(hit.file, st.size)) {
    return { error: `资源无法按文本读取（可能不是 UTF-8/GBK）：${uri}` };
  }
  // 字符与字节双封顶：客户端的预算按字节算，纯中文 25k 字符可达 75k bytes。
  const original = text.length;
  const bytes = Buffer.byteLength(text);
  if (original > MCP_RESOURCE_MAX_CHARS || bytes > MCP_RESOURCE_MAX_BYTES) {
    let cap = MCP_RESOURCE_MAX_CHARS;
    if (bytes > MCP_RESOURCE_MAX_BYTES) {
      cap = Math.min(cap, Math.max(1, Math.floor((original * MCP_RESOURCE_MAX_BYTES) / bytes)));
    }
    const capped =
      safeSliceChars(text, cap) + `\n\n…（已截断：原 ${original} 字符，仅返回前 ${cap} 字符）`;
    return { uri, mimeType: "text/markdown", text: capped };
  }
  return { uri, mimeType: "text/markdown", text };
}

function send(message) {
  if (!message) return;
  process.stdout.write(JSON.stringify(message) + "\n");
}

function rpcOk(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id, code, message, data) {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

async function handle(message) {
  // JSON-RPC 通知没有 id 字段；id:null 是合法请求（不能当通知，否则客户端永远等不到响应）。
  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  const id = hasId ? message.id : null;
  const isNotification = !hasId;
  // 结构无效的 Request（坏 jsonrpc/缺 method）即使没有 id 也要回 -32600；
  // 只有结构有效的通知（notifications/*、无 id 的 ping 等）才保持静默。
  const structurallyInvalid =
    message.jsonrpc !== "2.0" || typeof message.method !== "string" || !message.method;
  let response;
  try {
    if (message.jsonrpc !== "2.0") {
      response = rpcError(id, -32600, '无效请求：jsonrpc 必须为 "2.0"');
    } else if (typeof message.method !== "string" || !message.method) {
      response = rpcError(id, -32600, "无效请求：method 必须是非空字符串");
    } else {
      switch (message.method) {
        case "initialize": {
          const requested =
            message.params && typeof message.params.protocolVersion === "string" ? message.params.protocolVersion : "";
          response = rpcOk(id, {
            // 只回显真正支持的版本；客户端给未知版本时回最新支持版本，不能宣称"什么版本都支持"。
            protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
            capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
            serverInfo: { name: "dsh-zcode-memory", version: VERSION },
            instructions:
              "ZCode/WorkBuddy 文件式长期记忆。先看 memory://…/MEMORY.md 索引，再按标题用 memory_read 打开正文；" +
              "不确定名字时用 memory_recall；要长期记住事实用 memory_save/update，删除用 memory_delete（归档不硬删）。" +
              `当前 cwd: ${cwd}；记忆根: ${root}${readOnly ? "（只读）" : ""}。`,
          });
          break;
        }
        case "notifications/initialized":
        case "notifications/cancelled":
          // 通知不回任何东西；若客户端错误地当请求发（带 id），回空结果而不是让它挂起。
          response = rpcOk(id, {});
          break;
        case "ping":
          response = rpcOk(id, {});
          break;
        case "tools/list":
          response = rpcOk(id, {
            tools: [...tools.values()].map((t) => ({
              name: t.name,
              description: mcpToolDescription(t),
              inputSchema: mcpInputSchema(t),
            })),
          });
          break;
        case "tools/call": {
          const name = message.params?.name;
          if (typeof name !== "string" || !name) {
            response = rpcError(id, -32602, "tools/call 缺少 name");
            break;
          }
          const rawArgs = message.params?.arguments;
          if (rawArgs !== undefined && rawArgs !== null && !isPlainObject(rawArgs)) {
            response = rpcError(id, -32602, "tools/call 的 arguments 必须是对象");
            break;
          }
          const outcome = await callTool(name, rawArgs ?? {});
          response =
            outcome && outcome.__notFound
              ? rpcError(id, -32602, `未知工具：${name}`, { available: outcome.available })
              : rpcOk(id, outcome);
          break;
        }
        case "resources/list":
          response = rpcOk(id, { resources: listResources() });
          break;
        case "resources/read": {
          const uri = message.params?.uri;
          const resource = typeof uri === "string" && uri ? readResource(uri) : null;
          response =
            resource && !resource.error
              ? rpcOk(id, { contents: [resource] })
              : rpcError(id, -32002, resource?.error || `资源不存在或记忆功能已关闭：${uri ?? ""}`);
          break;
        }
        case "resources/templates/list":
          response = rpcOk(id, { resourceTemplates: [] });
          break;
        case "prompts/list":
          response = rpcOk(id, { prompts: [] });
          break;
        default:
          response = rpcError(id, -32601, `不支持的方法：${message.method}`);
      }
    }
  } catch (error) {
    response = rpcError(id, -32603, error?.message || String(error));
  }
  return isNotification && !structurallyInvalid ? null : response;
}

// stdio 传输：一行一条 JSON-RPC 消息（MCP 规范要求消息内不能有裸换行）。
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let queue = Promise.resolve();
rl.on("line", (line) => {
  const text = line.replace(/\r$/, "").trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    send(rpcError(null, -32700, "JSON 解析失败"));
    return;
  }
  if (!isPlainObject(message)) {
    // null / 数字 / 字符串 / 数组（MCP 不支持批处理）：回 -32600，不能当通知静默丢弃。
    send(rpcError(null, -32600, "无效请求：需要 JSON-RPC 对象"));
    return;
  }
  // 串行处理：写记忆是读-改-写，不能并发。单条消息失败只写 stderr，不污染队列/不杀进程。
  queue = queue
    .then(async () => {
      let response = null;
      try {
        response = await handle(message);
      } catch (error) {
        response = rpcError(null, -32603, error?.message || String(error));
      }
      send(response);
    })
    .catch((error) => {
      process.stderr.write(`[zcode-memory-mcp] 处理失败: ${error?.message || error}\n`);
    });
});
rl.on("close", () => {
  queue.then(() => process.exit(0)).catch(() => process.exit(0));
});

process.stderr.write(
  `[zcode-memory-mcp] v${VERSION} root=${root} cwd=${cwd}${readOnly ? " read-only" : ""} npmTotp=${npmTotpSecret ? "on" : "off"}\n`,
);
