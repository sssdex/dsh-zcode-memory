// extraReadRoots（v1.3）：DSH 自己的记忆写 memoriesRoot；ZCode 的记忆作为额外只读根
// 参与注入/recall/read/设置页，但写入（save/update/delete/抽取/reindex）永远不落到外部根。
// 用法: node tests/extra-read-roots.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const ok = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra === undefined ? "" : ` (got ${JSON.stringify(extra).slice(0, 300)})`));
};

const mainRoot = mkdtempSync(join(tmpdir(), "zcm-extra-main-"));
const extRoot = mkdtempSync(join(tmpdir(), "zcm-extra-ext-"));
const cwdA = join(mkdtempSync(join(tmpdir(), "zcm-extra-wsa-")), "projA");
const cwdB = join(mkdtempSync(join(tmpdir(), "zcm-extra-wsb-")), "projB");
mkdirSync(cwdA, { recursive: true });
mkdirSync(cwdB, { recursive: true });
const cleanups = [mainRoot, extRoot, cwdA, cwdB];
// junction/symlink 需要单独 unlink（rmSync 递归删除链接目录在部分平台有歧义）。
const links = [];
function linkDir(target, link) {
  try {
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    links.push(link);
    return true;
  } catch {
    return false;
  }
}

// 与插件 normalizeCwd/projectHash 一致：win32 小写、反斜杠、去尾分隔符；
// POSIX 保留大小写、正斜杠、去尾分隔符（否则 Linux/macOS 上哈希对不上）。
function hashFor(p) {
  const s = String(p);
  const norm =
    process.platform === "win32"
      ? s.replace(/\//g, "\\").toLowerCase().replace(/\\+$/, "")
      : s.replace(/\\/g, "/").replace(/\/+$/, "");
  return createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 16);
}

function seed(root, cwd, slug, title, body) {
  const dir = join(root, "projects", `zcode-${hashFor(cwd)}`, "memory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${slug}.md`),
    `---\nname: ${slug}\ndescription: hook for ${slug}\ntype: project\n---\n\n${body}\n`,
    "utf8",
  );
  const idx = join(dir, "MEMORY.md");
  const prev = existsSync(idx) ? readFileSync(idx, "utf8") : "# Memory Index\n\n";
  writeFileSync(idx, `${prev}- [${title}](${slug}.md) — hook for ${slug}\n`, "utf8");
  return dir;
}

function seedGlobal(root, slug, title, body) {
  const dir = join(root, "global", "memory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${slug}.md`),
    `---\nname: ${slug}\ndescription: hook for ${slug}\ntype: user\n---\n\n${body}\n`,
    "utf8",
  );
  writeFileSync(join(dir, "MEMORY.md"), `# Memory Index\n\n- [${title}](${slug}.md) — hook for ${slug}\n`, "utf8");
}

// 在任意路径建一个记忆目录（junction 目标用，不走 <root>/projects 约定）。
function seedDirAt(dir, slug, title, body) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${slug}.md`),
    `---\nname: ${slug}\ndescription: hook for ${slug}\ntype: project\n---\n\n${body}\n`,
    "utf8",
  );
  writeFileSync(join(dir, "MEMORY.md"), `# Memory Index\n\n- [${title}](${slug}.md) — hook for ${slug}\n`, "utf8");
  return dir;
}

// 主根：DSH 自己的记忆（cwdA）。外部根：ZCode 库，cwdA 与 cwdB 各一条。
const mainADir = seed(mainRoot, cwdA, "dsh-own", "DSH 自有", "DSH 写在自己根里的记忆。");
const extADir = seed(extRoot, cwdA, "zcode-a", "ZCode A", "ZCode 主库跟随 cwd 的项目记忆。");
const extBDir = seed(extRoot, cwdB, "zcode-b", "ZCode B", "ZCode 主库配置工作区的项目记忆。");

function makeCtx() {
  const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map(), route: null };
  const ctx = {
    systemPrompt: { section: (o) => reg.sections.push(o), context: (o) => reg.contexts.push(o) },
    tools: { register: (d) => reg.tools.push(d) },
    commands: { register: (c) => reg.commands.push(c) },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
    inject(names, cb) {
      const scoped = {
        webServer: { register: (r) => { reg.route = r; return () => {}; } },
        effect: (fn) => fn(),
        logger: { warn: () => {} },
      };
      cb(scoped);
    },
    logger: { warn: () => {} },
  };
  return { ctx, reg };
}

function sessionFor(id, cwd) {
  return { header: { id, cwd, createdAt: "2026-12-06T05:00:00.000Z" } };
}

function indexText(reg, session) {
  const idx = reg.contexts.find((c) => c.name === "zcode-memory");
  return String(idx?.text({ agent: { session } }) || "");
}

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

// 1. 注入：主根 + 外部根（跟随 cwd + 配置 cwd），外部块必须标只读。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    promptStyle: "native",
    extraReadRoots: [{ root: extRoot, cwd: cwdB }],
  });
  const s = sessionFor("sess-a", cwdA);
  const idx = indexText(reg, s);
  ok(idx.includes("DSH 自有"), "own project index must be injected", idx.slice(0, 400));
  ok(idx.includes("ZCode A"), "external project matched by cwd must be injected", idx.slice(0, 600));
  ok(idx.includes("ZCode B"), "external project matched by configured cwd must be injected", idx.slice(0, 600));
  ok(/Read-only ZCode project memory/.test(idx), "external index must be labeled read-only", idx.slice(0, 800));
  ok(idx.includes(extADir) && idx.includes(extBDir), "external labels must name the source dirs", idx.slice(0, 800));

  // 规则段（system）不随外部目录存在性变化：仍是稳定的 # Memory 段。
  const rules = String(reg.sections.find((x) => x.name === "zcode-memory-rules")?.text({ agent: { session: s } }) || "");
  ok(rules.includes("# Memory"), "rules section must stay intact", rules.slice(0, 200));
}

