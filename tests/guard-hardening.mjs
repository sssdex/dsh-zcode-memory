// 2026-12-07 审查修复的回归：
// - Windows 本机 UNC 别名（\\localhost\C$\... / \\?\C:\...）必须归一成盘符路径，
//   否则写守卫的 pathIsUnder 判不中、paths 为空时被放行；
// - memory_delete 必须和 update 一样拒绝穿 junction/symlink 的 rel（不能删根外文件）；
// - rel 的 ../ 守卫要指向真实存在的根外文件（不是靠“目标不存在”让 ok:false 成立）；
// - description 写侧/读侧都封顶 500，不能靠超长 description 灌上下文。
// 用法: node tests/guard-hardening.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir, networkInterfaces } from "node:os";
import { join } from "node:path";

const mod = await import(new URL("../index.js", import.meta.url).href);
const { canonicalPath, canonicalWritePath, normalizeLocalUncPath } = await import(new URL("../lib/base.mjs", import.meta.url).href);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};
const temps = [];
const mkTmp = (tag) => {
  const d = mkdtempSync(join(tmpdir(), `zcm-guard-${tag}-`));
  temps.push(d);
  return d;
};
const MEM = (name, body) => `---\nname: ${JSON.stringify(name)}\ndescription: "test"\nmetadata:\n  type: project\n---\n\n${body}\n`;

function boot(cfg = {}) {
  const root = mkTmp("root");
  const cwd = mkTmp("cwd");
  const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
  const ctx = {
    systemPrompt: { section: (o) => reg.sections.push(o), context: (o) => reg.contexts.push(o) },
    tools: { register: (d) => reg.tools.push(d), schemas: () => [{ name: "write" }, { name: "edit" }] },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    get: () => undefined,
    llm: { stream: async function* () {} },
  };
  const config = { memoriesRoot: root, enabled: true, writeEnabled: true, workspaceIdentity: "guard-identity", promptStyle: "plugin", ...cfg };
  mod.apply(ctx, config);
  const hash = createHash("sha256").update("guard-identity", "utf8").digest("hex").slice(0, 16);
  const dir = join(root, "projects", `project-${hash}`, "memory");
  const session = { header: { id: "sess-guard", cwd, createdAt: "2026-12-07T10:00:00.000Z" } };
  const exec = (extra = {}) => ({ agent: { session }, ...extra });
  const tool = (n) => reg.tools.find((t) => t.name === n);
  const emit = async (ev, ...args) => {
    const out = [];
    for (const fn of reg.handlers.get(ev) || []) out.push(await fn(...args));
    return out;
  };
  return { root, cwd, reg, dir, session, exec, tool, emit };
}

// ---------- 1. UNC 别名归一成盘符路径 ----------
if (process.platform === "win32") {
  const base = mkTmp("unc");
  const file = join(base, "probe.md");
  const drive = canonicalWritePath(file);
  const unc = `\\\\localhost\\${drive[0]}$\\${drive.slice(3)}`;
  check(normalizeLocalUncPath(unc).toLowerCase() === drive.toLowerCase(), "normalizeLocalUncPath: localhost 盘符共享", {
    unc,
    got: normalizeLocalUncPath(unc),
    want: drive,
  });
  check(canonicalWritePath(unc).toLowerCase() === drive.toLowerCase(), "canonicalWritePath: UNC 与盘符路径一致", {
    unc,
    got: canonicalWritePath(unc),
    want: drive,
  });
  const verbatim = `\\\\?\\${drive}`;
  check(canonicalWritePath(verbatim).toLowerCase() === drive.toLowerCase(), "\\\\?\\ 前缀归一", canonicalWritePath(verbatim));
  // 共享名后跟正斜杠也是合法写法（\\localhost\C$/mem/x）。
  const slashUnc = `\\\\localhost\\${drive[0]}$/${drive.slice(3).replace(/\\/g, "/")}`;
  check(canonicalWritePath(slashUnc).toLowerCase() === drive.toLowerCase(), "UNC 正斜杠变体归一", {
    slashUnc,
    got: canonicalWritePath(slashUnc),
  });
  // 设备路径不能被 \\?\ 规则剥成相对路径（会被 resolve 到 cwd）。
  const volume = "\\\\?\\Volume{abc}\\x.md";
  check(normalizeLocalUncPath(volume) === volume, "\\\\?\\Volume{...} 保持设备路径", normalizeLocalUncPath(volume));
  const globalRoot = "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\x.md";
  check(normalizeLocalUncPath(globalRoot) === globalRoot, "GLOBALROOT 保持设备路径", normalizeLocalUncPath(globalRoot));
  // 远程名不能被 host 第一段误判成本机（127.evil.com / localhost.evil.com）。
  for (const remote of ["\\\\127.evil.com\\C$\\x", "\\\\localhost.evil.com\\C$\\x"]) {
    check(normalizeLocalUncPath(remote) === remote, `远程主机保持 UNC：${remote}`, normalizeLocalUncPath(remote));
  }
  // 根写成 UNC 时 canonicalPath 也要归一（配置里的 memoriesRoot 别名）。
  const uncBase = `\\\\localhost\\${drive[0]}$\\${drive.slice(3)}`;
  const baseDir = drive.replace(/\\[^\\]+$/, "");
  check(canonicalPath(baseDir).toLowerCase() === canonicalPath(uncBase.replace(/\\[^\\]+$/, "")).toLowerCase(), "canonicalPath: 根目录 UNC 归一", {
    got: canonicalPath(uncBase),
  });
}

