// MCP 省 token 改动：JSON minify、memory_list 的 brief/limit、memory_status 的 detail、
// resources/read 的字符上限与不可读报错。全部只验证 mcp.mjs 的投影，不碰共享工具实现。
// 用法: node tests/mcp-token.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../mcp.mjs", import.meta.url));
const fails = [];
const ok = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra === undefined ? "" : ` :: ${JSON.stringify(extra).slice(0, 400)}`));
};

function hashFor(p) {
  const s = String(p);
  const norm =
    process.platform === "win32"
      ? s.replace(/\//g, "\\").toLowerCase().replace(/\\+$/, "")
      : s.replace(/\\/g, "/").replace(/\/+$/, "");
  return createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 16);
}
const projectDir = (root, cwd) => join(root, "projects", `zcode-${hashFor(cwd)}`, "memory");

function mk(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeMemory(dir, slug, title, body, extraFront = "") {
  writeFileSync(
    join(dir, `${slug}.md`),
    `---\nname: ${slug}\ndescription: ${title} 的一句话\ntype: project\n${extraFront}---\n\n${body}\n`,
    "utf8",
  );
}

function startServer(args) {
  // 隔离宿主的 ZCODE_* 环境：开发者 shell 里若有 EXTRA_ROOTS/TOTP 会让严格的条数/工具断言假红。
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("ZCODE_MEMORY_") || key.startsWith("ZCODE_NPM_TOTP")) delete env[key];
  }
  const child = spawn(process.execPath, [server, ...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env });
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
  const request = (method, params) => {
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
  };
  const call = async (name, args) => {
    const r = await request("tools/call", { name, arguments: args });
    return { r, value: JSON.parse(r?.result?.content?.[0]?.text || "null"), text: r?.result?.content?.[0]?.text };
  };
  const close = async () => {
    try {
      child.stdin.end();
    } catch {
      /* noop */
    }
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 500);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    try {
      child.kill();
    } catch {
      /* noop */
    }
  };
  return { request, call, close, getStderr: () => stderr };
}

const rootA = mk("zcm-tok-root-");
const cwdA = mk("zcm-tok-cwd-");
const dirA = projectDir(rootA, cwdA);
mkdirSync(dirA, { recursive: true });
// 8 个断链（memory_status 默认只回前 5 条）
writeMemory(dirA, "alpha", "Alpha", "正文 A。\n[[ghost-1]] [[ghost-2]] [[ghost-3]] [[ghost-4]] [[ghost-5]] [[ghost-6]] [[ghost-7]] [[ghost-8]]");
writeMemory(dirA, "beta", "Beta", "正文 B。");
writeMemory(dirA, "gamma", "Gamma", "正文 C。");
// updated 取自文件 mtime：给三条固定时间，验证 limit 前按 updated 降序
const day = (iso) => new Date(iso);
utimesSync(join(dirA, "alpha.md"), day("2026-12-01T00:00:00Z"), day("2026-12-01T00:00:00Z"));
utimesSync(join(dirA, "beta.md"), day("2026-12-03T00:00:00Z"), day("2026-12-03T00:00:00Z"));
utimesSync(join(dirA, "gamma.md"), day("2026-12-02T00:00:00Z"), day("2026-12-02T00:00:00Z"));
// 大索引：30,000 字符，验证 resources/read 的 25,000 字符上限
const bigIndex = "- [Alpha](alpha.md) — a\n".repeat(1200);
writeFileSync(join(dirA, "MEMORY.md"), bigIndex, "utf8");