// 2. plugin 风格：外部来源用中文标注，目录行也标「只读库」。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    promptStyle: "plugin",
    extraReadRoots: [{ root: extRoot, cwd: cwdB }],
  });
  const s = sessionFor("sess-a-plugin", cwdA);
  const idx = indexText(reg, s);
  ok(idx.includes("ZCode A") && idx.includes("ZCode B"), "plugin index must include external memories", idx.slice(0, 600));
  ok(/ZCode 外部只读库/.test(idx), "plugin index must label the external read-only store", idx.slice(0, 800));
}

// 3. recall / read：外部根可搜索、可按名打开；返回真实外部路径。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    promptStyle: "native",
    extraReadRoots: [{ root: extRoot, cwd: cwdB }],
  });
  const s = sessionFor("sess-read", cwdA);
  const recall = reg.tools.find((t) => t.name === "memory_recall");
  const r = await recall.execute({ query: "ZCode B 项目记忆" }, { agent: { session: s } });
  ok(r?.hit === true, "recall must hit external memory", r);
  ok((r.matches || []).some((m) => m.name === "zcode-b" && m.file === join(extBDir, "zcode-b.md")), "recall must return the external file", r.matches?.[0]?.file);

  const read = reg.tools.find((t) => t.name === "memory_read");
  const rd = await read.execute({ name: "zcode-a" }, { agent: { session: s } });
  ok(rd?.hit === true, "memory_read must open external memory", rd);
  ok(rd.matches?.[0]?.file === join(extADir, "zcode-a.md"), "memory_read must return the external path", rd.matches?.[0]?.file);
}

// 4. 写入只认主根：memory_save 落 mainRoot；memory_update 碰不到外部文件。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    promptStyle: "native",
    extraReadRoots: [{ root: extRoot, cwd: cwdB }],
  });
  const s = sessionFor("sess-write", cwdA);
  const save = reg.tools.find((t) => t.name === "memory_save");
  const w = await save.execute({ title: "DSH 新记忆", description: "new hook", body: "新正文" }, { agent: { session: s } });
  ok(w?.ok === true, "save must succeed", w);
  ok(String(w.file).startsWith(mainRoot), "save must write under memoriesRoot", w.file);
  ok(!String(w.file).startsWith(extRoot), "save must never write into an external root", w.file);
  ok(w.file.startsWith(mainADir), "save must use the cwd project dir of the main root", w.file);

  // 外部同名文件：在 cwdB 会话里 update 只能找主根下 cwdB 的写目录，不会改到外部库。
  const up = reg.tools.find((t) => t.name === "memory_update");
  const before = readFileSync(join(extBDir, "zcode-b.md"), "utf8");
  const ur = await up.execute({ name: "zcode-b", body: "hacked" }, { agent: { session: sessionFor("sess-b", cwdB) } });
  ok(ur?.ok === false, "update must not reach an external memory", ur);
  ok(readFileSync(join(extBDir, "zcode-b.md"), "utf8") === before, "external file must stay unchanged");
  ok(!existsSync(join(extBDir, "MEMORY.md")) || readFileSync(join(extBDir, "MEMORY.md"), "utf8").includes("zcode-b"), "external index untouched");
}

// 5. 字符串形式：只跟随当前 cwd（cwdA 命中，cwdB 不注入）。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native", extraReadRoots: extRoot });
  const idx = indexText(reg, sessionFor("sess-str", cwdA));
  ok(idx.includes("ZCode A"), "string extraReadRoots must follow cwd", idx.slice(0, 500));
  ok(!idx.includes("ZCode B"), "string extraReadRoots must not read an unrelated project", idx.slice(0, 500));
}

// 6. 设置页：外部条目可见、标 readOnly、工作区名带「ZCode 只读」；主根条目不受影响。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    extraReadRoots: [{ root: extRoot, cwd: cwdB }],
  });
  ok(!!reg.route, "settings route must be registered");
  const get = await call(reg, "GET");
  ok(get.status === 200, "settings GET status", get.status);
  ok(get.body.ok === true, "settings GET ok");
  const own = get.body.items.find((it) => it.slug === "dsh-own");
  const extB = get.body.items.find((it) => it.slug === "zcode-b");
  ok(!!own, "own memory missing from settings snapshot");
  ok(!!extB, "external memory missing from settings snapshot");
  ok(own.readOnly === false, "own memory must not be marked readOnly", own);
  ok(extB.readOnly === true, "external memory must be marked readOnly", extB);
  ok(/ZCode 只读/.test(String(extB.workspace)), "external workspace label must say read-only", extB.workspace);
}

// 7. memory_status：外部目录标 [read-only]，且计数包含外部条目。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    promptStyle: "native",
    extraReadRoots: [{ root: extRoot, cwd: cwdB }],
  });
  const s = sessionFor("sess-status", cwdA);
  const status = reg.tools.find((t) => t.name === "memory_status");
  const st = await status.execute({}, { agent: { session: s } });
  ok(st?.ok === true, "status must succeed", st);
  ok(
    (st.dirs || []).some((d) => d.dir === extADir && d.readOnly === true && d.external === true),
    "status must mark external dirs read-only (structured)",
    st.dirs,
  );
  ok((st.dirs || []).some((d) => d.dir === mainADir && d.readOnly === false), "status must keep main dirs writable", st.dirs);
  ok((st.files || 0) >= 3, "status must count external memories", st.files);
}

