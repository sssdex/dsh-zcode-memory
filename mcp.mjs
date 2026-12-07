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
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readFileSync, existsSync } from "node:fs";

import * as plugin from "./index.js";
import { expandHome, normCfg, readScopes } from "./lib/base.mjs";

const PKG = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const VERSION = PKG.version;

function argValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  process.stderr.write(
    [
      "dsh-zcode-memory MCP server",
      "",
      "用法: node mcp.mjs [--root DIR] [--cwd DIR] [--fallback-cwd DIR] [--extra-root DIR]... [--global] [--read-only]",
      "",
      "环境变量: ZCODE_MEMORY_ROOT / ZCODE_MEMORY_CWD / ZCODE_MEMORY_FALLBACK_CWD / ZCODE_MEMORY_EXTRA_ROOTS(JSON) / ZCODE_MEMORY_READ_ONLY=1",
      "工具: memory_read / memory_recall / memory_save / memory_update / memory_delete / memory_list / memory_status / memory_reindex",
      "",
    ].join("\n"),
  );
  process.exit(0);
}
if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write(VERSION + "\n");
  process.exit(0);
}

function parseExtraRoots() {
  const raw = process.env.ZCODE_MEMORY_EXTRA_ROOTS;
  if (!raw) return [];
  const text = raw.trim();
  if (text.startsWith("[")) {
    try {
      const arr = JSON.parse(text);
      return Array.isArray(arr) ? arr : [];
    } catch (error) {
      process.stderr.write(`[zcode-memory-mcp] 忽略非法 ZCODE_MEMORY_EXTRA_ROOTS: ${error.message}\n`);
      return [];
    }
  }
  return text.split(/[;\n]+/).map((s) => s.trim()).filter(Boolean);
}

const root = expandHome(argValue(argv, "--root") || process.env.ZCODE_MEMORY_ROOT || "~/.zcode/cli/memories");
const cwd = resolve(argValue(argv, "--cwd") || process.env.ZCODE_MEMORY_CWD || process.cwd());
const fallbackCwd = argValue(argv, "--fallback-cwd") || process.env.ZCODE_MEMORY_FALLBACK_CWD || "";
const readOnly = argv.includes("--read-only") || process.env.ZCODE_MEMORY_READ_ONLY === "1";
const injectGlobal = argv.includes("--global");
const extraReadRoots = parseExtraRoots();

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
  if (!tool) {
    return {
      content: [{ type: "text", text: `未知工具：${name}。可用：${[...tools.keys()].sort().join(", ")}` }],
      isError: true,
    };
  }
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

function listResources() {
  const out = [];
  const scopes = readScopes(scopedCfg, cwd);
  for (const entry of scopes) {
    const file = join(entry.dir, "MEMORY.md");
    if (!existsSync(file)) continue;
    const tag = entry.external ? `external-${entry.root ? entry.root.replace(/[^a-z0-9]+/gi, "-").slice(-24) : "x"}` : entry.scope;
    out.push({
      uri: `memory://${tag}/MEMORY.md`,
      name: `${entry.external ? "只读记忆索引" : "记忆索引"} (${tag})`,
      description: file,
      mimeType: "text/markdown",
    });
  }
  return out;
}

function readResource(uri) {
  const scopes = readScopes(scopedCfg, cwd);
  for (const entry of scopes) {
    const tag = entry.external ? `external-${entry.root ? entry.root.replace(/[^a-z0-9]+/gi, "-").slice(-24) : "x"}` : entry.scope;
    if (uri === `memory://${tag}/MEMORY.md`) {
      const file = join(entry.dir, "MEMORY.md");
      if (!existsSync(file)) return null;
      return { uri, mimeType: "text/markdown", text: readFileSync(file, "utf8") };
    }
  }
  return null;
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

async function handle(message) {
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;
  try {
    switch (method) {
      case "initialize": {
        const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
        return rpcOk(id, {
          protocolVersion: requested,
          capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
          serverInfo: { name: "dsh-zcode-memory", version: VERSION },
          instructions:
            "ZCode/WorkBuddy 文件式长期记忆。先看 memory://…/MEMORY.md 索引，再按标题用 memory_read 打开正文；" +
            "不确定名字时用 memory_recall；要长期记住事实用 memory_save/update，删除用 memory_delete（归档不硬删）。" +
            `当前 cwd: ${cwd}；记忆根: ${root}${readOnly ? "（只读）" : ""}。`,
        });
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return rpcOk(id, {});
      case "tools/list":
        return rpcOk(id, {
          tools: [...tools.values()].map((t) => ({
            name: t.name,
            description: t.description || "",
            inputSchema: t.parameters || { type: "object", properties: {}, additionalProperties: false },
          })),
        });
      case "tools/call": {
        const name = params?.name;
        if (!name) return rpcError(id, -32602, "tools/call 缺少 name");
        return rpcOk(id, await callTool(String(name), params?.arguments));
      }
      case "resources/list":
        return rpcOk(id, { resources: listResources() });
      case "resources/read": {
        const uri = params?.uri;
        const resource = typeof uri === "string" ? readResource(uri) : null;
        if (!resource) return rpcError(id, -32002, `资源不存在：${uri ?? ""}`);
        return rpcOk(id, { contents: [resource] });
      }
      case "resources/templates/list":
        return rpcOk(id, { resourceTemplates: [] });
      case "prompts/list":
        return rpcOk(id, { prompts: [] });
      default:
        if (isNotification) return null;
        return rpcError(id, -32601, `不支持的方法：${method}`);
    }
  } catch (error) {
    if (isNotification) return null;
    return rpcError(id, -32603, error?.message || String(error));
  }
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
  // 串行处理：写记忆是读-改-写，不能并发。
  queue = queue.then(async () => {
    const response = await handle(message);
    send(response);
  });
});
rl.on("close", () => {
  queue.then(() => process.exit(0)).catch(() => process.exit(0));
});

process.stderr.write(`[zcode-memory-mcp] v${VERSION} root=${root} cwd=${cwd}${readOnly ? " read-only" : ""}\n`);
