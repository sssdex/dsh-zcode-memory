// MCP 加固回归（2026-12-07 审查修复）：
// - P0：null/数字/字符串/数组/缺 method 不能杀进程，必须回 JSON-RPC 错误且后续请求仍可用
// - 通知不回响应；带 id 的 notifications/initialized 不挂起
// - 未知工具 / arguments 非对象 → -32602
// - resources URI 唯一（cwd 与 fallbackCwd 都是 project）、GBK 索引、settings 关闭后不可读
// - --extra-root 生效、--read-only 封死写入、未知参数 exit 2、--flag=value 可用
// 用法: node tests/mcp-hardening.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../mcp.mjs", import.meta.url));
const fails = [];
const ok = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra === undefined ? "" : ` :: ${JSON.stringify(extra).slice(0, 500)}`));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hashFor(p) {
  const s = String(p);
  const norm =
    process.platform === "win32"
      ? s.replace(/\//g, "\\").toLowerCase().replace(/\\+$/, "")
      : s.replace(/\\/g, "/").replace(/\/+$/, "");
  return createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 16);
}
const projectDir = (root, cwd) => join(root, "projects", `zcode-${hashFor(cwd)}`, "memory");

function seed(root, cwd, name, body) {
  const dir = projectDir(root, cwd);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\ndescription: ${name} hook\ntype: project\n---\n\n${body}\n`, "utf8");
  const idx = join(dir, "MEMORY.md");
  const line = `- [${name}](${name}.md) — ${name} hook\n`;
  writeFileSync(idx, existsSync(idx) ? readFileSync(idx, "utf8") + line : line, "utf8");
}

function startServer(args, env = {}) {
  const merged = { ...process.env, ...env };
  // 测试必须 hermetic：开发者 shell 里的 ZCODE_* 不能把「8 个工具/可写」之类的断言带偏。
  for (const k of [
    "ZCODE_MEMORY_ROOT",
    "ZCODE_MEMORY_CWD",
    "ZCODE_MEMORY_FALLBACK_CWD",
    "ZCODE_MEMORY_EXTRA_ROOTS",
    "ZCODE_MEMORY_READ_ONLY",
    "ZCODE_NPM_TOTP_SECRET",
    "ZCODE_NPM_TOTP_FILE",
  ]) {
    if (!(k in env)) delete merged[k];
  }
  const child = spawn(process.execPath, [server, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: merged,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => (stderr += d));
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  const events = [];
  const waiters = [];
  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      events.push({ bad: line });
      return;
    }
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
      return;
    }
    // 有 waiter 时直接交付；否则入队。不能同时入队+交付，否则同一条消息会被消费两次。
    const w = waiters.shift();
    if (w) w(msg);
    else events.push(msg);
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
  const raw = (text) => child.stdin.write(text + "\n");
  const notify = (method, params) => raw(JSON.stringify({ jsonrpc: "2.0", method, params }));
  const waitEvent = (ms = 3000) => {
    if (events.length) return Promise.resolve(events.shift());
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), ms);
      waiters.push((m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  };
  const close = async () => {
    try {
      child.stdin.end();
    } catch {
      /* noop */
    }
    await sleep(80);
    try {
      child.kill();
    } catch {
      /* noop */
    }
  };
  return { child, request, raw, notify, waitEvent, close, stderr: () => stderr, events };
}

const asJson = (r) => JSON.parse(r?.result?.content?.[0]?.text || "null");
const roots = [];
const mk = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
};

try {
  // ---------- 主场景：协议健壮性 + 资源唯一性 + 设置开关 ----------
  const root = mk("zcm-h-root-");
  const cwd = mk("zcm-h-cwd-");
  const fb = mk("zcm-h-fb-");
  seed(root, cwd, "net-tools", "断网先查 vgate0");
  seed(root, fb, "fb-only", "FALLBACK-MARK");
  const s = startServer(["--root", root, "--cwd", cwd, "--fallback-cwd", fb]);
  await s.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });

  // P0：非对象消息
  s.raw("null");
  const nullMsg = await s.waitEvent();
  ok(nullMsg?.error?.code === -32600, "null 回 -32600", nullMsg);
  const afterNull = await s.request("ping", {});
  ok(afterNull?.result !== undefined && !afterNull.error, "坏消息后进程仍响应 ping", afterNull);

  s.raw('[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
  ok((await s.waitEvent())?.error?.code === -32600, "数组（批处理）回 -32600");
  s.raw("123");
  ok((await s.waitEvent())?.error?.code === -32600, "数字回 -32600");
  s.raw('{"jsonrpc":"2.0","id":77}');
  const noMethod = await s.waitEvent();
  ok(noMethod?.error?.code === -32600 && noMethod.id === 77, "缺 method 回 -32600 且回显 id", noMethod);

  // id:null 是合法请求（不是通知），必须回响应
  s.raw('{"jsonrpc":"2.0","id":null,"method":"ping"}');
  const nullId = await s.waitEvent();
  ok(nullId?.id === null && nullId?.result !== undefined, "id:null 是请求（有响应）", nullId);

  // 通知不回；带 id 的 initialized 不挂起
  const beforeEvents = s.events.length;
  s.notify("notifications/initialized", {});
  await sleep(150);
  ok(s.events.length === beforeEvents, "通知不回响应", s.events.slice(beforeEvents));
  const initAsRequest = await s.request("notifications/initialized", {});
  ok(initAsRequest?.result !== undefined, "带 id 的 initialized 有响应（不挂起）", initAsRequest);

  // 错误码
  const unknownTool = await s.request("tools/call", { name: "does_not_exist" });
  ok(
    unknownTool?.error?.code === -32602 && Array.isArray(unknownTool.error.data?.available),
    "未知工具回 -32602 并列出可用工具",
    unknownTool,
  );
  const badArgs = await s.request("tools/call", { name: "memory_list", arguments: [1, 2] });
  ok(badArgs?.error?.code === -32602, "arguments 非对象回 -32602", badArgs);

  // resources 唯一性：cwd 与 fallbackCwd 都是 project
  const resList = await s.request("resources/list", {});
  const uris = (resList.result?.resources || []).map((r) => r.uri);
  ok(new Set(uris).size === uris.length, "resources/list URI 唯一", uris);
  const cwdRes = (resList.result?.resources || []).find((r) => r.description === join(projectDir(root, cwd), "MEMORY.md"));
  const fbRes = (resList.result?.resources || []).find((r) => r.description === join(projectDir(root, fb), "MEMORY.md"));
  ok(!!cwdRes && !!fbRes && cwdRes.uri !== fbRes.uri, "cwd/fallback 两条资源的 URI 不同", { cwdRes, fbRes });
  if (cwdRes && fbRes) {
    const cText = (await s.request("resources/read", { uri: cwdRes.uri }))?.result?.contents?.[0]?.text || "";
    const fText = (await s.request("resources/read", { uri: fbRes.uri }))?.result?.contents?.[0]?.text || "";
    ok(cText.includes("net-tools") && !cText.includes("fb-only"), "cwd 资源读到自己的索引", cText);
    ok(fText.includes("fb-only"), "fallback 资源读到自己的索引（不再永远第一条）", fText);
  }

  // 设置关闭（运行期）：resources 直读 settings，立即生效
  writeFileSync(join(root, "_settings.json"), '{"enabled":false}\n', "utf8");
  const offRes = await s.request("resources/list", {});
  ok((offRes.result?.resources || []).length === 0, "设置关闭后 resources/list 为空", offRes.result);
  const offRead = await s.request("resources/read", { uri: cwdRes?.uri || "memory://project-x/MEMORY.md" });
  ok(offRead?.error?.code === -32002, "设置关闭后 resources/read 拒绝", offRead);
  await s.close();

  // 设置关闭（启动前落盘）：工具侧 readCfg 也必须拒绝（不依赖 1s stat 节流的时序）
  const rootOff = mk("zcm-h-off-root-");
  const cwdOff = mk("zcm-h-off-cwd-");
  seed(rootOff, cwdOff, "hidden-one", "HIDDEN");
  writeFileSync(join(rootOff, "_settings.json"), '{"enabled":false}\n', "utf8");
  const sOff = startServer(["--root", rootOff, "--cwd", cwdOff]);
  await sOff.request("initialize", { protocolVersion: "2024-11-05" });
  const offList = asJson(await sOff.request("tools/call", { name: "memory_list", arguments: {} }));
  ok(offList?.ok === false, "设置关闭后工具拒绝", offList);
  const offRes2 = await sOff.request("resources/list", {});
  ok((offRes2.result?.resources || []).length === 0, "设置关闭后 resources 为空（启动前）", offRes2.result);
  await sOff.close();

  // settings 里 enabled 类型非法（"false"/0）也必须 fail-closed，不能当成「没有偏好」
  for (const [tag, body] of [
    ["str", '{"enabled":"false"}'],
    ["zero", '{"enabled":0}'],
  ]) {
    const r = mk(`zcm-h-offtype-${tag}-`);
    const cw = mk(`zcm-h-offtype-cwd-${tag}-`);
    seed(r, cw, "hidden", "H");
    writeFileSync(join(r, "_settings.json"), body + "\n", "utf8");
    const so = startServer(["--root", r, "--cwd", cw]);
    await so.request("initialize", { protocolVersion: "2024-11-05" });
    const st = await so.request("tools/call", { name: "memory_list", arguments: {} });
    ok(asJson(st)?.ok === false, `settings ${body} 必须 fail-closed`, st);
    const rl = await so.request("resources/list", {});
    ok((rl.result?.resources || []).length === 0, `settings ${body} resources 为空`, rl.result);
    await so.close();
  }

  // ---------- GBK 索引经 resources/read 正确解码 ----------
  const root2 = mk("zcm-h-gbk-root-");
  const cwd2 = mk("zcm-h-gbk-cwd-");
  const mem2 = projectDir(root2, cwd2);
  mkdirSync(mem2, { recursive: true });
  // "中文" 的 GBK 字节：D6 D0 CE C4
  writeFileSync(join(mem2, "MEMORY.md"), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), "binary");
  const s2 = startServer(["--root", root2, "--cwd", cwd2]);
  await s2.request("initialize", { protocolVersion: "2024-11-05" });
  const gbkList = await s2.request("resources/list", {});
  const gbkUri = (gbkList.result?.resources || []).find((r) => r.description === join(mem2, "MEMORY.md"))?.uri;
  ok(!!gbkUri, "GBK 索引被列举", gbkList.result?.resources);
  if (gbkUri) {
    const gbkRead = await s2.request("resources/read", { uri: gbkUri });
    ok(gbkRead?.result?.contents?.[0]?.text === "中文", "GBK 索引经 resources/read 正确解码", gbkRead.result);
  }
  await s2.close();

  // ---------- --extra-root 可重复参数 ----------
  const root3 = mk("zcm-h-ext-root-");
  const cwd3 = mk("zcm-h-ext-cwd-");
  const ext3 = mk("zcm-h-ext-src-");
  seed(root3, cwd3, "main-one", "MAIN-MARK");
  seed(ext3, cwd3, "ext-one", "EXT-MARK");
  const s3 = startServer(["--root", root3, "--cwd", cwd3, "--extra-root", ext3]);
  await s3.request("initialize", { protocolVersion: "2024-11-05" });
  const extItems = asJson(await s3.request("tools/call", { name: "memory_list", arguments: {} }))?.items || [];
  ok(extItems.some((x) => x.name === "ext-one"), "--extra-root 生效（memory_list 可见）", extItems.map((x) => x.name));
  const extRes = (await s3.request("resources/list", {}))?.result?.resources || [];
  ok(extRes.some((r) => /^memory:\/\/external-/.test(r.uri)), "--extra-root 资源可见", extRes.map((r) => r.uri));
  await s3.close();

  // ---------- --read-only 封死写入 ----------
  const root4 = mk("zcm-h-ro-root-");
  const cwd4 = mk("zcm-h-ro-cwd-");
  seed(root4, cwd4, "seed-one", "SEED");
  const s4 = startServer(["--root", root4, "--cwd", cwd4, "--read-only"]);
  await s4.request("initialize", { protocolVersion: "2024-11-05" });
  const roSave = asJson(
    await s4.request("tools/call", {
      name: "memory_save",
      arguments: { title: "Should Not Write", description: "d", body: "b" },
    }),
  );
  ok(roSave?.ok === false, "--read-only 拒绝 memory_save", roSave);
  ok(!existsSync(join(projectDir(root4, cwd4), "should-not-write.md")), "--read-only 不落盘");
  const roReindex = asJson(await s4.request("tools/call", { name: "memory_reindex", arguments: { dryRun: false } }));
  ok(roReindex?.ok === true && roReindex?.written === false, "--read-only reindex 降级为 dry-run", roReindex);
  await s4.close();

  // ---------- 严格 argv ----------
  const bad = spawn(process.execPath, [server, "--nope"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const badCode = await new Promise((resolve) => bad.on("exit", (code) => resolve(code)));
  ok(badCode === 2, "未知参数 exit 2", badCode);

  const s5 = startServer([`--root=${root}`, "--cwd", cwd]);
  await s5.request("initialize", { protocolVersion: "2024-11-05" });
  ok(s5.stderr().includes(`root=${root}`), "--flag=value 形式生效", s5.stderr());
  await s5.close();
} catch (error) {
  fails.push(String(error?.stack || error));
} finally {
  for (const d of roots) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* noop */
    }
  }
}

if (fails.length) {
  console.error("FAIL mcp-hardening");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS mcp-hardening");
process.exit(0);