const s1 = startServer(["--root", rootA, "--cwd", cwdA]);
try {
  await s1.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });

  // ---------- tools/list：仅 MCP 暴露的参数，且不破坏既有 schema ----------
  const list = (await s1.request("tools/list", {})).result?.tools || [];
  ok(list.length === 8, "tools/list 仍是 8 个 memory_* 工具", list.map((t) => t.name));
  const byName = new Map(list.map((t) => [t.name, t]));
  const listSchema = byName.get("memory_list")?.inputSchema;
  ok(listSchema?.properties?.limit?.type === "number", "memory_list 暴露 limit", listSchema);
  ok(listSchema?.properties?.brief?.type === "boolean", "memory_list 暴露 brief", listSchema);
  ok(listSchema?.properties?.scope?.type === "string", "memory_list 保留 scope", listSchema);
  const statusSchema = byName.get("memory_status")?.inputSchema;
  ok(statusSchema?.properties?.detail?.type === "boolean", "memory_status 暴露 detail", statusSchema);
  const saveSchema = byName.get("memory_save")?.inputSchema;
  ok(
    JSON.stringify(saveSchema?.required) === JSON.stringify(["title", "description", "body"]),
    "memory_save required 不变",
    saveSchema,
  );
  ok(byName.get("memory_read")?.inputSchema?.properties?.maxChars, "memory_read maxChars 仍在", byName.get("memory_read")?.inputSchema);

  // ---------- memory_list 默认 brief ----------
  const listDefault = await s1.call("memory_list", {});
  const v = listDefault.value;
  ok(v?.ok === true && v?.items?.length === 3, "memory_list 默认返回 3 条", v);
  ok(v?.total === 3 && v?.hasMore === false, "memory_list 带 total/hasMore", v);
  const keys = Object.keys(v?.items?.[0] || {}).sort();
  ok(
    JSON.stringify(keys) ===
      JSON.stringify(["name", "readOnly", "rel", "scope", "title", "type", "updated"]),
    "brief 字段集正确（无 file）",
    keys,
  );
  ok(v?.items?.every((x) => typeof x.file === "undefined"), "brief 不含 file", v?.items?.[0]);
  ok(v?.items?.[0]?.rel === "beta.md", "brief 的 rel 是相对路径", v?.items?.[0]);
  // updated 降序：beta(12-03) → gamma(12-02) → alpha(12-01)
  ok(
    JSON.stringify((v?.items || []).map((x) => x.name)) === JSON.stringify(["beta", "gamma", "alpha"]),
    "brief 按 updated 降序",
    (v?.items || []).map((x) => x.name),
  );

  // ---------- limit / 非法 limit ----------
  const limited = (await s1.call("memory_list", { limit: 1 })).value;
  ok(limited?.items?.length === 1 && limited?.hasMore === true && limited?.total === 3, "limit:1 截断并标记 hasMore", limited);
  ok(limited?.items?.[0]?.name === "beta", "limit 截取的是排序后的第一条", limited?.items?.[0]);
  ok(String(limited?.message || "").includes("显示前 1 条"), "limit 截断时 message 说明", limited?.message);
  const badLimit = (await s1.call("memory_list", { limit: -5 })).value;
  ok(badLimit?.items?.length === 3, "非法 limit 回退默认 50", badLimit);
  const fracLimit = (await s1.call("memory_list", { limit: 0.5 })).value;
  ok(fracLimit?.items?.length === 1, "小数 limit 至少回 1 条", fracLimit?.items?.length);
  const hugeLimit = (await s1.call("memory_list", { limit: 1e9 })).value;
  ok(hugeLimit?.items?.length === 3, "超大 limit 不报错且不超过库大小", hugeLimit?.items?.length);
  const strLimit = (await s1.call("memory_list", { limit: "2" })).value;
  ok(strLimit?.items?.length === 2, "字符串 limit 可解析", strLimit);
  ok(
    (v?.items || []).every((x) => x.readOnly === false),
    "项目条目 readOnly=false",
    (v?.items || []).map((x) => x.readOnly),
  );

  // ---------- brief:false 回完整字段 ----------
  const full = (await s1.call("memory_list", { brief: false })).value;
  ok(full?.items?.every((x) => typeof x.file === "string" && x.file.endsWith(".md")), "brief:false 仍带 file", full?.items?.[0]);
  ok(full?.items?.every((x) => typeof x.rel === "undefined"), "brief:false 不额外加 rel", full?.items?.[0]);
  const fullLimit = (await s1.call("memory_list", { brief: false, limit: 1 })).value;
  ok(fullLimit?.items?.[0]?.name === "beta", "brief:false 与 brief 用同一排序", fullLimit?.items?.[0]?.name);

  // ---------- 字符串布尔：LLM 常把 "false"/"true" 当字符串发 ----------
  const strBrief = (await s1.call("memory_list", { brief: "false" })).value;
  ok(typeof strBrief?.items?.[0]?.file === "string", "brief:'false' 识别为 false", strBrief?.items?.[0]);
  const strBriefOn = (await s1.call("memory_list", { brief: "true" })).value;
  ok(typeof strBriefOn?.items?.[0]?.file === "undefined", "brief:'true' 识别为 true", strBriefOn?.items?.[0]);
  const strDetail = (await s1.call("memory_status", { detail: "true" })).value;
  ok(strDetail?.brokenLinks?.length === 8, "detail:'true' 识别为 true", strDetail?.brokenLinks);
  const strDetailOff = (await s1.call("memory_status", { detail: "false" })).value;
  ok(strDetailOff?.brokenLinks?.length === 5, "detail:'false' 识别为 false", strDetailOff?.brokenLinks);

  // ---------- memory_status 默认精简 ----------
  const status = await s1.call("memory_status", {});
  const sv = status.value;
  ok(sv?.ok === true, "memory_status ok", sv);
  ok(Array.isArray(sv?.dirs), "memory_status 默认保留 dirs", sv?.dirs);
  ok(sv?.brokenLinkCount === 8, "memory_status 给断链总数", sv?.brokenLinkCount);
  ok(Array.isArray(sv?.brokenLinks) && sv.brokenLinks.length === 5, "默认只回前 5 条断链", sv?.brokenLinks);
  ok(sv?.brokenLinksMore === 3, "超出部分给 brokenLinksMore", sv?.brokenLinksMore);
  ok(
    JSON.stringify(Object.keys(sv?.extract || {}).sort()) ===
      JSON.stringify(["backlogCount", "consecutiveFailures", "lastError", "lastOutcome"]),
    "默认 extract 只留摘要字段",
    sv?.extract,
  );
  ok(typeof sv?.extract?.lastPoison === "undefined", "默认不含 lastPoison", sv?.extract);
  ok(typeof sv?.extract?.lastWrites === "undefined", "默认不含 lastWrites", sv?.extract);

  // ---------- detail:true 回全量 ----------
  const detail = (await s1.call("memory_status", { detail: true })).value;
  ok(detail?.brokenLinks?.length === 8, "detail:true 回全部断链", detail?.brokenLinks);
  ok(typeof detail?.extract?.lastPoison === "object", "detail:true 含 lastPoison", detail?.extract);
  ok(Array.isArray(detail?.extract?.lastWrites), "detail:true 含 lastWrites", detail?.extract);

  // ---------- JSON minify ----------
  ok(!String(status.text || "").includes("\n"), "默认工具结果 JSON 无缩进换行", status.text?.slice(0, 120));
  ok(status.text === JSON.stringify(sv), "默认输出等于 minified JSON.stringify", null);
  const listText = listDefault.text || "";
  ok(!listText.includes("\n  "), "memory_list 输出 minified", listText.slice(0, 120));

  // ---------- resources/read 字符上限 ----------
  const resources = (await s1.request("resources/list", {})).result?.resources || [];
  const target = resources.find((r) => r.description === join(dirA, "MEMORY.md"));
  ok(!!target, "resources/list 暴露大索引", resources);
  if (target) {
    const read = await s1.request("resources/read", { uri: target.uri });
    const text = String(read?.result?.contents?.[0]?.text || "");
    ok(text.length > 0 && text.length < 25120, "resources/read 按 25000 字符封顶", { length: text.length });
    ok(text.includes("已截断") && /原 \d{5} 字符/.test(text), "截断带原长度标记", text.slice(-120));
  }
} finally {
  await s1.close();
}

