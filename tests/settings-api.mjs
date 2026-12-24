// 设置页接口回归：/dsh-zcode-memory-api 的快照、开关落盘与「profile 硬关闭」优先级。
// 用法: node tests/settings-api.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const ok = (cond, msg, extra) => { if (!cond) fails.push(msg + (extra === undefined ? "" : ` (got ${JSON.stringify(extra).slice(0, 300)})`)); };
const eq = (a, b, msg) => ok(a === b, `${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

const root = mkdtempSync(join(tmpdir(), "zcm-settings-"));

/** 造一份项目 + 全局记忆，来源与 walkMd/listWorkspaces 的约定一致。 */
function seed(p, mtimeNote) {
  const wsDir = join(p, "projects", "zcode-0123456789abcdef", "memory");
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, "MEMORY.md"), "- [你好](hello.md) — 项目示例\n", "utf8");
  writeFileSync(join(wsDir, "hello.md"), [
    "---",
    "name: hello",
    "description: 项目示例摘要",
    "metadata:",
    "  type: project",
    "---",
    "项目正文。",
  ].join("\n"), "utf8");
  // 超长正文：设置页返回的 body 必须截到 SETTINGS_BODY_CAP（1600），而 chars 保留全长。
  writeFileSync(join(wsDir, "long.md"), [
    "---",
    "name: long",
    "description: 超长正文",
    "---",
    "长".repeat(5000) + (mtimeNote || ""),
  ].join("\n"), "utf8");

  const globalDir = join(p, "global", "memory");
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(join(globalDir, "MEMORY.md"), "- [全局条目](g-note.md) — 全局示例\n", "utf8");
  writeFileSync(join(globalDir, "g-note.md"), [
    "---",
    "name: g-note",
    "description: 全局示例摘要",
    "metadata:",
    "  type: user",
    "---",
    "全局正文。",
  ].join("\n"), "utf8");
}
seed(root);

/** 最小 ctx：记录 prompt/tools/commands，并替 webServer 捕获路由。 */
function makeCtx() {
  const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map(), route: null, warns: [] };
  const ctx = {
    systemPrompt: {
      section: (o) => reg.sections.push(o),
      context: (o) => reg.contexts.push(o),
    },
    tools: { register: (d) => reg.tools.push(d) },
    commands: { register: (c) => reg.commands.push(c) },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
    inject(names, cb) {
      ok(Array.isArray(names) && (names.includes("webServer") || names.includes("agentPresets")),
        "inject names must be webServer or agentPresets", names);
      const scoped = {
        effect: (fn) => fn(),
        logger: { warn: (m) => reg.warns.push(String(m)) },
      };
      if (names.includes("webServer")) scoped.webServer = { register: (r) => { reg.route = r; return () => {}; } };
      if (names.includes("agentPresets")) scoped.agentPresets = { list: async () => [{ id: "standard" }] };
      cb(scoped);
    },
    logger: { warn: (m) => reg.warns.push(String(m)) },
  };
  return { ctx, reg };
}

/** 调路由：GET 同步返回；POST 由 handler 内部异步回包，统一在 end() 时 resolve。 */
function call(reg, method, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host: "127.0.0.1:3210", ...(opts.headers || {}) };
    if (method === "POST") headers["content-type"] = headers["content-type"] || "application/json";
    const req = {
      method,
      url: opts.url || "/dsh-zcode-memory-api",
      headers,
      socket: opts.socket === undefined ? { remoteAddress: "127.0.0.1" } : opts.socket,
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      },
    };
    let status = 0;
    const res = {
      writeHead: (s) => { status = s; },
      end: (chunk) => {
        try {
          resolve({ status, body: JSON.parse(String(chunk || "null")) });
        } catch (e) {
          reject(e);
        }
      },
    };
    reg.route.handler(req, res);
  });
}

// ---- 第一轮：config enabled=true ----
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native" });
  ok(!!reg.route, "settings route was not registered");
  eq(reg.route.path, "/dsh-zcode-memory-api", "route path");

  const get = await call(reg, "GET");
  eq(get.status, 200, "GET status");
  eq(get.body.ok, true, "GET ok");
  eq(get.body.enabled, true, "GET enabled");
  eq(get.body.configEnabled, true, "GET configEnabled");
  eq(get.body.stateEnabled, null, "GET stateEnabled before any toggle");
  eq(get.body.counts.total, 3, "GET total count");
  eq(get.body.counts.project, 2, "GET project count");
  eq(get.body.counts.global, 1, "GET global count");

  const hello = get.body.items.find((it) => it.slug === "hello");
  ok(!!hello, "project memory missing");
  eq(hello.title, "你好", "index title takes precedence");
  eq(hello.scope, "project", "project scope");
  eq(hello.type, "project", "type passthrough");
  ok(hello.workspace === "zcode", "workspace label should drop the hash", hello.workspace);

  const long = get.body.items.find((it) => it.slug === "long");
  eq(long.chars, 5000, "chars keeps full length");
  eq(long.truncated, true, "long body must be flagged truncated");
  ok(long.body.length === 1600, "body must be capped at 1600", long.body.length);

  const globalItem = get.body.items.find((it) => it.slug === "g-note");
  eq(globalItem.scope, "global", "global scope");

  // 非本机请求拒绝
  const denied = await call(reg, "GET", undefined, { headers: { host: "evil.example.com:80" } });
  eq(denied.status, 403, "non-loopback host must be rejected");

  // 远程 TCP 对端：即使伪造 Host 也必须拒绝（防止非 loopback 部署泄露记忆正文）。
  const remote = await call(reg, "GET", undefined, { socket: { remoteAddress: "10.0.0.5" } });
  eq(remote.status, 403, "remote peer must be rejected");
  // 0.0.0.0 是监听地址，不是可访问目标。
  const wildcard = await call(reg, "GET", undefined, { headers: { host: "0.0.0.0:3210" } });
  eq(wildcard.status, 403, "0.0.0.0 host must be rejected");
  // 内部协议（无 TCP peer）允许空 Host。
  const internal = await call(reg, "GET", undefined, { headers: { host: "" }, socket: null });
  eq(internal.status, 200, "internal empty-host request should pass");
  // 没有 TCP peer 也不能无条件信任：公网 Host/Origin 仍必须拒绝（UDS/宿主适配层场景）。
  const internalBadHost = await call(reg, "GET", undefined, { headers: { host: "memory.example.com" }, socket: null });
  eq(internalBadHost.status, 403, "socketless public Host must be rejected");
  const internalBadOrigin = await call(reg, "POST", { enabled: false }, { headers: { host: "", origin: "https://evil.example" }, socket: null });
  eq(internalBadOrigin.status, 403, "socketless public Origin must be rejected");
  // 有 TCP peer 时空 Host：远端地址已确认是 loopback，空 Host 不构成额外风险（自制客户端）。
  const emptyHostLoopback = await call(reg, "GET", undefined, { headers: { host: "" } });
  eq(emptyHostLoopback.status, 200, "empty host from a loopback peer is allowed");
  // 但同一空 Host 来自远端必须被拒绝（先看 TCP 对端，再看 Host）。
  const emptyHostRemote = await call(reg, "GET", undefined, { headers: { host: "" }, socket: { remoteAddress: "10.0.0.5" } });
  eq(emptyHostRemote.status, 403, "empty host with a remote peer must be rejected");

  // CSRF：跨站 Origin / Sec-Fetch-Site / text/plain 的 POST 必须拒绝。
  const evilOrigin = await call(reg, "POST", { enabled: false }, { headers: { origin: "https://evil.example" } });
  eq(evilOrigin.status, 403, "cross-origin POST must be rejected");
  const nullOrigin = await call(reg, "POST", { enabled: false }, { headers: { origin: "null" } });
  eq(nullOrigin.status, 403, "null origin POST must be rejected");
  const crossSite = await call(reg, "POST", { enabled: false }, { headers: { "sec-fetch-site": "cross-site" } });
  eq(crossSite.status, 403, "cross-site POST must be rejected");
  const plain = await call(reg, "POST", { enabled: false }, { headers: { "content-type": "text/plain" } });
  eq(plain.status, 415, "non-JSON POST must be 415");
  // 桌面自定义协议来源允许（真实页面走 dsh-app://）。
  const appOrigin = await call(reg, "POST", { enabled: true }, { headers: { origin: "dsh-app://app" } });
  eq(appOrigin.status, 200, "dsh-app origin should be allowed");
  // 同源要 host+port 都对上：本机其他端口的页面不能盲 POST。
  const crossPort = await call(reg, "POST", { enabled: false }, { headers: { origin: "http://127.0.0.1:9999" } });
  eq(crossPort.status, 403, "loopback origin on another port must be rejected");
  const samePort = await call(reg, "POST", { enabled: true }, { headers: { origin: "http://127.0.0.1:3210" } });
  eq(samePort.status, 200, "same host+port origin should be allowed");

  // 关闭：落盘 + 立即生效（规则段/索引段为空、工具拒绝）
  const post = await call(reg, "POST", { enabled: false });
  eq(post.status, 200, "POST status");
  eq(post.body.enabled, false, "POST effective enabled");
  eq(post.body.stateEnabled, false, "POST stateEnabled");
  const stateFile = join(root, "_settings.json");
  const stateJson = JSON.parse(readFileSync(stateFile, "utf8"));
  eq(stateJson.enabled, false, "state file persisted");
  eq(stateJson.version, 1, "state file version");

  // 关闭后所有 memory_* 工具都必须拒绝（写工具尤其不能继续落盘）。
  const exec = { agent: { session: { id: "sess-toggle", header: { cwd: root, createdAt: new Date().toISOString() } } } };
  const toolOf = (name) => reg.tools.find((x) => x.name === name);
  const argsOf = {
    memory_save: { title: "关闭期不应写入", body: "即使参数完整也必须被开关拒绝。", scope: "project" },
    memory_update: { name: "hello" },
    memory_delete: { name: "hello" },
    memory_recall: { query: "hello" },
    memory_read: { name: "hello" },
    memory_list: {},
    memory_status: {},
    memory_reindex: {},
  };
  for (const name of ["memory_save", "memory_update", "memory_delete", "memory_list", "memory_status", "memory_reindex", "memory_recall", "memory_read"]) {
    const t = toolOf(name);
    ok(!!t, `${name} missing`);
    if (t) {
      // 用**有效参数**：空参时参数校验本身就会返回 false，测不出 enabled 守卫。
      const r = await t.execute(argsOf[name], exec);
      eq(r?.ok, false, `${name} must be refused while disabled`);
      ok(String(r?.message || "").includes("disabled") || name === "memory_list" || name === "memory_status" || name === "memory_reindex",
        `${name} refusal should say disabled`, r?.message);
    }
  }
  ok(!existsSync(join(root, "projects", "x")), "disabled save must not create project dirs");
  const cmd = reg.commands.find((c) => c.name === "memory");
  ok(!!cmd, "memory command missing");
  if (cmd) {
    const r = await cmd.handler({ rawInput: "list", agent: exec.agent });
    eq(r?.kind, "error", "/memory must be refused while disabled");
  }
  // 关闭时 save 的 ok:false 已保证不落盘（execute 在写之前返回）。

  const rules = reg.sections.find((s) => s.name === "zcode-memory-rules");
  ok(!!rules, "rules section missing");
  eq(rules.text({ agent: { session: { header: { cwd: root } } } }), "", "rules must be empty when toggled off");
  const memCtx = reg.contexts.find((c) => c.name === "zcode-memory");
  ok(!!memCtx, "index context missing");
  eq(memCtx.text({ agent: { session: { header: { cwd: root } } } }), "", "index context must be empty when toggled off");

  // 重新打开
  const on = await call(reg, "POST", { enabled: true });
  eq(on.body.enabled, true, "POST re-enabled");
  ok(JSON.parse(readFileSync(stateFile, "utf8")).enabled === true, "state file re-enabled");
  const savedAfterOn = await toolOf("memory_save").execute(
    { title: "重新开启后的条目", body: "重新打开后应可写入。", scope: "project" },
    exec,
  );
  eq(savedAfterOn?.ok, true, "memory_save must work again after re-enable");

  // 参数校验
  const bad = await call(reg, "POST", { enabled: "yes" });
  eq(bad.status, 400, "non-boolean must be 400");
  const nullBody = await call(reg, "POST", "null");
  eq(nullBody.status, 400, "null JSON body must be 400");
  eq(nullBody.body.code, "bad_request", "null body code");
  const badJson = await call(reg, "POST", "{not json");
  eq(badJson.status, 400, "invalid JSON must be 400");
  eq(badJson.body.code, "bad_request", "invalid JSON code");
  const tooLarge = await call(reg, "POST", { enabled: true, pad: "x".repeat(70000) });
  eq(tooLarge.status, 413, "oversized body must be 413");
  const method = await call(reg, "PUT");
  eq(method.status, 405, "unsupported method must be 405");
}

// ---- 第二轮：同一 memoriesRoot 重新 apply，开关从文件恢复 ----
{
  const { ctx, reg } = makeCtx();
  // 上一轮最后写的是 enabled=true；先手动改成 false 验证恢复。
  writeFileSync(join(root, "_settings.json"), JSON.stringify({ version: 1, enabled: false }), "utf8");
  mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native" });
  const get = await call(reg, "GET");
  eq(get.body.enabled, false, "toggle must survive re-apply");
  eq(get.body.stateEnabled, false, "stateEnabled restored");
}

// ---- 第三轮：profile enabled=false 是硬关闭，页面开关不能把它打开 ----
{
  const { ctx, reg } = makeCtx();
  writeFileSync(join(root, "_settings.json"), JSON.stringify({ version: 1, enabled: true }), "utf8");
  mod.apply(ctx, { memoriesRoot: root, enabled: false, promptStyle: "native" });
  const get = await call(reg, "GET");
  eq(get.body.configEnabled, false, "configEnabled false");
  eq(get.body.enabled, false, "config hard-off wins");
  const post = await call(reg, "POST", { enabled: true });
  eq(post.status, 200, "POST accepted even when config hard-off");
  eq(post.body.enabled, false, "effective stays false");
  eq(post.body.stateEnabled, true, "preference still saved for later");
}

// ---- 缺 webServer：注册失败但不抛（记忆功能照常） ----
{
  const { ctx, reg } = makeCtx();
  delete ctx.inject;
  let threw = false;
  try {
    mod.apply(ctx, { memoriesRoot: root, enabled: true });
  } catch {
    threw = true;
  }
  ok(!threw, "apply must not throw when webServer is missing");
  ok(reg.route === null, "no route without webServer");
}

// ---- 第四轮：嵌套同名、字段上限、分页、坏状态文件、多实例刷新 ----
{
  const root2 = mkdtempSync(join(tmpdir(), "zcm-settings2-"));
  const ws = join(root2, "projects", "zcode-0123456789abcdef", "memory");
  mkdirSync(join(ws, "a"), { recursive: true });
  mkdirSync(join(ws, "b"), { recursive: true });
  writeFileSync(join(ws, "MEMORY.md"), "- [A 标题](a/topic.md)\n- [B 标题](b/topic.md)\n", "utf8");
  writeFileSync(join(ws, "a", "topic.md"), "---\nname: topic-a\ndescription: A 版\n---\nA 正文\n", "utf8");
  writeFileSync(join(ws, "b", "topic.md"), "---\nname: topic-b\ndescription: B 版\n---\nB 正文\n", "utf8");
  writeFileSync(join(ws, "n1.md"), "---\nname: n1\ndescription: 一\n---\n一\n", "utf8");
  writeFileSync(join(ws, "n2.md"), "---\nname: n2\ndescription: 二\n---\n二\n", "utf8");
  writeFileSync(join(ws, "n3.md"), "---\nname: n3\ndescription: 三\n---\n三\n", "utf8");
  // 只有 frontmatter、没有正文/摘要的文件：必须仍然占一个分页位，不能被跳过。
  writeFileSync(join(ws, "empty.md"), "---\nname: empty\n---\n", "utf8");
  // description 上限：20,000 字不能原样返回。
  writeFileSync(join(ws, "big.md"), `---\nname: big\ndescription: ${"描".repeat(20000)}\n---\n正文\n`, "utf8");

  const { ctx: ctx2, reg: reg2 } = makeCtx();
  mod.apply(ctx2, { memoriesRoot: root2, enabled: true, promptStyle: "native" });

  const page1 = await call(reg2, "GET", undefined, { url: "/dsh-zcode-memory-api?offset=0&limit=2" });
  eq(page1.status, 200, "paged GET status");
  eq(page1.body.page.limit, 2, "page limit");
  eq(page1.body.page.offset, 0, "page offset");
  eq(page1.body.items.length, 2, "page size");
  eq(page1.body.page.hasMore, true, "page hasMore");
  eq(page1.body.counts.total, 7, "total counts all files (including empty body)");
  const ids1 = page1.body.items.map((x) => x.rel);
  eq(page1.body.page.nextOffset, 2, "nextOffset is offset+limit");
  const page2 = await call(reg2, "GET", undefined, { url: `/dsh-zcode-memory-api?offset=${page1.body.page.nextOffset}&limit=2` });
  const ids2 = page2.body.items.map((x) => x.rel);
  ok(ids1.every((x) => !ids2.includes(x)), "pages must not overlap", [ids1, ids2]);
  // 空正文文件在页内时，翻页也不能重复/停滞。
  const seen = [...ids1, ...ids2];
  eq(new Set(seen).size, 4, "two pages must yield four distinct rows");
  const emptyItem = allEmpty(await call(reg2, "GET", undefined, { url: "/dsh-zcode-memory-api?offset=0&limit=500" }));
  ok(emptyItem && emptyItem.body === "", "empty-body file should be listed with an empty body", emptyItem);

  const all = await call(reg2, "GET", undefined, { url: "/dsh-zcode-memory-api?offset=0&limit=500" });
  const topics = all.body.items.filter((x) => x.slug === "topic");
  eq(topics.length, 2, "nested same-basename files must both be listed");
  eq(new Set(topics.map((x) => x.rel)).size, 2, "nested items must have distinct rel keys");
  ok(topics.every((x) => String(x.rel).includes("/")), "nested rel should include the subdirectory", topics.map((x) => x.rel));
  eq(new Set(topics.map((x) => x.title)).size, 2, "nested titles must come from their own rel links, not the basename map", topics.map((x) => x.title));

  const big = all.body.items.find((x) => x.slug === "big");
  ok(!!big && big.description.length <= 500, "description must be capped", big && big.description.length);

  // 坏状态文件：按“无偏好”运行，但必须把错误暴露给页面。
  writeFileSync(join(root2, "_settings.json"), "{broken", "utf8");
  {
    const { ctx: ctxBad, reg: regBad } = makeCtx();
    mod.apply(ctxBad, { memoriesRoot: root2, enabled: true });
    const g = await call(regBad, "GET");
    eq(g.status, 200, "bad state GET still 200");
    eq(g.body.stateError, "invalid", "bad state must be reported");
    // 坏状态文件不能 fail-open：启动时按关闭处理，避免一次损坏把隐私开关打开。
    eq(g.body.enabled, false, "bad state must fail closed at startup");
  }

  // 多实例：A 关闭后，B 的下一次 GET 必须看到（force refresh），不能永远停在 apply 时的值。
  writeFileSync(join(root2, "_settings.json"), JSON.stringify({ version: 1, enabled: true }), "utf8");
  const { ctx: ctxA, reg: regA } = makeCtx();
  const { ctx: ctxB, reg: regB } = makeCtx();
  mod.apply(ctxA, { memoriesRoot: root2, enabled: true });
  mod.apply(ctxB, { memoriesRoot: root2, enabled: true });
  const bBefore = await call(regB, "GET");
  eq(bBefore.body.enabled, true, "B starts enabled");
  const aOff = await call(regA, "POST", { enabled: false });
  eq(aOff.body.enabled, false, "A toggled off");
  const bAfter = await call(regB, "GET");
  eq(bAfter.body.enabled, false, "B must observe A's toggle on next GET");
  eq(bAfter.body.stateEnabled, false, "B stateEnabled follows file");

  try { rmSync(root2, { recursive: true, force: true }); } catch {}
}

function allEmpty(all) {
  return (all.body.items || []).find((x) => x.slug === "empty");
}

// 状态文件被目录占用：POST 必须是 write_failed，而不是把 EPERM/路径透给前端。
{
  const dirRoot = mkdtempSync(join(tmpdir(), "zcm-settings-dir-"));
  mkdirSync(join(dirRoot, "_settings.json"), { recursive: true });
  const { ctx: ctxDir, reg: regDir } = makeCtx();
  mod.apply(ctxDir, { memoriesRoot: dirRoot, enabled: true });
  const getDir = await call(regDir, "GET");
  eq(getDir.body.stateError, "not-file", "directory state file must be reported");
  const postDir = await call(regDir, "POST", { enabled: true });
  eq(postDir.status, 500, "write to directory state file must fail");
  eq(postDir.body.code, "write_failed", "fs errors must normalize to write_failed", postDir.body);
  try { rmSync(dirRoot, { recursive: true, force: true }); } catch {}
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
try { rmSync(root, { recursive: true, force: true }); } catch {}
process.exit(fails.length ? 1 : 0);