// ===================== 2026-12-06 四路审查回归 =====================
// 编号 R1–R12 对应 HANDOFF-dsh-zcode-memory-extraReadRoots-20261206.md 第 4 节。
// 每个场景独立 apply（同一批临时库顺序累积文件），只断言该场景关心的行为。

// R8. readOnly 透传：memory_list / memory_read 对外部条目返回 readOnly:true，主根 false。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native", extraReadRoots: [{ root: extRoot, cwd: cwdB }] });
  const s = sessionFor("sess-ro", cwdA);
  const list = reg.tools.find((t) => t.name === "memory_list");
  const lr = await list.execute({}, { agent: { session: s } });
  ok(lr?.ok === true, "R8 memory_list must succeed", lr);
  const own = (lr.items || []).find((x) => x.name === "dsh-own");
  const extB = (lr.items || []).find((x) => x.name === "zcode-b");
  ok(own && own.readOnly === false, "R8 memory_list own entry must be readOnly:false", own);
  ok(extB && extB.readOnly === true, "R8 memory_list external entry must be readOnly:true", extB);
  const read = reg.tools.find((t) => t.name === "memory_read");
  const rd = await read.execute({ name: "zcode-b" }, { agent: { session: s } });
  ok(rd?.hit === true && rd.matches?.[0]?.readOnly === true, "R8 memory_read external entry must be readOnly:true", rd.matches?.[0]);
}

// R9. 跨根去重：主根与外部同 name+body 的镜像，memory_recall 只返回 1 条（主根优先）。
{
  const body = "镜像正文 identical body used to test cross-root dedupe.";
  seed(mainRoot, cwdA, "mirror-mem", "Mirror Mem", body);
  seed(extRoot, cwdA, "mirror-mem", "Mirror Mem", body);
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native", extraReadRoots: [{ root: extRoot, cwd: cwdB }] });
  const s = sessionFor("sess-mirror", cwdA);
  const recall = reg.tools.find((t) => t.name === "memory_recall");
  const r = await recall.execute({ query: "镜像正文 identical body" }, { agent: { session: s } });
  const hits = (r?.matches || []).filter((m) => m.name === "mirror-mem");
  ok(hits.length === 1, "R9 recall must dedupe identical name+body across roots", hits.length);
  ok(hits.length === 1 && hits[0].readOnly === false, "R9 dedupe must keep the writable main-root copy", hits[0]);
}

// R10. identity：主根设 workspaceIdentity 后，外部按路径哈希建的库仍可见。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    promptStyle: "native",
    workspaceIdentity: "MyIdentity",
    extraReadRoots: [{ root: extRoot, cwd: cwdB }],
  });
  const idx = indexText(reg, sessionFor("sess-identity", cwdA));
  ok(idx.includes("ZCode A"), "R10 external path-hash library must stay visible under main-root identity", idx.slice(0, 600));
}

// R11. 直写 guard：Write 落到外部只读根必须 deny。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native", extraReadRoots: [{ root: extRoot, cwd: cwdB }] });
  const h = reg.handlers.get("tools/pre-execute")?.[0];
  ok(typeof h === "function", "R11 pre-execute guard must be registered");
  if (typeof h === "function") {
    const decision = await h(
      { name: "write", arguments: { file_path: join(extBDir, "zcode-b.md"), content: "hacked" }, agent: { session: sessionFor("sess-guard", cwdA) } },
      async () => ({ kind: "allow" }),
    );
    ok(decision?.kind === "deny", "R11 direct write into external read-only root must be denied", decision);
  }
}

// R12. workspaceId 前缀：设置页外部条目以 ex: 开头（客户端 key 不撞车）。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, extraReadRoots: [{ root: extRoot, cwd: cwdB }] });
  const get = await call(reg, "GET");
  const ext = (get.body.items || []).filter((x) => x.readOnly === true);
  ok(ext.length > 0, "R12 external settings entries must exist", get.body.counts);
  ok(ext.every((x) => String(x.workspaceId).startsWith("ex:")), "R12 external workspaceId must start with ex:", ext.map((x) => x.workspaceId).slice(0, 3));
  ok((get.body.items || []).filter((x) => x.readOnly === false).every((x) => !String(x.workspaceId).startsWith("ex:")), "R12 main-root workspaceId must not use ex: prefix");
}