// ---------- --pretty 恢复到缩进输出 ----------
const s2 = startServer(["--root", rootA, "--cwd", cwdA, "--pretty"]);
try {
  await s2.request("initialize", { protocolVersion: "2024-11-05" });
  const pretty = await s2.call("memory_status", {});
  ok(String(pretty.text || "").includes("\n  "), "--pretty 输出带缩进", pretty.text?.slice(0, 120));
} finally {
  await s2.close();
}

// ---------- 非文本 MEMORY.md：resources/read 报错而不是空串 ----------
const rootB = mk("zcm-tok-utf16-root-");
const cwdB = mk("zcm-tok-utf16-cwd-");
const dirB = projectDir(rootB, cwdB);
mkdirSync(dirB, { recursive: true });
// UTF-16LE + BOM：readText 会拒绝（返回空串），readResource 必须转成 -32002。
const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("你好", "utf16le")]);
writeFileSync(join(dirB, "MEMORY.md"), utf16);
const s3 = startServer(["--root", rootB, "--cwd", cwdB]);
try {
  await s3.request("initialize", { protocolVersion: "2024-11-05" });
  const resources = (await s3.request("resources/list", {})).result?.resources || [];
  const target = resources.find((r) => r.description === join(dirB, "MEMORY.md"));
  ok(!!target, "UTF-16 索引仍被列出（lstat 正常）", resources);
  if (target) {
    const read = await s3.request("resources/read", { uri: target.uri });
    ok(read?.error?.code === -32002, "不可读资源返回 -32002", read);
    ok(String(read?.error?.message || "").includes("无法按文本读取"), "错误信息说明不可读原因", read?.error);
  }
} finally {
  await s3.close();
}

