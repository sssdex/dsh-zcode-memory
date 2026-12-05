// N3 沙箱授权生命周期：同 session 只注册一次、配置换根撤旧授新、关插件/关写入撤权、
// 插件卸载撤销全部授权、sandboxPolicy 缺失静默。
// 用法: node sandbox-grants.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const root1 = mkdtempSync(join(tmpdir(), "zcm-grant1-"));
const root2 = mkdtempSync(join(tmpdir(), "zcm-grant2-"));
const log = [];
const cleanups = [];
const policy = {
  registerWritableRoot(session, dir) {
    log.push(`grant ${dir}`);
    return () => log.push(`dispose ${dir}`);
  },
};

const handlers = new Map();
const reg = { sections: [], contexts: [], tools: [], commands: [], handlers };
const ctx = {
  systemPrompt: { section: () => {}, context: () => {} },
  tools: { register: () => {} },
  commands: { register: () => {} },
  get: (name) => {
    if (name === "sandboxPolicy") return policy;
    if (name === "agents") return undefined;
    return undefined;
  },
  effect: (fn) => {
    const d = fn();
    cleanups.push(d);
    return d;
  },
  on: (ev, fn) => {
    if (!handlers.has(ev)) handlers.set(ev, []);
    handlers.get(ev).push(fn);
  },
  llm: { stream: async function* () {} },
};
const cfg = { memoriesRoot: root1, enabled: true, writeEnabled: true, grantScope: "root" };
mod.apply(ctx, cfg);

const emit = (ev, ...args) => { for (const fn of handlers.get(ev) || []) fn(...args); };
const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};
const session = { header: { id: "sess-grant", cwd: process.cwd() }, origin: "user", delegationDepth: 0 };
const agent = { session, status: "idle", inbox: { nextTurn: [], nextStep: [] } };

// 1. created 注册；status 幂等。
emit("agent/created", { agent, source: "fresh" });
emit("agent/status", { agent, status: "running" });
emit("agent/status", { agent, status: "idle" });
check(log.length === 1 && log[0].startsWith("grant"), "one grant per session", log);

// 2. 改 memoriesRoot：撤旧根、授新根。
cfg.memoriesRoot = root2;
emit("agent/status", { agent, status: "running" });
check(log.length === 3 && log[1] === `dispose ${root1}` && log[2] === `grant ${root2}`, "root change revokes old and grants new", log);

// 3. enabled=false：撤权且不再授。
cfg.enabled = false;
emit("agent/status", { agent, status: "idle" });
check(log.length === 4 && log[3] === `dispose ${root2}`, "disabling plugin revokes grant", log);
emit("agent/status", { agent, status: "running" });
check(log.length === 4, "disabled plugin does not grant", log);

// 4. writeEnabled=false：同样不授。
cfg.enabled = true;
cfg.writeEnabled = false;
emit("agent/status", { agent, status: "idle" });
check(log.length === 4, "writeEnabled=false does not grant", log);

// 5. 重新打开：恢复授权。
cfg.writeEnabled = true;
emit("agent/status", { agent, status: "running" });
check(log.length === 5 && log[4] === `grant ${root2}`, "re-enabled session gets grant again", log);

// 6. 插件卸载：effect 清理必须撤销仍持有的授权。
check(cleanups.length === 1, "one plugin cleanup registered", cleanups.length);
for (const fn of cleanups) fn();
check(log[log.length - 1] === `dispose ${root2}`, "plugin unload disposes live grants", log);

// 7. sandboxPolicy 缺失：apply 与事件都不抛。
{
  const h2 = new Map();
  const ctx2 = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: () => {} },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!h2.has(ev)) h2.set(ev, []);
      h2.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  let threw = false;
  try {
    mod.apply(ctx2, { memoriesRoot: root1, enabled: true });
    for (const fn of h2.get("agent/created") || []) fn({ agent, source: "fresh" });
    for (const fn of h2.get("agent/status") || []) fn({ agent, status: "idle" });
  } catch {
    threw = true;
  }
  check(!threw, "missing sandboxPolicy must be silent");
}