// ---------- 2. 关闭态：UNC 路径也必须被 pre-execute 拒绝 ----------
if (process.platform === "win32") {
  const b = boot({ enabled: false });
  mkdirSync(b.dir, { recursive: true });
  writeFileSync(join(b.dir, "x.md"), MEM("x", "x"));
  const target = canonicalWritePath(join(b.dir, "x.md"));
  const uncTarget = `\\\\localhost\\${target[0]}$\\${target.slice(3)}`;
  const decisions = await b.emit(
    "tools/pre-execute",
    { name: "write", arguments: JSON.stringify({ file_path: uncTarget }), agent: { session: b.session } },
    async () => ({ kind: "accept" }),
  );
  check(decisions.some((d) => d?.kind === "deny"), "关闭态：UNC 直写记忆必须被拒", decisions);
}

// ---------- 2b. LAN IP / writeEnabled / 子代理：未映射的 UNC 也要 fail-closed ----------
if (process.platform === "win32") {
  const mkUnc = (host, b) => {
    const target = canonicalWritePath(join(b.dir, "x.md"));
    return `\\\\${host}\\${target[0]}$\\${target.slice(3)}`;
  };
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((x) => x && x.family === "IPv4" && !x.internal)?.address;
  if (lan) {
    const b = boot({ enabled: false });
    mkdirSync(b.dir, { recursive: true });
    writeFileSync(join(b.dir, "x.md"), MEM("x", "x"));
    const decisions = await b.emit(
      "tools/pre-execute",
      { name: "write", arguments: JSON.stringify({ file_path: mkUnc(lan, b) }), agent: { session: b.session } },
      async () => ({ kind: "accept" }),
    );
    check(decisions.some((d) => d?.kind === "deny"), "关闭态：LAN IP UNC 直写必须被拒", decisions);
  } else {
    console.log("SKIP LAN IP UNC (没有非 internal IPv4)");
  }
  const bRo = boot({ writeEnabled: false });
  mkdirSync(bRo.dir, { recursive: true });
  writeFileSync(join(bRo.dir, "x.md"), MEM("x", "x"));
  const roDecisions = await bRo.emit(
    "tools/pre-execute",
    { name: "write", arguments: JSON.stringify({ file_path: mkUnc("localhost", bRo) }), agent: { session: bRo.session } },
    async () => ({ kind: "accept" }),
  );
  check(roDecisions.some((d) => d?.kind === "deny"), "writeEnabled=false：UNC 直写必须被拒", roDecisions);
  const bSub = boot();
  mkdirSync(bSub.dir, { recursive: true });
  writeFileSync(join(bSub.dir, "x.md"), MEM("x", "x"));
  const subSession = { ...bSub.session, header: { ...bSub.session.header, origin: "subagent" } };
  const subDecisions = await bSub.emit(
    "tools/pre-execute",
    { name: "write", arguments: JSON.stringify({ file_path: mkUnc("localhost", bSub) }), agent: { session: subSession } },
    async () => ({ kind: "accept" }),
  );
  check(subDecisions.some((d) => d?.kind === "deny"), "子代理：UNC 直写必须被拒", subDecisions);
}

