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
//   --version / --help
//
// stdout 只写协议消息；日志一律走 stderr。

import { createInterface } from "node:readline";
import { randomUUID, createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { readFileSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";

import * as plugin from "./index.js";
import { expandHome, normCfg, readScopes, readText } from "./lib/base.mjs";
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
  const opts = { extraRoots: [], global: false, readOnly: false, help: false, version: false, setNpmTotp: false };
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
      "用法: node mcp.mjs [--root DIR] [--cwd DIR] [--fallback-cwd DIR] [--extra-root DIR]... [--global] [--read-only]",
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

function toolResult(value) {
  let text;
  if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value, null, 2);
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
    return toolResult(value);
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

function readResource(uri) {
  const hit = buildResources().get(uri);
  if (!hit) return null;
  try {
    const st = lstatSync(hit.file);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }
  // 与 memory_read 共用 readText：GBK 回退、剥 BOM、UTF-16/NUL 拒绝、8MB 上限。
  return { uri, mimeType: "text/markdown", text: readText(hit.file) };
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
              description: t.description || "",
              inputSchema: t.parameters || { type: "object", properties: {}, additionalProperties: false },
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
          const resource = typeof uri === "string" ? readResource(uri) : null;
          response = resource
            ? rpcOk(id, { contents: [resource] })
            : rpcError(id, -32002, `资源不存在或记忆功能已关闭：${uri ?? ""}`);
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