// ---------- readOnly 值：fallback 来源必须是 true ----------
const rootF = mk("zcm-tok-fb-root-");
const cwdF = mk("zcm-tok-fb-cwd-");
const fbCwd = mk("zcm-tok-fb-alt-");
const dirF = projectDir(rootF, cwdF);
const dirFB = projectDir(rootF, fbCwd);
mkdirSync(dirF, { recursive: true });
mkdirSync(dirFB, { recursive: true });
writeMemory(dirF, "main-one", "Main", "主项目");
writeMemory(dirFB, "fb-one", "Fallback", "回退项目");
const s4 = startServer(["--root", rootF, "--cwd", cwdF, "--fallback-cwd", fbCwd]);
try {
  await s4.request("initialize", { protocolVersion: "2024-11-05" });
  const items = (await s4.call("memory_list", {})).value?.items || [];
  ok(items.some((x) => x.name === "main-one" && x.readOnly === false), "项目条目 readOnly=false", items);
  ok(items.some((x) => x.name === "fb-one" && x.readOnly === true), "fallback 条目 readOnly=true", items);
} finally {
  await s4.close();
}

// ---------- 空索引：0 字节 / 只有 BOM 都算合法空文本 ----------
const rootE = mk("zcm-tok-empty-root-");
const cwdE = mk("zcm-tok-empty-cwd-");
const dirE = projectDir(rootE, cwdE);
mkdirSync(dirE, { recursive: true });
writeFileSync(join(dirE, "MEMORY.md"), "");
const s5 = startServer(["--root", rootE, "--cwd", cwdE]);
try {
  await s5.request("initialize", { protocolVersion: "2024-11-05" });
  const res = ((await s5.request("resources/list", {})).result?.resources || []).find(
    (r) => r.description === join(dirE, "MEMORY.md"),
  );
  ok(!!res, "0 字节索引被列出", null);
  if (res) {
    const read = await s5.request("resources/read", { uri: res.uri });
    ok(read?.result?.contents?.[0]?.text === "" && !read?.error, "0 字节索引返回空文本且不报错", read);
  }
} finally {
  await s5.close();
}

