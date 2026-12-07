// E（v0.11）敏感段守卫：对齐 zcode.cjs 的 T5a/x5a/k5a。
// memory_update/delete 的 rel、抽取目标、直写守卫、补戳、reindex 都不得把
// .git/hooks/node_modules/.zcode/skills 等段下的 .md 当记忆。
// 用法: node sensitive-path.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};

const MEM = (name, body) =>
  `---\nname: ${JSON.stringify(name)}\ndescription: "test"\nmetadata:\n  type: project\n---\n\n${body}\n`;

const root = mkdtempSync(join(tmpdir(), "zcm-sens-"));
const cwd = mkdtempSync(join(tmpdir(), "zcm-senscwd-"));
const hash = createHash("sha256").update("sens-identity", "utf8").digest("hex").slice(0, 16);
const dir = join(root, "projects", `project-${hash}`, "memory");
mkdirSync(join(dir, "sub"), { recursive: true });
writeFileSync(join(dir, "MEMORY.md"), "- [Allowed](sub/x.md) — ok\n");
writeFileSync(join(dir, "sub", "x.md"), MEM("allowed", "合法子目录里的记忆。"));
for (const seg of [
  "hooks", ".git", "node_modules", ".zcode", "skills", "commands", "agents",
  ".cargo", ".yarn", "config", "head", ".husky", ".githooks", ".vscode", ".idea",
  "objects", "refs", ".claude", ".devcontainer", ".mvn",
]) {
  mkdirSync(join(dir, seg), { recursive: true });
  writeFileSync(join(dir, seg, "x.md"), MEM("trap", `陷阱段 ${seg} 里的文件。`));
}
// 嵌套敏感段：sub/config/x.md 也不能被当成记忆。
mkdirSync(join(dir, "sub", "config"), { recursive: true });
writeFileSync(join(dir, "sub", "config", "x.md"), MEM("nested-trap", "嵌套敏感段里的文件。"));

const reg = { sections: [], tools: [], commands: [], handlers: new Map() };
const ctx = {
  systemPrompt: { section: (o) => reg.sections.push(o), context: () => {} },
  tools: { register: (d) => reg.tools.push(d) },
  commands: { register: (c) => reg.commands.push(c) },
  on: (ev, fn) => {
    if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
    reg.handlers.get(ev).push(fn);
  },
  llm: { stream: async function* () {} },
};
const cfg = { memoriesRoot: root, enabled: true, workspaceIdentity: "sens-identity", promptStyle: "native" };
mod.apply(ctx, cfg);

const emit = async (ev, ...args) => {
  const out = [];
  for (const fn of reg.handlers.get(ev) || []) out.push(await fn(...args));
  return out;
};
const tool = (n) => reg.tools.find((t) => t.name === n);
const exec = (extra = {}) => ({ agent: { session: { header: { id: "sess-sens", cwd } } }, ...extra });