// R1. 同根去重：extraReadRoots:[mainRoot, mainRoot] 不产生重复注入/重复计数。
{
  const ctl = makeCtx();
  mod.apply(ctl.ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native" });
  const ctlIdx = indexText(ctl.reg, sessionFor("sess-dup-ctl", cwdA));
  const ctlGet = await call(ctl.reg, "GET");
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native", extraReadRoots: [mainRoot, mainRoot] });
  const idx = indexText(reg, sessionFor("sess-dup", cwdA));
  const count = (s) => (s.match(/Contents of /g) || []).length;
  ok(count(idx) === count(ctlIdx) && count(idx) === 1, "R1 duplicate main root must not duplicate index blocks", [count(idx), count(ctlIdx)]);
  const get = await call(reg, "GET");
  ok(get.body.counts.total === ctlGet.body.counts.total, "R1 duplicate main root must not double counts", [get.body.counts, ctlGet.body.counts]);
  const keys = (get.body.items || []).map((x) => `${x.workspaceId}\u0000${x.rel}`);
  ok(new Set(keys).size === keys.length, "R1 settings items must be unique by workspaceId+rel", keys.length - new Set(keys).size);
  ok((get.body.items || []).every((x) => x.readOnly === false), "R1 duplicate main root must not mark entries readOnly");
}

// R2. 写工具防误伤（P1-1）：主根只有标题近似条目、外部有精确同名时，update/delete 必须拒绝。
{
  const nearDir = seed(mainRoot, cwdA, "zcode-b-migration", "zcode-b migration", "主根里的近似标题记忆，不得被外部 zcode-b 的 update/delete 误伤。");
  const nearFile = join(nearDir, "zcode-b-migration.md");
  const before = readFileSync(nearFile, "utf8");
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native", extraReadRoots: [{ root: extRoot, cwd: cwdB }] });
  const s = sessionFor("sess-p11", cwdA);
  const up = reg.tools.find((t) => t.name === "memory_update");
  const ur = await up.execute({ name: "zcode-b", body: "hijacked" }, { agent: { session: s } });
  ok(ur?.ok === false, "R2 update of external-only exact name must be rejected", ur);
  ok(existsSync(nearFile) && readFileSync(nearFile, "utf8") === before, "R2 near-titled main-root memory must stay unchanged after update");
  const del = reg.tools.find((t) => t.name === "memory_delete");
  const dr = await del.execute({ name: "zcode-b" }, { agent: { session: s } });
  ok(dr?.ok === false, "R2 delete of external-only exact name must be rejected", dr);
  ok(existsSync(nearFile) && readFileSync(nearFile, "utf8") === before, "R2 near-titled main-root memory must stay unchanged after delete");
  ok(existsSync(join(extBDir, "zcode-b.md")), "R2 external memory must still exist");
}

// R3. save 跨根判重：外部已有同名文件，memory_save 仍成功且落主根。
{
  seed(extRoot, cwdB, "dup-name", "Dup Name", "外部只读库里的同名记忆。");
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native", extraReadRoots: [{ root: extRoot, cwd: cwdB }] });
  const s = sessionFor("sess-save-dup", cwdB);
  const save = reg.tools.find((t) => t.name === "memory_save");
  const w = await save.execute({ title: "Dup Name", name: "dup-name", description: "main copy", body: "主根版本正文" }, { agent: { session: s } });
  ok(w?.ok === true, "R3 save must succeed despite same name in external root", w);
  ok(String(w.file).startsWith(mainRoot), "R3 save must land in main root", w.file);
  ok(!String(w.file).startsWith(extRoot), "R3 save must never write into external root", w.file);
}

// R4. reindex 隔离：外部索引故意缺行，reindex 只修主根，外部 MEMORY.md 字节不变。
{
  const orphan = join(extBDir, "ext-orphan.md");
  writeFileSync(orphan, "---\nname: ext-orphan\ndescription: orphan\ntype: project\n---\n\n外部索引缺行的孤儿记忆。\n", "utf8");
  const extIdx = join(extBDir, "MEMORY.md");
  const before = readFileSync(extIdx, "utf8");
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native", extraReadRoots: [{ root: extRoot, cwd: cwdB }] });
  const s = sessionFor("sess-reindex", cwdA);
  const re = reg.tools.find((t) => t.name === "memory_reindex");
  const r = await re.execute({ dryRun: false }, { agent: { session: s } });
  ok(r?.ok === true, "R4 reindex must succeed", r);
  ok(!(r.dirs || []).some((d) => String(d).startsWith(extRoot)), "R4 reindex dirs must not include external roots", r.dirs);
  ok(readFileSync(extIdx, "utf8") === before, "R4 external MEMORY.md must stay byte-identical");
  ok(!readFileSync(extIdx, "utf8").includes("ext-orphan"), "R4 external orphan must not be indexed");
}

// R5. 类型错误：非法 extraReadRoots 项不抛，合法字符串项仍生效。
{
  let threw = null;
  const { ctx, reg } = makeCtx();
  try {
    mod.apply(ctx, {
      memoriesRoot: mainRoot,
      enabled: true,
      promptStyle: "native",
      extraReadRoots: [123, { cwd: "x" }, [extRoot], { root: "" }, extRoot],
    });
  } catch (e) {
    threw = e;
  }
  ok(!threw, "R5 malformed extraReadRoots must not throw", threw && String(threw.message));
  const idx = indexText(reg, sessionFor("sess-types", cwdA));
  ok(idx.includes("ZCode A"), "R5 valid string entry must still work among invalid items", idx.slice(0, 500));
}

// R6. native global 标注：外部 global 索引必须标 Read-only，不能与主根 global 同形。
{
  seedGlobal(extRoot, "zcode-g", "ZCode 全局", "外部全局只读记忆。");
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    promptStyle: "native",
    injectGlobal: true,
    extraReadRoots: [{ root: extRoot, cwd: cwdB }],
  });
  const idx = indexText(reg, sessionFor("sess-extg", cwdA));
  ok(/Read-only ZCode global memory/.test(idx), "R6 external global index must be labeled read-only", idx.slice(0, 1200));
}

// R7. plugin 预算：外部大项目索引不能把主根 global 饿死；预算耗尽要有 WARNING。
{
  const bigRoot = mkdtempSync(join(tmpdir(), "zcm-extra-big-"));
  cleanups.push(bigRoot);
  const bigLines = (tag) =>
    ["# Memory Index", "", ...Array.from({ length: 80 }, (_, i) => `- [${tag} ${i}](${tag}-${i}.md) — ${"预算压力测试".repeat(6)}`)].join("\n") + "\n";
  for (const c of [cwdA, cwdB]) {
    const dir = seed(bigRoot, c, `big-${hashFor(c).slice(0, 6)}`, "Big", "大索引占位。");
    writeFileSync(join(dir, "MEMORY.md"), bigLines(hashFor(c).slice(0, 6)), "utf8");
  }
  seedGlobal(bigRoot, "big-g", "Big 全局", "外部全局索引占位。");
  seedGlobal(mainRoot, "main-global", "MainGlobal 主根全局", "主根全局记忆，不能被外部索引饿死。");
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    promptStyle: "plugin",
    injectGlobal: true,
    indexBudgetChars: 800,
    extraReadRoots: [{ root: bigRoot, cwd: cwdB }],
  });
  const idx = indexText(reg, sessionFor("sess-budget", cwdA));
  ok(idx.includes("MainGlobal"), "R7 main-root global index must survive external budget pressure", idx.slice(0, 1200));
  ok(idx.includes("索引预算已用完"), "R7 budget exhaustion must emit a WARNING", idx.slice(-800));
}

