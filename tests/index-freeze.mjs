// v1.3.0 索引冻结（indexRefresh）：
//   - 默认 session：同一会话内，外部/后台写 MEMORY.md 不再改变注入段（快照不重发）；
//   - 但 memory_save/update/delete 成功、surface.contentGeneration 变号（compaction）、
//     换会话都必须让下一次求值重读——否则模型看不到自己刚存的条目、压缩后索引永久 stale；
//   - indexRefresh:"change" 回到 v1.2.1 的行为（每次文件变化都重读）；
//   - 取不到 sessionId 时不冻结（不能用一个空 key 让两个会话串文本）。
// 用法: node index-freeze.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 400)}` : ""));
};

const temps = [];
const mkTmp = (tag) => {
  const d = mkdtempSync(join(tmpdir(), `zcm-freeze-${tag}-`));
  temps.push(d);
  return d;
};

// 每个 case 一套独立的 ctx/registry，避免冻结缓存跨 case 串（apply 多实例）。
async function boot(cfg = {}) {
  const root = mkTmp("root");
  const cwd = mkTmp("cwd");
  const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
  const ctx = {
    systemPrompt: { section: (o) => reg.sections.push(o), context: (o) => reg.contexts.push(o) },
    tools: { register: (d) => reg.tools.push(d), schemas: () => [{ name: "write" }] },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  // apply 拿到的是同一个可变对象：DSH 热更配置就是原地改它，测试要能复现。
  const config = { memoriesRoot: root, enabled: true, promptStyle: "native", ...cfg };
  mod.apply(ctx, config);
  const mem = reg.contexts.find((c) => c.name === "zcode-memory");
  if (!mem) {
    console.log("FAIL: zcode-memory context not registered");
    process.exit(1);
  }
  const tool = (name) => reg.tools.find((t) => t.name === name);
  const projectDir = () => {
    const p = join(root, "projects");
    return join(p, readdirSync(p)[0], "memory");
  };
  // 模拟「外部进程 / autoExtract」直接写库：不经过本插件的工具，所以不该 bump 冻结。
  const writeDirect = (slug, title) => {
    const dir = projectDir();
    writeFileSync(join(dir, `${slug}.md`), `---\nname: ${slug}\ndescription: ${title}\n---\n\n${title} body\n`, "utf8");
    writeFileSync(join(dir, "MEMORY.md"), `- [${title}](${slug}.md) — ${title}\n`, { flag: "a" });
  };
  return { root, cwd, reg, mem, tool, writeDirect, projectDir, config };
}

const newSession = (cwd, id = `sess-${Math.random().toString(36).slice(2)}`, gen = 1) => ({
  header: { id, cwd, createdAt: "2026-12-06T10:00:00.000Z" },
  surface: { contentGeneration: gen },
});
const textOf = (b, session) => String(b.mem.text({ agent: { session } }));

// ---------- 1. 默认冻结：后台写不影响注入段 ----------
{
  const b = await boot();
  const s = newSession(b.cwd);
  const save = b.tool("memory_save");
  const r1 = await save.execute({ title: "MemoA", description: "a", body: "a body", scope: "project" }, { agent: { session: s } });
  check(r1?.ok, "seed save ok", r1);
  const first = textOf(b, s);
  check(first.includes("MemoA"), "index shows the saved memory", first.length);

  b.writeDirect("memo-external", "ExternalWrite");
  const afterExternal = textOf(b, s);
  check(afterExternal === first, "background/external write must not change a frozen index", {
    lenBefore: first.length,
    lenAfter: afterExternal.length,
  });

  // 工具写必须立刻可见（规则里「保存前先查索引去重」依赖它）。
  const r2 = await save.execute({ title: "MemoB", description: "b", body: "b body", scope: "project" }, { agent: { session: s } });
  check(r2?.ok, "second save ok", r2);
  const afterTool = textOf(b, s);
  check(afterTool !== first, "tool save must reseed the frozen index", afterTool.length);
  check(afterTool.includes("MemoB"), "tool save shows up immediately", afterTool.length);

  // compaction：contentGeneration 变号 → reseed，外部写的条目随之可见。
  const s2 = { ...s, surface: { contentGeneration: 2 } };
  const afterGen = textOf(b, s2);
  check(afterGen.includes("ExternalWrite"), "contentGeneration change reseeds the index", afterGen.length);
  check(afterGen.includes("MemoB"), "reseed keeps the tool-saved entry", afterGen.length);

  // 新会话：当然是新文本。
  const other = textOf(b, newSession(b.cwd));
  check(other.includes("ExternalWrite") && other.includes("MemoB"), "new session rebuilds from disk", other.length);

  // delete 也是写：要立刻从索引消失。
  const del = b.tool("memory_delete");
  const r3 = await del.execute({ name: "MemoB", scope: "project" }, { agent: { session: s } });
  check(r3?.ok, "delete ok", r3);
  check(!textOf(b, s).includes("MemoB"), "delete must reseed the frozen index", textOf(b, s).length);
}

// ---------- 2. indexRefresh:"change"：保持 v1.2.1 行为 ----------
{
  const b = await boot({ indexRefresh: "change" });
  const s = newSession(b.cwd);
  const r1 = await b.tool("memory_save").execute(
    { title: "LiveA", description: "a", body: "a body", scope: "project" },
    { agent: { session: s } },
  );
  check(r1?.ok, "change-mode seed save ok", r1);
  const first = textOf(b, s);
  b.writeDirect("memo-live", "LiveB");
  const after = textOf(b, s);
  check(after !== first, "change mode must re-read after any file change", { lenBefore: first.length, lenAfter: after.length });
  check(after.includes("LiveB"), "change mode shows external writes", after.length);
}

// ---------- 3. 没有 sessionId：不冻结（每次重读） ----------
{
  const b = await boot();
  const bare = { header: { cwd: b.cwd, createdAt: "2026-12-06T10:00:00.000Z" } };
  const save = b.tool("memory_save");
  const r1 = await save.execute({ title: "BareA", description: "a", body: "a body", scope: "project" }, { agent: { session: bare } });
  check(r1?.ok, "bare save ok", r1);
  const first = textOf(b, bare);
  b.writeDirect("memo-bare", "BareB");
  const after = textOf(b, bare);
  check(after !== first, "no session id → no freeze (must see the new file)", { lenBefore: first.length, lenAfter: after.length });
}

// ---------- 4. 配置热更必须 reseed（冻结不能把旧配置焊死） ----------
{
  const b = await boot();
  const s = newSession(b.cwd);
  const r1 = await b.tool("memory_save").execute(
    { title: "CfgA", description: "a", body: "a body", scope: "project" },
    { agent: { session: s } },
  );
  check(r1?.ok, "hot-reload seed save ok", r1);
  const before = textOf(b, s);
  check(/\[CfgA\]\(cfga\.md\)/.test(before), "native index keeps markdown links by default", before.slice(0, 300));
  // DSH 热更就是原地改 config 对象；keepIndexLinks 会改变索引渲染。
  b.config.keepIndexLinks = false;
  const after = textOf(b, s);
  check(after !== before, "config hot-reload must reseed a frozen index", { lenBefore: before.length, lenAfter: after.length });
  check(!/\[CfgA\]\(cfga\.md\)/.test(after), "hot-reloaded rendering takes effect", after.slice(0, 300));
}

// ---------- 5. 模型绕过 memory_save 直写记忆文件：post-execute 必须让索引重读 ----------
{
  const b = await boot();
  const s = newSession(b.cwd);
  const r1 = await b.tool("memory_save").execute(
    { title: "DirectSeed", description: "a", body: "a body", scope: "project" },
    { agent: { session: s } },
  );
  check(r1?.ok, "direct-write seed save ok", r1);
  const before = textOf(b, s);
  // 模型用 write 新建一条记忆 + 改 MEMORY.md（两次工具调用，这里直接落盘再补 hook）。
  b.writeDirect("memo-direct", "DirectFact");
  check(textOf(b, s) === before, "direct write alone must not reseed (still frozen)", textOf(b, s).length);
  const hookPayload = {
    name: "write",
    arguments: JSON.stringify({ file_path: join(b.projectDir(), "memo-direct.md") }),
    agent: { session: s },
  };
  const post = b.reg.handlers.get("tools/post-execute") || [];
  check(post.length > 0, "post-execute hook missing");
  for (const fn of post) await fn(hookPayload, { kind: "accept", value: { status: "completed", path: join(b.projectDir(), "memo-direct.md") } }, async () => ({ kind: "accept" }));
  const after = textOf(b, s);
  check(after !== before, "direct write through post-execute must reseed", { lenBefore: before.length, lenAfter: after.length });
  check(after.includes("DirectFact"), "directly written memory becomes visible", after.length);

  // 记忆根之外的 .md 直写不该触发重读（否则每次写文档都白 reseed 一次）。
  const outside = join(b.cwd, "scratch.md");
  writeFileSync(outside, "# scratch\n");
  const frozen = textOf(b, s);
  for (const fn of post) await fn(
    { name: "write", arguments: JSON.stringify({ file_path: outside }), agent: { session: s } },
    { kind: "accept", value: { status: "completed", path: outside } },
    async () => ({ kind: "accept" }),
  );
  check(textOf(b, s) === frozen, "writes outside memoriesRoot must not reseed", textOf(b, s).length);
}

// ---------- 6. 子代理仍然不注入 ----------
{
  const b = await boot();
  const sub = { header: { id: "sess-sub", cwd: b.cwd, createdAt: "2026-12-06T10:00:00.000Z", origin: "subagent" } };
  check(textOf(b, sub) === "", "subagent gets no index", textOf(b, sub).length);
}

// ---------- 7. epoch 表淘汰后不能再命中旧冻结文本 ----------
// 旧实现按「每会话写次数」计数；32 个 sid 淘汰后重新从 0 计数，会与旧 freeze 的 epoch
// 碰巧相等 → 写记忆后仍返回旧索引。改成全局单调序号后必须 reseed。
{
  const b = await boot();
  const save = b.tool("memory_save");
  const a = newSession(b.cwd, "sess-epoch-A");
  await save.execute({ title: "EpochA1", description: "a", body: "a" }, { agent: { session: a } });
  check(textOf(b, a).includes("EpochA1"), "epoch: A first save visible", textOf(b, a).length);
  for (let i = 0; i < 33; i++) {
    const s = newSession(b.cwd, `sess-epoch-flood-${i}`);
    await save.execute({ title: `Flood${i}`, description: "f", body: "f" }, { agent: { session: s } });
  }
  await save.execute({ title: "EpochA2", description: "a2", body: "a2" }, { agent: { session: a } });
  const after = textOf(b, a);
  check(after.includes("EpochA2"), "epoch eviction must not serve the old frozen index", after.includes("EpochA1"));
}

// ---------- 8. agent memory 直写也必须刷新（它不在主 memoriesRoot 下） ----------
{
  const store = mkTmp("am-store");
  const b = await boot({
    agentMemoryEnabled: true,
    agentMemoryScope: "user",
    agentMemoryName: "probe",
    agentMemoryStorageRoot: store,
  });
  const s = newSession(b.cwd);
  const before = textOf(b, s);
  check(before.includes("## MEMORY.md"), "agent memory index injected", before.slice(0, 200));
  const amDir = join(store, "agent-memory", "probe");
  mkdirSync(amDir, { recursive: true });
  writeFileSync(join(amDir, "new.md"), "---\nname: new-agent-mem\ndescription: New Agent Mem\n---\n\nAGENT-BODY\n", "utf8");
  writeFileSync(join(amDir, "MEMORY.md"), "- [New Agent Mem](new.md) — agent 直写\n", "utf8");
  const post = b.reg.handlers.get("tools/post-execute") || [];
  check(post.length > 0, "agent memory post-execute hook missing");
  for (const fn of post) {
    await fn(
      { name: "write", arguments: JSON.stringify({ file_path: join(amDir, "new.md") }), agent: { session: s } },
      { kind: "accept", value: { status: "completed", path: join(amDir, "new.md") } },
      async () => ({ kind: "accept" }),
    );
  }
  const after = textOf(b, s);
  check(after.includes("New Agent Mem"), "agent memory direct write must reseed", { before: before.length, after: after.length });
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
if (!fails.length) {
  for (const d of temps) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}
process.exit(fails.length ? 1 : 0);