try {
  // 1. rel 守卫：合法子目录允许，所有敏感段拒绝（含 bidi/尾点/冒号前缀变体）。
  const update = tool("memory_update");
  check(!!update, "memory_update missing");
  const del = tool("memory_delete");
  const allowed = await update.execute({ name: "allowed", rel: "sub/x.md", body: "合法更新。" }, exec());
  check(allowed.ok === true, "allowed sub/x.md must update", allowed);

  const refuse = [
    ".git/x.md",
    "hooks/x.md",
    "node_modules/x.md",
    ".zcode/x.md",
    "skills/x.md",
    "commands/x.md",
    "agents/x.md",
    ".cargo/x.md",
    ".yarn/x.md",
    "config/x.md",
    "head/x.md",
    ".husky/x.md",
    ".githooks/x.md",
    ".vscode/x.md",
    ".idea/x.md",
    "objects/x.md",
    "refs/x.md",
    ".claude/x.md",
    ".devcontainer/x.md",
    ".mvn/x.md",
    "sub/config/x.md",
    "sub/hooks/x.md",
    "skills\u200b/x.md",
    "skills\u200e/x.md",
    ".git./x.md",
    "skills:stream/x.md",
    ".GiT/x.md",
    process.platform === "win32" ? "C:/x.md" : "/etc/x.md",
    "../escape.md",
    "sub/../x.md",
  ];
  for (const rel of refuse) {
    const r = await update.execute({ name: "any", rel, body: "不该写进去。" }, exec());
    check(r.ok === false, `update must refuse rel=${JSON.stringify(rel)}`, r);
    check(/敏感段|绝对路径|不能包含/.test(String(r.message)), `refusal reason for=${JSON.stringify(rel)}`, r.message);
    const d = await del.execute({ name: "any", rel }, exec());
    check(d.ok === false, `delete must refuse rel=${JSON.stringify(rel)}`, d);
  }
  // 合法子目录没被误伤
  check(readFileSync(join(dir, "sub", "x.md"), "utf8").includes("合法更新"), "allowed file not updated");

  // 读侧一致性：敏感段里的既有文件不能「可读可列出、却改不了删不了」。
  // walkMd 已跳过敏感目录，所以 memory_read/list/recall 都看不到它们。
  for (const nm of ["trap", "nested-trap"]) {
    const rd = await tool("memory_read").execute({ name: nm, scope: "project" }, exec());
    check(rd.hit === false, `memory_read must not surface sensitive "${nm}"`, rd);
  }
  const listed = await tool("memory_list").execute({ scope: "project" }, exec());
  check(!JSON.stringify(listed).includes("陷阱段"), "memory_list must not surface sensitive entries", listed);

  // 2. 直写守卫：主代理 Write 到 hooks/x.md 被拒绝（不是跳过补戳，而是拒绝写）。
  const [deny] = await emit(
    "tools/pre-execute",
    { name: "write", arguments: JSON.stringify({ file_path: join(dir, "hooks", "x.md") }), agent: { session: { header: { cwd } } } },
    async () => ({ kind: "accept" }),
  );
  check(deny?.kind === "deny", "write guard must deny hooks/x.md", deny);
  check(/敏感段/.test(String(deny?.reason)), "deny reason mentions segment", deny);
  const [allowWrite] = await emit(
    "tools/pre-execute",
    { name: "write", arguments: JSON.stringify({ file_path: join(dir, "sub", "x.md") }), agent: { session: { header: { cwd } } } },
    async () => ({ kind: "accept" }),
  );
  check(allowWrite?.kind === "accept", "normal memory path must pass", allowWrite);

  // 3. 补戳：敏感段文件不被盖章，正常文件照常补。
  const trap = join(dir, "node_modules", "x.md");
  // 旧版本测试在上面的 delete 循环里可能已经把夹具删掉：重新放回去再测。
  writeFileSync(trap, MEM("trap", "陷阱段 node_modules 里的文件。"));
  check(!readFileSync(trap, "utf8").includes("node_type"), "trap fixture should lack node_type");
  const legit = join(dir, "sub", "stamp-me.md");
  writeFileSync(legit, MEM("stamp-me", "待补戳。"));
  const [res] = await emit(
    "tools/post-execute",
    { name: "write", arguments: JSON.stringify({ file_path: trap }), agent: { session: { header: { id: "sess-sens", cwd } } } },
    { kind: "accept", value: { status: "completed", path: trap } },
    async () => ({ kind: "accept" }),
  );
  check(res?.kind === "accept", "post-execute passthrough");
  check(!readFileSync(trap, "utf8").includes("originSessionId"), "sensitive file must not be stamped");
  await emit(
    "tools/post-execute",
    { name: "write", arguments: JSON.stringify({ file_path: legit }), agent: { session: { header: { id: "sess-sens", cwd } } } },
    { kind: "accept", value: { status: "completed", path: legit } },
    async () => ({ kind: "accept" }),
  );
  check(readFileSync(legit, "utf8").includes("originSessionId"), "legit file must be stamped");

  // 4. reindex：敏感段里的 .md 不补索引行。
  const reindex = tool("memory_reindex");
  check(!!reindex, "memory_reindex missing");
  const r = await reindex.execute({ scope: "project", dryRun: true }, exec());
  const addedRels = (r.added || []).map((x) => x.rel);
  check(!addedRels.some((x) => /(^|\/)(hooks|node_modules|skills|agents|commands|\.git|\.zcode|config|head)\//.test(String(x))), "reindex added sensitive file", addedRels);
  check(String(r.message || "").length > 0, "reindex message");

  // 5. 抽取落盘：目标只存在于 hooks/ 时按「找不到」跳过，不归档/不改写。
  mkdirSync(join(dir, "hooks"), { recursive: true });
  writeFileSync(join(dir, "hooks", "x.md"), MEM("trap-hook", "陷阱段 hooks 里的文件。"));
  const before = readFileSync(join(dir, "hooks", "x.md"), "utf8");
  const calls = [];
  ctx.llm.stream = async function* (opts) {
    calls.push(opts);
    yield { type: "text-delta", text: JSON.stringify({ writes: [{ op: "update", target: "trap", body: "被污染。" }] }) };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const session = { header: { id: "sess-extract", cwd, createdAt: "2026-12-05T12:00:00.000Z" } };
  let ran = false;
  const agent = {
    session,
    status: "idle",
    inbox: { nextTurn: [], nextStep: [] },
    model: { current: () => ({ provider: "mock", model: "mock-1" }) },
    whenIdle: () => Promise.resolve(),
    runMaintenance: async (fn) => {
      ran = true;
      return fn(new AbortController().signal);
    },
  };
  await emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  await emit("session/event", session, {
    type: "user/message",
    seq: 2,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "请记住：这个项目的发布命令是 pnpm release，产物在 dist 目录里。" }] },
  });
  await emit("session/event", session, {
    type: "assistant/message",
    seq: 3,
    data: { turn: 1, message: { content: [{ type: "text", text: "好的，发布命令是 pnpm release，产物在 dist。" }] } },
  });
  await emit("agent/turn-stopping", { agent, turn: 1 });
  for (let i = 0; i < 100 && !ran; i++) await new Promise((r) => setTimeout(r, 20));
  for (let i = 0; i < 100; i++) {
    if (!ran) break;
    const stFile = join(root, "_extract-state.json");
    if (existsSync(stFile)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  check(ran, "extraction maintenance not started");
  check(calls.length >= 1, "mock llm not called");
  check(readFileSync(join(dir, "hooks", "x.md"), "utf8") === before, "sensitive target must not be modified by extraction");
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

if (fails.length) {
  console.error("FAIL sensitive-path");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS sensitive-path");