// ===================== 2026-12-06 P2 回归 =====================

// P2-A. counts 拆分：total 仍含只读，但 readOnly/writable 分开报。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, extraReadRoots: [{ root: extRoot, cwd: cwdB }] });
  const get = await call(reg, "GET");
  const items = get.body.items || [];
  const ro = items.filter((x) => x.readOnly === true).length;
  ok(get.body.counts.total === items.length, "P2-A counts.total must still cover all items", get.body.counts);
  ok(get.body.counts.readOnly === ro, "P2-A counts.readOnly must match readOnly items", [get.body.counts.readOnly, ro]);
  ok(get.body.counts.writable === items.length - ro, "P2-A counts.writable must match writable items", [get.body.counts.writable, items.length - ro]);
}

// P2-B. externalLabel 可配置：设置页与 native 注入都不再硬编码 ZCode。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    promptStyle: "native",
    externalLabel: "WorkBuddy",
    extraReadRoots: [{ root: extRoot, cwd: cwdB }],
  });
  const idx = indexText(reg, sessionFor("sess-label", cwdA));
  ok(/Read-only WorkBuddy project memory/.test(idx), "P2-B native label must use externalLabel", idx.slice(0, 600));
  const get = await call(reg, "GET");
  ok(
    (get.body.items || []).some((x) => x.readOnly === true && /WorkBuddy 只读/.test(String(x.workspace))),
    "P2-B settings workspace label must use externalLabel",
    (get.body.items || []).filter((x) => x.readOnly).map((x) => x.workspace).slice(0, 3),
  );
}

// P2-C. 多个外部根同名工作区：显示名带根短标识，workspaceId 仍唯一。
{
  const ext2Root = mkdtempSync(join(tmpdir(), "zcm-extra-ext2-"));
  cleanups.push(ext2Root);
  seed(ext2Root, cwdA, "zcode-a2", "ZCode A2", "第二个外部根的同名工作区。");
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    extraReadRoots: [
      { root: extRoot, cwd: cwdB },
      { root: ext2Root, cwd: cwdB },
    ],
  });
  const get = await call(reg, "GET");
  const ext = (get.body.items || []).filter((x) => x.readOnly === true);
  const labels = new Set(ext.map((x) => x.workspace));
  ok(labels.size >= 2, "P2-C same-named external workspaces must be distinguishable", [...labels]);
  ok([...labels].every((l) => / · [0-9a-f]{8}/.test(l)), "P2-C external labels must carry the root tag", [...labels]);
  ok(new Set(ext.map((x) => x.workspaceId)).size >= 2, "P2-C workspaceIds must stay distinct", ext.map((x) => x.workspaceId).slice(0, 3));
  ok((get.body.extraReadRoots || []).every((x) => /^[0-9a-f]{8}$/.test(String(x.tag))), "P2-C extraReadRoots must expose tags", get.body.extraReadRoots);
}

// P2-D. 空 cwd 会话：注入与工具对外部 {cwd} 的可见性一致。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native", extraReadRoots: [{ root: extRoot, cwd: cwdB }] });
  const s = { header: { id: "sess-nocwd", createdAt: "2026-12-06T05:00:00.000Z" } };
  const idx = indexText(reg, s);
  ok(idx.includes("ZCode B"), "P2-D empty-cwd injection must include the external configured cwd", idx.slice(0, 600));
  const list = reg.tools.find((t) => t.name === "memory_list");
  const lr = await list.execute({}, { agent: { session: s } });
  ok(
    (lr.items || []).some((x) => x.name === "zcode-b" && x.readOnly === true),
    "P2-D empty-cwd tools must see the same external cwd",
    (lr.items || []).length,
  );
}

// P2-E. native 总额预算：多个外部根不再线性放大 context，耗尽有 WARNING。
{
  const capRoot = mkdtempSync(join(tmpdir(), "zcm-extra-cap-"));
  cleanups.push(capRoot);
  const bigIndex = (tag) =>
    ["# Memory Index", "", ...Array.from({ length: 30 }, (_, i) => `- [${tag} ${i}](${tag}-${i}.md) — ${"预算".repeat(10)}`)].join("\n") + "\n";
  for (const c of [cwdA, cwdB]) {
    const dir = seed(capRoot, c, `cap-${hashFor(c).slice(0, 6)}`, "Cap", "占位");
    writeFileSync(join(dir, "MEMORY.md"), bigIndex(hashFor(c).slice(0, 6)), "utf8");
  }
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    promptStyle: "native",
    injectGlobal: true,
    indexBudgetChars: 3000,
    indexTotalBudgetChars: 1200,
    extraReadRoots: [{ root: capRoot, cwd: cwdB }],
  });
  const idx = indexText(reg, sessionFor("sess-cap", cwdA));
  ok(idx.includes("索引总预算 1200 字符已用完"), "P2-E native total budget must emit a WARNING", idx.slice(-500));
  ok(idx.length < 6000, "P2-E native total budget must bound the injected context", idx.length);
  // 默认（不配 indexTotalBudgetChars）必须不限制、不产生总额 WARNING：不能改变既有输出。
  {
    const { ctx: ctxDef, reg: regDef } = makeCtx();
    mod.apply(ctxDef, {
      memoriesRoot: mainRoot,
      enabled: true,
      promptStyle: "native",
      injectGlobal: true,
      indexBudgetChars: 3000,
      extraReadRoots: [{ root: capRoot, cwd: cwdB }],
    });
    const idxDef = indexText(regDef, sessionFor("sess-cap-def", cwdA));
    ok(!idxDef.includes("索引总预算"), "P2-E default total budget must stay unlimited", idxDef.slice(-300));
    ok(idxDef.length > idx.length, "P2-E default total budget must not clip like an explicit cap", [idxDef.length, idx.length]);
  }
}