const rootG = mk("zcm-tok-bom-root-");
const cwdG = mk("zcm-tok-bom-cwd-");
const dirG = projectDir(rootG, cwdG);
mkdirSync(dirG, { recursive: true });
writeFileSync(join(dirG, "MEMORY.md"), Buffer.from([0xef, 0xbb, 0xbf]));
const s6 = startServer(["--root", rootG, "--cwd", cwdG]);
try {
  await s6.request("initialize", { protocolVersion: "2024-11-05" });
  const res = ((await s6.request("resources/list", {})).result?.resources || []).find(
    (r) => r.description === join(dirG, "MEMORY.md"),
  );
  ok(!!res, "BOM-only 索引被列出", null);
  if (res) {
    const read = await s6.request("resources/read", { uri: res.uri });
    ok(read?.result?.contents?.[0]?.text === "" && !read?.error, "BOM-only 索引返回空文本且不报错", read);
  }
} finally {
  await s6.close();
}

// ---------- 索引缺失时 brief 的 title 回退到 name ----------
const rootH = mk("zcm-tok-orphan-root-");
const cwdH = mk("zcm-tok-orphan-cwd-");
const dirH = projectDir(rootH, cwdH);
mkdirSync(dirH, { recursive: true });
writeMemory(dirH, "orphan-one", "Orphan", "不在 MEMORY.md 索引里的记忆");
const s7 = startServer(["--root", rootH, "--cwd", cwdH]);
try {
  await s7.request("initialize", { protocolVersion: "2024-11-05" });
  const items = (await s7.call("memory_list", {})).value?.items || [];
  ok(
    items.some((x) => x.name === "orphan-one" && x.title === "orphan-one"),
    "索引缺失时 title 回退为 name",
    items,
  );
} finally {
  await s7.close();
}

// ---------- 列表分页的字节预算：200 条中文长标题不能超过 ZCode 的 5 万字节 ----------
const rootI = mk("zcm-tok-big-root-");
const cwdI = mk("zcm-tok-big-cwd-");
const dirI = projectDir(rootI, cwdI);
mkdirSync(dirI, { recursive: true });
const indexLines = [];
for (let i = 0; i < 120; i += 1) {
  const slug = `item-${String(i).padStart(3, "0")}`;
  const title = `长标题${String(i).padStart(3, "0")}-${"很".repeat(140)}`;
  writeMemory(dirI, slug, title, "正文");
  indexLines.push(`- [${title}](${slug}.md) — hook`);
}
writeFileSync(join(dirI, "MEMORY.md"), indexLines.join("\n") + "\n");
const s8 = startServer(["--root", rootI, "--cwd", cwdI]);
try {
  await s8.request("initialize", { protocolVersion: "2024-11-05" });
  const big = (await s8.call("memory_list", { limit: 200 })).value;
  ok(big?.total === 120, "大库 total 正确", big?.total);
  ok(big?.items?.length < 120 && big?.hasMore === true, "字节预算先于 200 条触顶", {
    shown: big?.items?.length,
    total: big?.total,
  });
  ok(Buffer.byteLength(JSON.stringify(big?.items || [])) <= 45000, "列表页不超过 45,000 字节", {
    bytes: Buffer.byteLength(JSON.stringify(big?.items || [])),
  });
} finally {
  await s8.close();
}

for (const dir of [rootA, cwdA, rootB, cwdB, rootF, cwdF, fbCwd, rootE, cwdE, rootG, cwdG, rootH, cwdH, rootI, cwdI]) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

if (fails.length) {
  console.error("FAIL mcp-token");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS mcp-token");
process.exit(0);