// ---------- 3. memory_delete 拒绝穿 junction 的 rel ----------
{
  const b = boot();
  mkdirSync(b.dir, { recursive: true });
  const outside = mkTmp("outside");
  writeFileSync(join(outside, "evil.md"), MEM("evil", "OUTSIDE"));
  writeFileSync(join(b.dir, "MEMORY.md"), "- [evil](jump/evil.md) — x\n");
  let linked = false;
  try {
    symlinkSync(outside, join(b.dir, "jump"), "junction");
    linked = true;
  } catch {
    /* Windows 权限不足：跳过这一组 */
  }
  if (linked) {
    const r = await b.tool("memory_delete").execute({ name: "evil", rel: "jump/evil.md" }, b.exec());
    check(r?.ok === false, "delete 必须拒绝 junction 越界", r);
    check(existsSync(join(outside, "evil.md")), "根外文件必须保留", null);
  } else {
    console.log("SKIP junction delete (无法创建 junction)");
  }
}

// ---------- 4. rel 的 ../ 指向真实根外文件：拒绝且不改写 ----------
{
  const b = boot();
  mkdirSync(b.dir, { recursive: true });
  const escape = join(b.root, "escape.md");
  writeFileSync(escape, "ESCAPE-DO-NOT-TOUCH", "utf8");
  const before = readFileSync(escape);
  const r = await b.tool("memory_update").execute({ name: "escape", rel: "../../../escape.md", body: "PWNED" }, b.exec());
  check(r?.ok === false, "rel ../ 必须拒绝", r);
  check(readFileSync(escape).equals(before), "根外文件字节不变", null);
}

// ---------- 5. description 写侧/读侧封顶 ----------
{
  const b = boot();
  mkdirSync(b.dir, { recursive: true });
  const huge = "描".repeat(200000);
  const saved = await b.tool("memory_save").execute({ title: "长摘要", description: huge, body: "BODY" }, b.exec());
  check(saved?.ok === true, "超长 description 仍可保存", saved);
  if (saved?.file) {
    const text = readFileSync(saved.file, "utf8");
    const m = /^description: "(.*)"$/m.exec(text);
    check(!!m && m[1].length <= 500, "落盘 description 截断到 500", m?.[1]?.length);
  }
  const read = await b.tool("memory_read").execute({ name: "长摘要" }, b.exec());
  const desc = read?.matches?.[0]?.description;
  check(read?.hit === true && typeof desc === "string" && desc.length <= 500, "memory_read 的 description ≤500", desc?.length);
}

// ---------- 5b. 读侧 cap：绕过 memory_save 直接落盘的超长 description ----------
{
  const b = boot();
  mkdirSync(b.dir, { recursive: true });
  writeFileSync(
    join(b.dir, "legacy-long.md"),
    `---\nname: "legacy-long"\ndescription: "${"描".repeat(200000)}"\nmetadata:\n  type: project\n---\n\nBODY\n`,
    "utf8",
  );
  writeFileSync(join(b.dir, "MEMORY.md"), "- [legacy-long](legacy-long.md) — hook\n", "utf8");
  const rd = await b.tool("memory_read").execute({ name: "legacy-long" }, b.exec());
  check(rd?.hit === true && rd?.matches?.[0]?.description?.length <= 500, "读侧 cap：memory_read ≤500", rd?.matches?.[0]?.description?.length);
  const rc = await b.tool("memory_recall").execute({ query: "legacy-long" }, b.exec());
  check(rc?.matches?.[0]?.description?.length <= 500, "读侧 cap：memory_recall ≤500", rc?.matches?.[0]?.description?.length);
}

// ---------- 6. update 省略 description 时也要截断旧超长值 ----------
{
  const b = boot();
  mkdirSync(b.dir, { recursive: true });
  const file = join(b.dir, "legacy.md");
  writeFileSync(
    file,
    `---\nname: "legacy"\ndescription: "${"描".repeat(2000)}"\nmetadata:\n  type: project\n---\n\nOLD\n`,
    "utf8",
  );
  writeFileSync(join(b.dir, "MEMORY.md"), "- [legacy](legacy.md) — hook\n", "utf8");
  const r = await b.tool("memory_update").execute({ name: "legacy", body: "NEW" }, b.exec());
  check(r?.ok === true, "update 省略 description 成功", r);
  const m = /^description: "(.*)"$/m.exec(readFileSync(file, "utf8"));
  check(!!m && m[1].length <= 500, "省略 description 时旧超长值也截断", m?.[1]?.length);
}

for (const d of temps) {
  try {
    rmSync(d, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

if (fails.length) {
  console.error("FAIL guard-hardening");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS guard-hardening");