// ===================== 2026-12-06 复检 P1 回归 =====================

// P1-A1. 项目 memory 叶子是 junction：读侧全链路不可见，写侧拒绝且不写穿目标。
{
  const base = mkdtempSync(join(tmpdir(), "zcm-j1-"));
  const cwdParent = mkdtempSync(join(tmpdir(), "zcm-j1-cwd-"));
  const cwd = join(cwdParent, "zcode");
  mkdirSync(cwd, { recursive: true });
  const t = mkdtempSync(join(tmpdir(), "zcm-j1-target-"));
  const target = seedDirAt(join(t, "memory"), "linked", "Linked", "junction 目标记忆。");
  cleanups.push(base, cwdParent, t);
  const projDir = join(base, "projects", `zcode-${hashFor(cwd)}`);
  mkdirSync(projDir, { recursive: true });
  if (!linkDir(target, join(projDir, "memory"))) {
    console.log("skip: junction unavailable (P1-A1)");
  } else {
    const { ctx, reg } = makeCtx();
    mod.apply(ctx, { memoriesRoot: base, enabled: true, promptStyle: "native" });
    const s = sessionFor("sess-j1", cwd);
    ok(indexText(reg, s) === "", "P1-A1 leaf junction must not be injected", indexText(reg, s).slice(0, 200));
    const lr = await reg.tools.find((t) => t.name === "memory_list").execute({}, { agent: { session: s } });
    ok((lr.items || []).length === 0, "P1-A1 leaf junction must be invisible to read tools", lr.items);
    const w = await reg.tools.find((t) => t.name === "memory_save").execute({ title: "Nope", description: "d", body: "b" }, { agent: { session: s } });
    ok(w?.ok === false, "P1-A1 save must refuse to write through a junction memory dir", w);
    ok(!existsSync(join(target, "nope.md")), "P1-A1 junction target must stay unchanged");
    const get = await call(reg, "GET");
    ok(get.body.counts.total === 0, "P1-A1 settings must not count junction memory", get.body.counts);
  }
}

// P1-A2. projects/<name> 级 junction：读/设置一致隐藏；findDirByHash 必须跳过无效候选找到真实目录。
{
  const base = mkdtempSync(join(tmpdir(), "zcm-j2-"));
  const cwdParent = mkdtempSync(join(tmpdir(), "zcm-j2-cwd-"));
  const cwd = join(cwdParent, "proj");
  mkdirSync(cwd, { recursive: true });
  const t = mkdtempSync(join(tmpdir(), "zcm-j2-target-"));
  seedDirAt(join(t, "memory"), "inner", "Inner", "中间层 junction 目标。");
  cleanups.push(base, cwdParent, t);
  const projects = join(base, "projects");
  mkdirSync(projects, { recursive: true });
  const hash = hashFor(cwd);
  // 无效候选按字母序在前：旧实现 find() 命中它就直接放弃。
  seedDirAt(join(projects, `zzz-${hash}`, "memory"), "real", "Real", "真实候选目录。");
  if (!linkDir(t, join(projects, `aaa-${hash}`))) {
    console.log("skip: junction unavailable (P1-A2)");
  } else {
    const { ctx, reg } = makeCtx();
    mod.apply(ctx, { memoriesRoot: base, enabled: true, promptStyle: "native" });
    const s = sessionFor("sess-j2", cwd);
    const idx = indexText(reg, s);
    ok(idx.includes("Real"), "P1-A2 must find the real -hash candidate after an invalid one", idx.slice(0, 400));
    ok(!idx.includes("Inner"), "P1-A2 projects-level junction must not be injected", idx.slice(0, 400));
    const lr = await reg.tools.find((t) => t.name === "memory_list").execute({}, { agent: { session: s } });
    ok((lr.items || []).some((x) => x.name === "real") && !(lr.items || []).some((x) => x.name === "inner"), "P1-A2 tools must agree with injection", lr.items);
    const get = await call(reg, "GET");
    ok(get.body.counts.total === 1, "P1-A2 settings must only show the real candidate", get.body.counts);
  }
}

// P1-A3. 主根 global/memory 是 junction：读侧拒绝、写侧拒绝（不能成为只写黑洞）。
{
  const base = mkdtempSync(join(tmpdir(), "zcm-j3-"));
  const cwdParent = mkdtempSync(join(tmpdir(), "zcm-j3-cwd-"));
  const cwd = join(cwdParent, "proj");
  mkdirSync(cwd, { recursive: true });
  const t = mkdtempSync(join(tmpdir(), "zcm-j3-target-"));
  const target = seedDirAt(join(t, "memory"), "glinked", "GLinked", "global junction 目标。");
  cleanups.push(base, cwdParent, t);
  mkdirSync(join(base, "global"), { recursive: true });
  if (!linkDir(target, join(base, "global", "memory"))) {
    console.log("skip: junction unavailable (P1-A3)");
  } else {
    const { ctx, reg } = makeCtx();
    mod.apply(ctx, { memoriesRoot: base, enabled: true, promptStyle: "native", injectGlobal: true });
    const s = sessionFor("sess-j3", cwd);
    ok(!indexText(reg, s).includes("GLinked"), "P1-A3 global junction must not be injected", indexText(reg, s).slice(0, 300));
    const w = await reg.tools.find((t) => t.name === "memory_save").execute(
      { title: "G", description: "d", body: "b", scope: "global" },
      { agent: { session: s } },
    );
    ok(w?.ok === false, "P1-A3 save(global) must refuse a junction global dir", w);
    ok(!existsSync(join(target, "g.md")), "P1-A3 global junction target must stay unchanged");
    const get = await call(reg, "GET");
    ok(get.body.counts.total === 0, "P1-A3 settings must not count junction global", get.body.counts);
  }
}