// 8. C（v0.11）：agent memory 的多目录授权、scope 切换、关开关、卸载撤权。
//    以及 restricted preset（没有 Write/Edit）时不再注入「用 Write 直接写」的提示。
{
  const tempCwd = mkdtempSync(join(tmpdir(), "zcm-agentcwd-"));
  const userStore = mkdtempSync(join(tmpdir(), "zcm-agentstore-"));
  const log3 = [];
  const policy3 = {
    registerWritableRoot(_session, dir) {
      log3.push(`grant ${dir}`);
      return () => log3.push(`dispose ${dir}`);
    },
  };
  const h3 = new Map();
  let promptText = null;
  let rulesText = null;
  let schemas = [];
  const reg3 = { tools: [], handlers: h3 };
  const ctx3 = {
    systemPrompt: {
      // G9：规则在 section（zcode-memory-rules），索引在 context；断言看两段合并文本。
      section: (o) => {
        if (o.name === "zcode-memory-rules") rulesText = o;
      },
      context: (o) => {
        if (o.name === "zcode-memory") promptText = o;
      },
    },
    tools: {
      register: (d) => reg3.tools.push(d),
      schemas: () => schemas,
    },
    commands: { register: () => {} },
    get: (name) => (name === "sandboxPolicy" ? policy3 : undefined),
    effect: (fn) => fn(),
    on: (ev, fn) => {
      if (!h3.has(ev)) h3.set(ev, []);
      h3.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  const cfg3 = {
    memoriesRoot: root1,
    enabled: true,
    writeEnabled: true,
    promptStyle: "native",
    grantScope: "root",
    agentMemoryEnabled: true,
    agentMemoryScope: "user",
    agentMemoryStorageRoot: userStore,
    agentMemoryName: "tester",
  };
  mod.apply(ctx3, cfg3);
  const emit3 = (ev, ...args) => {
    for (const fn of h3.get(ev) || []) fn(...args);
  };
  const session3 = { header: { id: "sess-agent", cwd: tempCwd }, origin: "user", delegationDepth: 0 };
  const agent3 = { session: session3, status: "idle", inbox: { nextTurn: [], nextStep: [] } };
  const userAgentDir = join(userStore, "agent-memory", "tester");

  emit3("agent/created", { agent: agent3, source: "fresh" });
  check(
    log3.length === 2 && log3[0] === `grant ${root1}` && log3[1] === `grant ${userAgentDir}`,
    "agent memory user scope grants memoriesRoot + user root",
    log3,
  );
  emit3("agent/status", { agent: agent3, status: "idle" });
  check(log3.length === 2, "status is idempotent for multi-dir grants", log3);

  // 换 scope：旧两个目录全部撤权，再授 memoriesRoot + project 根。
  cfg3.agentMemoryScope = "local";
  const localAgentDir = join(tempCwd, ".zcode", "agent-memory-local", "tester");
  emit3("agent/status", { agent: agent3, status: "running" });
  check(
    log3.length === 6 &&
      log3[2] === `dispose ${root1}` &&
      log3[3] === `dispose ${userAgentDir}` &&
      log3[4] === `grant ${root1}` &&
      log3[5] === `grant ${localAgentDir}`,
    "scope switch revokes both old dirs and grants new pair",
    log3,
  );

  // 关 agent memory：撤掉两个目录，只重授 memoriesRoot（旧的 memoriesRoot 授权不强求复用）。
  cfg3.agentMemoryEnabled = false;
  emit3("agent/status", { agent: agent3, status: "running" });
  check(
    log3.length === 9 &&
      log3[6] === `dispose ${root1}` &&
      log3[7] === `dispose ${localAgentDir}` &&
      log3[8] === `grant ${root1}`,
    "disabling agent memory keeps only the memoriesRoot grant",
    log3,
  );

  // 工具可达性：没有 Write/Edit 时注入只读说明，而不是「用 Write 直接写」。
  // 注意：上面刚把 agentMemoryEnabled 关掉，这里重新打开（授权已单独验过）。
  cfg3.agentMemoryEnabled = true;
  cfg3.agentMemoryScope = "user";
  schemas = [{ name: "read" }, { name: "glob" }, { name: "grep" }];
  const full = (arg) => `${String(rulesText?.text(arg) ?? "")}\n\n${String(promptText?.text(arg) ?? "")}`;
  const ro = full({ agent: { session: session3 } });
  // 只看 agent memory 段：主 Memory 段的 native header 仍含 Write 指引（本轮不改它）。
  const roStart = ro.indexOf("# Persistent Agent Memory");
  const roEnd = ro.indexOf("\n# Memory\n", roStart);
  const agentPart = ro.slice(roStart, roEnd > roStart ? roEnd : undefined);
  check(/has no Write\/Edit tool/.test(agentPart), "restricted preset should get read-only agent memory note", agentPart.slice(0, 300));
  check(!/write to it directly with the Write tool/i.test(agentPart), "restricted preset must not be told to use Write", agentPart.slice(0, 300));
  // native Memory 段同样要降级：整段文本里不应再出现「用 Write 直接写」。
  check(!/write to it directly with the Write tool/i.test(ro), "restricted preset: native Memory header must degrade too", ro.slice(0, 300));
  check(/no Write\/Edit tool is available/.test(ro), "restricted preset: native header should say no write tool");

  schemas = [{ name: "read" }, { name: "write" }, { name: "edit" }];
  const rw = full({ agent: { session: { header: { ...session3.header, id: "sess-agent-2" } } } });
  // 同一 cwd/preset 的 200ms memo 可能命中：等一会儿再取，确保按新 schemas 重建。
  await new Promise((r) => setTimeout(r, 250));
  const rw2 = full({ agent: { session: { header: { ...session3.header, id: "sess-agent-2" } } } });
  check(/write to it directly with the Write tool/i.test(rw2), "write-capable preset keeps write guidance", rw2.slice(0, 200));
  check(rw.length > 0, "writable prompt built");

  try {
    rmSync(tempCwd, { recursive: true, force: true });
    rmSync(userStore, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

// 9. 多目录授权「部分失败」后，下一次 agent 事件必须重试失败的那个目录
//    （v0.11 第一版会把请求 key 记成已完成，失败目录整个会话都不补授）。
{
  const failCwd = mkdtempSync(join(tmpdir(), "zcm-failcwd-"));
  const store = mkdtempSync(join(tmpdir(), "zcm-failstore-"));
  const log9 = [];
  const policy9 = {
    registerWritableRoot(_s, dir) {
      if (dir.includes("agent-memory") && !policy9.recovered) {
        policy9.recovered = false;
        throw new Error("ACL transient failure");
      }
      log9.push(`grant ${dir}`);
      return () => log9.push(`dispose ${dir}`);
    },
    recovered: false,
  };
  const h9 = new Map();
  const ctx9 = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: () => {} },
    commands: { register: () => {} },
    get: (name) => (name === "sandboxPolicy" ? policy9 : undefined),
    on: (ev, fn) => {
      if (!h9.has(ev)) h9.set(ev, []);
      h9.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  const cfg9 = {
    memoriesRoot: root1,
    enabled: true,
    grantScope: "root",
    agentMemoryEnabled: true,
    agentMemoryScope: "user",
    agentMemoryStorageRoot: store,
    agentMemoryName: "retry",
  };
  mod.apply(ctx9, cfg9);
  const emit9 = (ev, ...args) => {
    for (const fn of h9.get(ev) || []) fn(...args);
  };
  const session9 = { header: { id: "sess-retry", cwd: failCwd }, origin: "user", delegationDepth: 0 };
  const agent9 = { session: session9, status: "idle", inbox: { nextTurn: [], nextStep: [] } };
  emit9("agent/created", { agent: agent9, source: "fresh" });
  check(log9.length === 1, "partial failure should still grant memoriesRoot", log9);
  policy9.recovered = true;
  emit9("agent/status", { agent: agent9, status: "running" });
  check(
    log9.length === 2 && log9[1] === `grant ${join(store, "agent-memory", "retry")}`,
    "next status event must retry the failed directory",
    log9,
  );
  try {
    rmSync(failCwd, { recursive: true, force: true });
    rmSync(store, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

// 10. standard preset（且未配 agentMemoryName）永远不会注入 persistent memory：
//     不得为它创建 .zcode/agent-memory/standard，也不得扩权。
{
  const stdCwd = mkdtempSync(join(tmpdir(), "zcm-stdcwd-"));
  const log10 = [];
  const policy10 = {
    registerWritableRoot(_s, dir) {
      log10.push(`grant ${dir}`);
      return () => log10.push(`dispose ${dir}`);
    },
  };
  const h10 = new Map();
  const ctx10 = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: () => {} },
    commands: { register: () => {} },
    get: (name) => (name === "sandboxPolicy" ? policy10 : undefined),
    on: (ev, fn) => {
      if (!h10.has(ev)) h10.set(ev, []);
      h10.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  mod.apply(ctx10, {
    memoriesRoot: root2,
    enabled: true,
    promptStyle: "native",
    grantScope: "root",
    agentMemoryEnabled: true,
    agentMemoryScope: "project",
  });
  const emit10 = (ev, ...args) => {
    for (const fn of h10.get(ev) || []) fn(...args);
  };
  const session10 = { header: { id: "sess-std", cwd: stdCwd, agentPreset: "standard" }, origin: "user", delegationDepth: 0 };
  const agent10 = { session: session10, status: "idle", inbox: { nextTurn: [], nextStep: [] } };
  emit10("agent/created", { agent: agent10, source: "fresh" });
  check(log10.length === 1 && log10[0] === `grant ${root2}`, "standard preset should only grant memoriesRoot", log10);
  check(!existsSync(join(stdCwd, ".zcode", "agent-memory", "standard")), "standard preset must not create agent-memory dir");
  try {
    rmSync(stdCwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

// 11. G7（v0.12）：默认收窄授权——只授实际 memory 目录，不授整个 memoriesRoot。
{
  const cwd11 = mkdtempSync(join(tmpdir(), "zcm-narrowcwd-"));
  const log11 = [];
  const policy11 = {
    registerWritableRoot(_s, dir) {
      log11.push(`grant ${dir}`);
      return () => log11.push(`dispose ${dir}`);
    },
  };
  const h11 = new Map();
  const tools11 = [];
  const ctx11 = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: (d) => tools11.push(d) },
    commands: { register: () => {} },
    get: (name) => (name === "sandboxPolicy" ? policy11 : undefined),
    effect: (fn) => fn(),
    on: (ev, fn) => {
      if (!h11.has(ev)) h11.set(ev, []);
      h11.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  mod.apply(ctx11, { memoriesRoot: root1, enabled: true, writeEnabled: true });
  const emit11 = (ev, ...args) => {
    for (const fn of h11.get(ev) || []) fn(...args);
  };
  const session11 = {
    header: { id: "sess-narrow", cwd: cwd11, createdAt: "2026-12-05T10:00:00.000Z" },
    origin: "user",
    delegationDepth: 0,
  };
  const save11 = tools11.find((t) => t.name === "memory_save");
  const r11 = await save11.execute(
    { title: "Narrow", description: "d", body: "b", scope: "project" },
    { agent: { session: session11 } },
  );
  check(r11?.ok, "narrow seed save ok", r11);
  const projectDir11 = String(r11.file).slice(0, Math.max(String(r11.file).lastIndexOf("/"), String(r11.file).lastIndexOf("\\")));
  const agent11 = { session: session11, status: "idle", inbox: { nextTurn: [], nextStep: [] } };
  emit11("agent/created", { agent: agent11, source: "fresh" });
  check(log11.length === 1 && log11[0] === `grant ${projectDir11}`, "narrow default grants only the project memory dir", log11);
  check(!log11.includes(`grant ${root1}`), "narrow default must not grant the whole memoriesRoot", log11);

  // injectGlobal:true 时 global memory 目录也要授；仍然不授整根。
  const gdir = join(root1, "global", "memory");
  mkdirSync(gdir, { recursive: true });
  writeFileSync(join(gdir, "MEMORY.md"), "- [G](g.md) — g\n");
  const cwd12 = mkdtempSync(join(tmpdir(), "zcm-narrowcwd2-"));
  const log12 = [];
  const policy12 = {
    registerWritableRoot(_s, dir) {
      log12.push(`grant ${dir}`);
      return () => log12.push(`dispose ${dir}`);
    },
  };
  const h12 = new Map();
  const ctx12 = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: () => {} },
    commands: { register: () => {} },
    get: (name) => (name === "sandboxPolicy" ? policy12 : undefined),
    effect: (fn) => fn(),
    on: (ev, fn) => {
      if (!h12.has(ev)) h12.set(ev, []);
      h12.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  mod.apply(ctx12, { memoriesRoot: root1, enabled: true, writeEnabled: true, injectGlobal: true });
  const session12 = { header: { id: "sess-narrow2", cwd: cwd12 }, origin: "user", delegationDepth: 0 };
  for (const fn of h12.get("agent/created") || []) fn({ agent: { session: session12 }, source: "fresh" });
  check(log12.includes(`grant ${gdir}`), "narrow + injectGlobal grants the global dir", log12);
  check(!log12.includes(`grant ${root1}`), "narrow + injectGlobal still must not grant the root", log12);
  try {
    rmSync(cwd11, { recursive: true, force: true });
    rmSync(cwd12, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

// 12. P2-3（v0.12）：新项目目录还不存在 → 先不授；memory_save 建出目录后必须立即补授，
//     不能等到下一个 agent/status（规则段提示「save 后即可直写」必须是真的）。
{
  const cwd13 = mkdtempSync(join(tmpdir(), "zcm-fresh-"));
  const log13 = [];
  const policy13 = {
    registerWritableRoot(_s, dir) {
      log13.push(`grant ${dir}`);
      return () => log13.push(`dispose ${dir}`);
    },
  };
  const h13 = new Map();
  const tools13 = [];
  const ctx13 = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: (d) => tools13.push(d), schemas: () => [{ name: "write" }] },
    commands: { register: () => {} },
    get: (name) => (name === "sandboxPolicy" ? policy13 : undefined),
    effect: (fn) => fn(),
    on: (ev, fn) => {
      if (!h13.has(ev)) h13.set(ev, []);
      h13.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  // grantScope 默认 dirs。
  mod.apply(ctx13, { memoriesRoot: root2, enabled: true, writeEnabled: true });
  const session13 = {
    header: { id: "sess-fresh", cwd: cwd13, createdAt: "2026-12-05T10:00:00.000Z" },
    origin: "user",
    delegationDepth: 0,
  };
  const agent13 = { session: session13, status: "idle", inbox: { nextTurn: [], nextStep: [] } };
  for (const fn of h13.get("agent/created") || []) fn({ agent: agent13, source: "fresh" });
  check(log13.length === 0, "fresh project dir: nothing to grant before the dir exists", log13);

  const save13 = tools13.find((t) => t.name === "memory_save");
  const r13 = await save13.execute(
    { title: "Fresh", description: "d", body: "b", scope: "project" },
    { agent: { session: session13 } },
  );
  check(r13?.ok, "fresh project save ok", r13);
  const projectDir13 = String(r13.file).slice(0, Math.max(String(r13.file).lastIndexOf("/"), String(r13.file).lastIndexOf("\\")));
  check(
    log13.includes(`grant ${projectDir13}`),
    "memory_save must grant the new project dir immediately (no agent event needed)",
    log13,
  );
  check(!log13.includes(`grant ${root2}`), "save-time grant must stay narrow", log13);
  try {
    rmSync(cwd13, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
if (!fails.length) {
  try {
    rmSync(root1, { recursive: true, force: true });
    rmSync(root2, { recursive: true, force: true });
  } catch {}
}
process.exit(fails.length ? 1 : 0);
