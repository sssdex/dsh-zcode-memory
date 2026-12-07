// MCP stdio server：初始化、工具清单、save/read/recall/status、资源读取、未知方法。
// 用法: node tests/mcp-server.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../mcp.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "zcm-mcp-root-"));
const cwd = mkdtempSync(join(tmpdir(), "zcm-mcp-cwd-"));

function hashFor(p) {
  const s = String(p);
  const norm =
    process.platform === "win32"
      ? s.replace(/\//g, "\\").toLowerCase().replace(/\\+$/, "")
      : s.replace(/\\/g, "/").replace(/\/+$/, "");
  return createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 16);
}

const memDir = join(root, "projects", `zcode-${hashFor(cwd)}`, "memory");
mkdirSync(memDir, { recursive: true });
writeFileSync(
  join(memDir, "net-tools.md"),
  "---\nname: net-tools\ndescription: 排查断网和代理的工具\ntype: project\n---\n\n断网时先查 vgate0，再用 sing-box 的 2080 端口验证。\n",
  "utf8",
);
writeFileSync(join(memDir, "MEMORY.md"), "- [网络工具](net-tools.md) — 排查断网\n", "utf8");

const fails = [];
const ok = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra === undefined ? "" : ` :: ${JSON.stringify(extra).slice(0, 400)}`));
};

const child = spawn(process.execPath, [server, "--root", root, "--cwd", cwd], {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});
let stderr = "";
child.stderr.setEncoding("utf8");
child.stderr.on("data", (d) => (stderr += d));

const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
const pending = new Map();
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    fails.push("server stdout 不是合法 JSON: " + line.slice(0, 200));
    return;
  }
  if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
    const { resolve } = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg);
  }
});

let seq = 0;
function request(method, params) {
  const id = ++seq;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }
    }, 8000).unref?.();
  });
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}
const asJson = (r) => JSON.parse(r?.result?.content?.[0]?.text || "null");

try {
  // 1. initialize / initialized
  const init = await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  ok(init.result?.serverInfo?.name === "dsh-zcode-memory", "initialize serverInfo", init);
  ok(init.result?.protocolVersion === "2024-11-05", "protocolVersion echo", init.result?.protocolVersion);
  ok(init.result?.capabilities?.tools, "tools capability", init.result?.capabilities);
  notify("notifications/initialized");

  // 2. ping
  const ping = await request("ping", {});
  ok(ping.result !== undefined && !ping.error, "ping", ping);

  // 3. tools/list
  const list = await request("tools/list", {});
  const names = (list.result?.tools || []).map((t) => t.name).sort();
  const expected = ["memory_delete", "memory_list", "memory_read", "memory_recall", "memory_reindex", "memory_save", "memory_status", "memory_update"];
  ok(JSON.stringify(names) === JSON.stringify(expected), "tools/list 8 个 memory_* 工具", names);
  const saveSchema = (list.result?.tools || []).find((t) => t.name === "memory_save")?.inputSchema;
  ok(saveSchema?.properties?.title && Array.isArray(saveSchema.required), "memory_save inputSchema", saveSchema);

  // 4. memory_list / memory_read
  const listed = asJson(await request("tools/call", { name: "memory_list", arguments: {} }));
  ok(listed?.ok !== false && listed?.items?.some((it) => it.name === "net-tools"), "memory_list 看到种子记忆", listed);

  const read = asJson(await request("tools/call", { name: "memory_read", arguments: { name: "网络工具" } }));
  ok(read?.hit === true, "memory_read 按标题打开", read);
  ok(String(read?.matches?.[0]?.body || "").includes("vgate0"), "memory_read 返回正文", read);

  // 5. memory_recall
  const recall = asJson(await request("tools/call", { name: "memory_recall", arguments: { query: "断网怎么排查" } }));
  ok(recall?.hit === true && recall?.matches?.[0]?.name === "net-tools", "memory_recall 命中", recall);

  // 6. memory_save 落盘 + 索引
  const saved = asJson(
    await request("tools/call", {
      name: "memory_save",
      arguments: { title: "MCP 写入测试", description: "通过 MCP 保存的一条记忆", body: "MCP-SAVE-OK", type: "project" },
    }),
  );
  ok(saved?.ok === true, "memory_save 成功", saved);
  ok(readFileSync(join(memDir, "MEMORY.md"), "utf8").includes("MCP 写入测试"), "memory_save 同步索引", null);
  const savedRead = asJson(await request("tools/call", { name: "memory_read", arguments: { name: "MCP 写入测试" } }));
  ok(savedRead?.hit === true && String(savedRead?.matches?.[0]?.body || "").includes("MCP-SAVE-OK"), "保存后可读", savedRead);

  // 7. memory_status
  const status = asJson(await request("tools/call", { name: "memory_status", arguments: {} }));
  ok(status?.ok === true && Array.isArray(status?.dirs), "memory_status 结构化 dirs", status);

  // 8. resources：MEMORY.md 作为资源
  const resources = await request("resources/list", {});
  // URI 现在带目录哈希（同一 scope 可能有 cwd/fallback 两个目录），按 description 定位。
  const res = (resources.result?.resources || []).find((r) => r.description === join(memDir, "MEMORY.md"));
  ok(!!res, "resources/list 暴露项目 MEMORY.md", resources.result?.resources);
  if (res) {
    const readRes = await request("resources/read", { uri: res.uri });
    ok(String(readRes.result?.contents?.[0]?.text || "").includes("MCP 写入测试"), "resources/read 返回索引正文", readRes);
  }

  // 9. 未知方法 → -32601
  const unknown = await request("no/such/method", {});
  ok(unknown.error?.code === -32601, "未知方法返回 -32601", unknown);

  // 10. 参数缺失 → -32602
  const badCall = await request("tools/call", {});
  ok(badCall.error?.code === -32602, "tools/call 缺 name 返回 -32602", badCall);
} catch (error) {
  fails.push(String(error?.stack || error));
} finally {
  try {
    child.stdin.end();
  } catch {
    /* noop */
  }
  setTimeout(() => {
    try {
      child.kill();
    } catch {
      /* noop */
    }
  }, 100).unref?.();
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

if (fails.length) {
  console.error("FAIL mcp-server");
  for (const f of fails) console.error(" -", f);
  if (stderr.trim()) console.error("server stderr:", stderr.trim().slice(0, 800));
  process.exit(1);
}
console.log("PASS mcp-server");
process.exit(0);