// P1-A4. 主根记忆目录内的 junction 指向外部只读库：直写 guard 必须穿透识别并 deny。
{
  const base = mkdtempSync(join(tmpdir(), "zcm-j4-"));
  const cwdParent = mkdtempSync(join(tmpdir(), "zcm-j4-cwd-"));
  const cwd = join(cwdParent, "proj");
  mkdirSync(cwd, { recursive: true });
  const ownMem = seedDirAt(join(base, "projects", `zcode-${hashFor(cwd)}`, "memory"), "own", "Own", "主根自身记忆。");
  const extBase = mkdtempSync(join(tmpdir(), "zcm-j4-ext-"));
  const extMem = seedDirAt(join(extBase, "projects", `zcode-${hashFor(cwd)}`, "memory"), "external", "Ext", "外部目标。");
  cleanups.push(base, cwdParent, extBase);
  if (!linkDir(extMem, join(ownMem, "subext"))) {
    console.log("skip: junction unavailable (P1-A4)");
  } else {
    const { ctx, reg } = makeCtx();
    mod.apply(ctx, { memoriesRoot: base, enabled: true, extraReadRoots: [{ root: extBase, cwd }] });
    const h = reg.handlers.get("tools/pre-execute")?.[0];
    const decision = await h(
      { name: "write", arguments: { file_path: join(ownMem, "subext", "x.md"), content: "x" }, agent: { session: sessionFor("sess-j4", cwd) } },
      async () => ({ kind: "allow" }),
    );
    ok(decision?.kind === "deny", "P1-A4 write through an in-root junction to external must be denied", decision);
  }
}

// P1-B. 与主根重叠的 extraReadRoots 必须剔除；guard 不能误伤主根写入。
{
  const control = makeCtx();
  mod.apply(control.ctx, { memoriesRoot: mainRoot, enabled: true });
  const ctlGet = await call(control.reg, "GET");
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, {
    memoriesRoot: mainRoot,
    enabled: true,
    extraReadRoots: [
      { root: mainRoot, cwd: cwdA },
      { root: dirname(mainRoot), cwd: cwdA },
    ],
  });
  const get = await call(reg, "GET");
  ok((get.body.extraReadRoots || []).length === 0, "P1-B roots overlapping main root must be dropped", get.body.extraReadRoots);
  ok(get.body.counts.total === ctlGet.body.counts.total, "P1-B overlapping roots must not change counts", [get.body.counts, ctlGet.body.counts]);
  const h = reg.handlers.get("tools/pre-execute")?.[0];
  const decision = await h(
    { name: "write", arguments: { file_path: join(mainADir, "owned.md"), content: "x" }, agent: { session: sessionFor("sess-b", cwdA) } },
    async () => ({ kind: "allow" }),
  );
  ok(decision?.kind === "allow", "P1-B main-root write must stay allowed", decision);
}

// P1-C. 别名/junction 路径的直写必须按 canonical 目标判定（外部 deny、只读 deny）。
{
  const aliasParent = mkdtempSync(join(tmpdir(), "zcm-alias-"));
  cleanups.push(aliasParent);
  const extAlias = join(aliasParent, "ext-alias");
  if (linkDir(extRoot, extAlias)) {
    const { ctx, reg } = makeCtx();
    mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, extraReadRoots: [{ root: extRoot, cwd: cwdB }] });
    const rel = extBDir.slice(extRoot.length + 1);
    const h = reg.handlers.get("tools/pre-execute")?.[0];
    const decision = await h(
      { name: "write", arguments: { file_path: join(extAlias, rel, "zcode-b.md"), content: "x" }, agent: { session: sessionFor("sess-alias", cwdA) } },
      async () => ({ kind: "allow" }),
    );
    ok(decision?.kind === "deny", "P1-C alias write into external root must be denied", decision);

    const mainAlias = join(aliasParent, "main-alias");
    if (linkDir(mainRoot, mainAlias)) {
      const { ctx: ctx2, reg: reg2 } = makeCtx();
      mod.apply(ctx2, { memoriesRoot: mainRoot, enabled: true, writeEnabled: false });
      const h2 = reg2.handlers.get("tools/pre-execute")?.[0];
      const aliasFile = mainAlias + join(mainADir, "dsh-own.md").slice(mainRoot.length);
      const d2 = await h2(
        { name: "write", arguments: { file_path: aliasFile, content: "x" }, agent: { session: sessionFor("sess-alias2", cwdA) } },
        async () => ({ kind: "allow" }),
      );
      ok(d2?.kind === "deny", "P1-C alias write under writeEnabled=false must be denied", d2);
    }
  } else {
    console.log("skip: junction unavailable (P1-C)");
  }
}

// P1-D. fallbackCwd 精确名 + 主根近似标题：update/delete 必须拒绝，不得误伤主根。
{
  // 独立 cwd：避免与 memory_save 早先建出的 <slug>-<hash> 目录同哈希冲突（同哈希多目录时
  // findDirByHash 只取第一个有效目录，测试会被旧目录抢走）。
  const cwdF = join(mkdtempSync(join(tmpdir(), "zcm-extra-wsf-")), "projF");
  mkdirSync(cwdF, { recursive: true });
  cleanups.push(dirname(cwdF));
  seed(mainRoot, cwdF, "zcode-b", "ZCode B", "主根 fallback 库的精确名。");
  const nearFile = join(mainADir, "zcode-b-migration.md");
  const before = readFileSync(nearFile, "utf8");
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native", fallbackCwd: cwdF });
  const s = sessionFor("sess-fb-exact", cwdA);
  const ur = await reg.tools.find((t) => t.name === "memory_update").execute({ name: "zcode-b", body: "HIJACKED" }, { agent: { session: s } });
  ok(ur?.ok === false, "P1-D update of a fallback-only exact name must be rejected", ur);
  ok(existsSync(nearFile) && readFileSync(nearFile, "utf8") === before, "P1-D fallback guard must not touch the main-root near title");
  const dr = await reg.tools.find((t) => t.name === "memory_delete").execute({ name: "zcode-b" }, { agent: { session: s } });
  ok(dr?.ok === false, "P1-D delete of a fallback-only exact name must be rejected", dr);
  ok(existsSync(nearFile) && readFileSync(nearFile, "utf8") === before, "P1-D fallback guard must not archive the main-root near title");

  // 同一 cwd 的 fallback 只读标记（列表/状态/设置页）也在这里一并验证。
  const lr = await reg.tools.find((t) => t.name === "memory_list").execute({}, { agent: { session: s } });
  const fb = (lr.items || []).find((x) => x.name === "zcode-b");
  ok(fb && fb.readOnly === true, "P1-D fallback list entry must be readOnly:true", fb);
  const st = await reg.tools.find((t) => t.name === "memory_status").execute({}, { agent: { session: s } });
  const fbDir = join(mainRoot, "projects", `zcode-${hashFor(cwdF)}`, "memory");
  ok((st.dirs || []).some((d) => d.dir === fbDir && d.fallback === true && d.readOnly === true), "P1-D fallback status dir must be readOnly", st.dirs);
  const get = await call(reg, "GET");
  const item = (get.body.items || []).find((x) => x.slug === "zcode-b" && String(x.workspaceId) === `zcode-${hashFor(cwdF)}`);
  ok(item && item.readOnly === true, "P1-D fallback settings entry must be readOnly:true", item);
}

// P1-F. ex.cwd 必须按字面路径哈希查找（ZCode 就是字面哈希）；别名 junction 不能失联。
{
  const parent = mkdtempSync(join(tmpdir(), "zcm-fhash-"));
  const real = join(parent, "realproj");
  mkdirSync(real, { recursive: true });
  const alias = join(parent, "aliasproj");
  cleanups.push(parent);
  if (!linkDir(real, alias)) {
    console.log("skip: junction unavailable (P1-F)");
  } else {
    const ext3 = mkdtempSync(join(tmpdir(), "zcm-fhash-ext-"));
    cleanups.push(ext3);
    seedDirAt(join(ext3, "projects", `zcode-${hashFor(alias)}`, "memory"), "alias-mem", "AliasMem", "用字面别名路径哈希的库。");
    const { ctx, reg } = makeCtx();
    mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, promptStyle: "native", extraReadRoots: [{ root: ext3, cwd: alias }] });
    const idx = indexText(reg, sessionFor("sess-fhash", cwdA));
    ok(idx.includes("AliasMem"), "P1-F ex.cwd must hash the literal path (ZCode-compatible)", idx.slice(0, 600));
  }
}

// P2-F. 同一根配置两个 cwd：设置页按物理文件去重，counts 不翻倍。
{
  const one = makeCtx();
  mod.apply(one.ctx, { memoriesRoot: mainRoot, enabled: true, extraReadRoots: [{ root: extRoot, cwd: cwdA }] });
  const g1 = await call(one.reg, "GET");
  const two = makeCtx();
  mod.apply(two.ctx, { memoriesRoot: mainRoot, enabled: true, extraReadRoots: [{ root: extRoot, cwd: cwdA }, { root: extRoot, cwd: cwdB }] });
  const g2 = await call(two.reg, "GET");
  ok(g2.body.counts.total === g1.body.counts.total, "P2-F duplicate-root scan must dedupe physical files", [g2.body.counts, g1.body.counts]);
  const keys = (g2.body.items || []).map((x) => `${x.workspaceId}\u0000${x.rel}`);
  ok(new Set(keys).size === keys.length, "P2-F settings items must be unique", keys.length - new Set(keys).size);
}

// P2-G. read/recall 优先返回可写主根副本（fallback 只读标记已在 P1-D 验证）。
{
  const { ctx, reg } = makeCtx();
  mod.apply(ctx, { memoriesRoot: mainRoot, enabled: true, extraReadRoots: [{ root: extRoot, cwd: cwdB }] });
  const s = sessionFor("sess-prefer", cwdA);
  const rd = await reg.tools.find((t) => t.name === "memory_read").execute({ name: "mirror-mem" }, { agent: { session: s } });
  ok(rd?.hit === true && rd.matches?.[0]?.readOnly === false, "P2-G memory_read must prefer the writable main copy", rd.matches?.[0]);
  const rec = await reg.tools.find((t) => t.name === "memory_recall").execute({ query: "镜像正文 identical body", topK: 1 }, { agent: { session: s } });
  ok(rec?.matches?.[0]?.name === "mirror-mem" && rec.matches[0].readOnly === false, "P2-G recall topK=1 must fold to the writable main copy", rec.matches?.[0]);
}

for (const l of links) {
  try {
    unlinkSync(l);
  } catch {
    /* noop */
  }
}
for (const d of cleanups) {
  try {
    rmSync(d, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

if (fails.length) {
  console.error(`FAIL extra-read-roots (${fails.length})`);
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS extra-read-roots");
