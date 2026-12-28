// Agent 预设级记忆隔离：设置持久化、注入、工具/命令、直写守卫、沙箱授权、
// 自动抽取（含在途落盘）与自动召回。用法: node tests/preset-exclusion.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const tempDirs = [];
const tmp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};
const fails = [];
const ok = (c, m, e) => { if (!c) fails.push(m + (e === undefined ? "" : " :: " + String(JSON.stringify(e)).slice(0, 500))); };
const eq = (a, b, m) => ok(a === b, m + ": expected " + JSON.stringify(b) + ", got " + JSON.stringify(a));
const tick = (ms = 90) => new Promise((r) => setTimeout(r, ms));

function mdFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) mdFiles(full, out);
    else if (ent.name.endsWith(".md")) out.push(full);
  }
  return out;
}
const mdText = (dir) => mdFiles(dir).map((f) => `${f}\n${readFileSync(f, "utf8")}`).join("\n");

const PRESET_ROWS = [
  { id: "standard", name: "Standard", description: "Default preset", order: 0 },
  { id: "codex-ptc-lite", name: "Codex-PTC-lite", description: "PTC coding preset", order: 1 },
  { id: "reviewer", description: "Code review preset", order: 2 },
  { id: "broken-one", name: "Broken preset", broken: "activation failed", order: 3 },
];
function registryOf() {
  return {
    defaultId: "codex-ptc-lite",
    async list() { return PRESET_ROWS; },
    presetForSession(session) { return session && session.__recordedPreset ? session.__recordedPreset : null; },
    composedPreset(agentCtx) { return agentCtx && agentCtx.__composedPreset ? agentCtx.__composedPreset : undefined; },
  };
}

/** 最小宿主：事件、工具、命令、设置路由、registry、agents、sandboxPolicy。
 * registryViaInject=true 模拟 DSH 0.3.x 真机：agentPresets 只能经可选 inject 子上下文取得，
 * 根 ctx.get('agentPresets') 为 undefined。false 则覆盖旧宿主的 ctx.get 回退。 */
function makeCtx({ llm, agents, policy, registry = registryOf(), registryViaInject = true } = {}) {
  const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map(), route: null };
  const ctx = {
    systemPrompt: { section: (o) => reg.sections.push(o), context: (o) => reg.contexts.push(o) },
    tools: { register: (d) => reg.tools.push(d) },
    commands: { register: (c) => reg.commands.push(c) },
    on: (ev, fn) => { if (!reg.handlers.has(ev)) reg.handlers.set(ev, []); reg.handlers.get(ev).push(fn); },
    get: (name) => {
      if (name === "agents") return agents;
      if (name === "sandboxPolicy") return policy;
      if (name === "agentPresets") return registryViaInject ? undefined : registry;
      return undefined;
    },
    inject: (names, cb) => {
      const scoped = { effect: (fn) => fn(), logger: { warn: () => {} } };
      if (Array.isArray(names) && names.includes("webServer")) {
        scoped.webServer = { register: (r) => { reg.route = r; return () => {}; } };
      }
      if (Array.isArray(names) && names.includes("agentPresets") && registryViaInject) {
        scoped.agentPresets = registry;
      }
      return cb(scoped);
    },
    effect: (fn) => fn(),
    llm: { stream: llm || (async function* () { yield { type: "finish", reason: { kind: "stop" } }; }) },
    logger: { warn: () => {} },
  };
  const emit = (ev, ...args) => { for (const fn of reg.handlers.get(ev) || []) fn(...args); };
  const emitS = (session, event) => {
    if (event && event.seq) session.seq = event.seq;
    emit("session/event", session, event);
  };
  const call = (method, body) => new Promise((resolve, reject) => {
    const headers = { host: "127.0.0.1:3210", "content-type": "application/json" };
    const req = {
      method,
      url: "/dsh-zcode-memory-api",
      headers,
      socket: { remoteAddress: "127.0.0.1" },
      async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); },
    };
    const res = {
      writeHead(s) { this.status = s; },
      end(c) { try { resolve({ status: this.status, body: JSON.parse(String(c || "null")) }); } catch (e) { reject(e); } },
    };
    reg.route.handler(req, res);
  });
  return { ctx, reg, emit, emitS, call };
}

function sessionOf(id, cwd, preset, extra = {}) {
  const header = { id, cwd, createdAt: "2026-12-25T00:00:00.000Z", origin: "user", delegationDepth: 0, ...extra };
  if (preset !== undefined) header.agentPreset = preset;
  const s = { header };
  Object.defineProperty(s, "seq", { value: 0, writable: true, enumerable: true });
  return s;
}
function agentOf(session, status = "idle") {
  const state = { inserted: [], removed: [] };
  const agent = {
    session,
    status,
    model: { current: () => ({ provider: "mock", model: "mock-1" }) },
    inbox: {
      nextTurn: [],
      nextStep: [],
      prepend: (target, message) => { state.inserted.push({ target, message }); agent.inbox.nextStep.unshift(message); },
      remove: (id) => { state.removed.push(id); return true; },
    },
    whenIdle: () => Promise.resolve(),
    runMaintenance: async (fn) => fn(new AbortController().signal),
  };
  Object.defineProperty(agent, "_state", { value: state });
  return agent;
}
const execOf = (agent) => ({ agent });
const userEvent = (seq, text) => ({
  type: "user/message", seq,
  data: { source: { kind: "user" }, content: [{ type: "text", text }] },
});

// =====================================================================
// A. 设置接口：列表来自注册表、严格校验、落盘、跨 apply 恢复、旧文件兼容、坏值 fail-closed
// =====================================================================
{
  const root = tmp("zcm-preset-api-");
  const cwd = tmp("zcm-preset-apic-");
  const { ctx, reg, call } = makeCtx();
  mod.apply(ctx, { memoriesRoot: root, enabled: true, autoRecall: false, promptStyle: "native" });
  ok(!!reg.route, "A: settings route missing");

  const get0 = await call("GET");
  eq(get0.status, 200, "A: GET status");
  eq(JSON.stringify(get0.body.excludedAgentPresets), "[]", "A: no exclusions initially");
  ok(Array.isArray(get0.body.availableAgentPresets), "A: availableAgentPresets must be an array", get0.body.availableAgentPresets);
  const rows = get0.body.availableAgentPresets || [];
  eq(rows.length, 4, "A: registry rows count");
  eq(rows[0]?.name, "Standard", "A: preset display name");
  eq(rows[2]?.name, "reviewer", "A: missing name falls back to id");
  eq(rows[1]?.isDefault, true, "A: default preset marker");
  eq(rows[3]?.broken, true, "A: broken preset marker");
  ok(!Object.prototype.hasOwnProperty.call(rows[0] || {}, "broken"), "A: healthy preset has no broken flag");

  // 旧宿主没有可选 agentPresets 注入：ctx.get 回退仍能列出预设。
  {
    const { ctx: ctxLegacy, call: callLegacy } = makeCtx({ registryViaInject: false });
    mod.apply(ctxLegacy, { memoriesRoot: root, enabled: true, promptStyle: "native" });
    const legacy = await callLegacy("GET");
    eq(legacy.body.availableAgentPresets?.length, 4, "A: ctx.get fallback still lists presets");
  }

  for (const [label, value] of [
    ["string", "standard"],
    ["null", null],
    ["object", { standard: true }],
    ["number item", [1]],
    ["empty id", ["  "]],
    ["too long id", ["x".repeat(201)]],
    ["too many", Array.from({ length: 201 }, (_, i) => "p" + i)],
  ]) {
    const bad = await call("POST", { excludedAgentPresets: value });
    eq(bad.status, 400, "A: invalid exclusion (" + label + ") must be 400");
    eq(bad.body?.code, "bad_request", "A: invalid exclusion code (" + label + ")");
  }
  ok(!existsSync(join(root, "_settings.json")), "A: invalid POSTs must not create state file");

  const saved = await call("POST", { excludedAgentPresets: [" codex-ptc-lite ", "standard", "codex-ptc-lite"] });
  eq(saved.status, 200, "A: valid exclusion POST status");
  eq(JSON.stringify(saved.body.excludedAgentPresets), JSON.stringify(["codex-ptc-lite", "standard"]), "A: response normalizes trim/dedupe/order");
  const disk1 = JSON.parse(readFileSync(join(root, "_settings.json"), "utf8"));
  eq(JSON.stringify(disk1.excludedAgentPresets), JSON.stringify(["codex-ptc-lite", "standard"]), "A: state file persists excluded list");
  eq(disk1.version, 1, "A: state version unchanged");

  // 切总开关/自动召回时不能丢掉预设名单。
  const off = await call("POST", { enabled: false });
  eq(off.body.enabled, false, "A: disable");
  eq(JSON.stringify(off.body.excludedAgentPresets), JSON.stringify(["codex-ptc-lite", "standard"]), "A: disable keeps exclusions in response");
  const on = await call("POST", { enabled: true });
  eq(on.body.enabled, true, "A: re-enable");
  const disk2 = JSON.parse(readFileSync(join(root, "_settings.json"), "utf8"));
  eq(JSON.stringify(disk2.excludedAgentPresets), JSON.stringify(["codex-ptc-lite", "standard"]), "A: toggling enabled preserves exclusions on disk");

  // 重新 apply（模拟重启）：排除名单恢复。
  {
    const { ctx: ctx2, call: call2 } = makeCtx();
    mod.apply(ctx2, { memoriesRoot: root, enabled: true, promptStyle: "native" });
    const g = await call2("GET");
    eq(JSON.stringify(g.body.excludedAgentPresets), JSON.stringify(["codex-ptc-lite", "standard"]), "A: exclusions survive re-apply");
  }

  // 旧版本状态文件（无 excludedAgentPresets）照常工作。
  writeFileSync(join(root, "_settings.json"), JSON.stringify({ version: 1, enabled: true }), "utf8");
  {
    const { ctx: ctxOld, call: callOld } = makeCtx();
    mod.apply(ctxOld, { memoriesRoot: root, enabled: true, promptStyle: "native" });
    const g = await callOld("GET");
    eq(g.body.enabled, true, "A: old state enabled");
    eq(JSON.stringify(g.body.excludedAgentPresets), "[]", "A: old state has empty exclusions");
  }

  // 字段类型写错：不能静默当空名单放行，启动按关闭处理并暴露 invalid。
  writeFileSync(join(root, "_settings.json"), JSON.stringify({ version: 1, enabled: true, excludedAgentPresets: "standard" }), "utf8");
  {
    const { ctx: ctxBad, call: callBad } = makeCtx();
    mod.apply(ctxBad, { memoriesRoot: root, enabled: true, promptStyle: "native" });
    const g = await callBad("GET");
    eq(g.body.stateError, "invalid", "A: malformed exclusion list reports invalid");
    eq(g.body.enabled, false, "A: malformed state fails closed at startup");
  }
}

// =====================================================================
// B. 注入 / 8 个记忆工具 / /memory / 直写守卫 / 沙箱授权 / 身份解析
// =====================================================================
{
  const root = tmp("zcm-preset-main-");
  const cwd = tmp("zcm-preset-mainc-");
  const standardSession = sessionOf("sess-preset-standard", cwd, "standard");
  const codexSession = sessionOf("sess-preset-codex", cwd, "codex-ptc-lite");
  const standardAgent = agentOf(standardSession);
  const codexAgent = agentOf(codexSession);
  const agents = { list: () => [standardAgent, codexAgent], get: (id) => (id === standardSession.header.id ? standardAgent : id === codexSession.header.id ? codexAgent : undefined) };

  const active = new Map();
  const grantLog = [];
  const policy = {
    registerWritableRoot(session, dir) {
      const sid = session.header.id;
      grantLog.push("grant:" + sid);
      if (!active.has(sid)) active.set(sid, new Set());
      active.get(sid).add(dir);
      return () => {
        grantLog.push("dispose:" + sid);
        active.get(sid)?.delete(dir);
      };
    },
  };
  const { ctx, reg, emit, call } = makeCtx({ agents, policy });
  mod.apply(ctx, {
    memoriesRoot: root,
    enabled: true,
    writeEnabled: true,
    promptStyle: "native",
    autoExtract: false,
    autoRecall: false,
    grantScope: "root",
    agentMemoryEnabled: true,
    agentMemoryScope: "project",
    agentMemoryName: "reviewer",
  });
  emit("agent/created", { agent: standardAgent });
  emit("agent/created", { agent: codexAgent });
  ok((active.get("sess-preset-standard")?.size || 0) === 1, "B: allowed preset gets writable memory root");
  ok((active.get("sess-preset-codex")?.size || 0) === 1, "B: preset gets writable root before exclusion");

  const toolOf = (name) => reg.tools.find((x) => x.name === name);
  const rulesSec = reg.sections.find((s) => s.name === "zcode-memory-rules");
  const memCtx = reg.contexts.find((c) => c.name === "zcode-memory");
  ok(!!rulesSec && !!memCtx, "B: prompt sections missing");
  const argOf = (session, agentCtx) => ({ agent: { session, ...(agentCtx ? { ctx: agentCtx } : {}) } });
  const stdExec = execOf(standardAgent);
  const codexExec = execOf(codexAgent);

  // 基线：reviewer 在未排除时确实会拿到 Persistent Agent Memory（证明后面的空串是闸门生效）。
  const reviewerSession = sessionOf("sess-preset-reviewer", cwd, "reviewer");
  ok(String(rulesSec.text(argOf(reviewerSession))).includes("Persistent Agent Memory"), "B: reviewer baseline should get agent memory section");
  ok(String(rulesSec.text(argOf(standardSession))).length > 100, "B: standard baseline rules non-empty");

  // 用允许的预设保存一条记忆（同时证明写通道基线可用）。
  const seeded = await toolOf("memory_save").execute(
    { title: "SharedFact", description: "共享记忆条目", body: "SharedBody 只应给允许的预设读取。", scope: "project" },
    stdExec,
  );
  eq(seeded?.ok, true, "B: seed memory_save via allowed preset");
  const beforeExcludeCount = mdFiles(root).length;
  ok(beforeExcludeCount > 0, "B: seed created a memory file");

  // 加入排除名单：standard 仍允许，codex-ptc-lite / reviewer 禁止。
  const post = await call("POST", { excludedAgentPresets: ["codex-ptc-lite", "reviewer"] });
  eq(post.status, 200, "B: exclude POST status");
  eq(JSON.stringify(post.body.excludedAgentPresets), JSON.stringify(["codex-ptc-lite", "reviewer"]), "B: exclude response");
  ok((active.get("sess-preset-codex")?.size || 0) === 0, "B: exclusion revokes existing sandbox grants immediately", [...active.entries()]);
  ok((active.get("sess-preset-standard")?.size || 0) === 1, "B: allowed preset keeps sandbox grants", [...active.entries()]);
  ok(grantLog.includes("dispose:sess-preset-codex"), "B: grant dispose logged", grantLog);

  // 注入：同 cwd 的两种预设紧邻求值不能串；memo 也不能把允许预设的文本缓存给被排除预设。
  const allowRules = String(rulesSec.text(argOf(standardSession)));
  const denyRules = String(rulesSec.text(argOf(codexSession)));
  const allowIndex = String(memCtx.text(argOf(standardSession)));
  const denyIndex = String(memCtx.text(argOf(codexSession)));
  ok(allowRules.includes("Memory") && allowRules.length > 100, "B: allowed rules non-empty");
  ok(allowIndex.includes("SharedFact") && allowIndex.includes("共享记忆条目"), "B: allowed index visible");
  eq(denyRules, "", "B: excluded preset gets no memory rules");
  eq(denyIndex, "", "B: excluded preset gets no memory index/context");
  const allowAgain = String(memCtx.text(argOf(standardSession)));
  ok(allowAgain.includes("SharedFact"), "B: allowed render still works after excluded render");
  eq(String(rulesSec.text(argOf(reviewerSession))), "", "B: excluded preset also loses agent-memory section");
  eq(String(memCtx.text(argOf(reviewerSession))), "", "B: excluded preset loses agent-memory index");

  // 身份解析兜底：注册表记录 / 日志事件 / composed 优先于 header。
  const recordedOnly = sessionOf("sess-preset-recorded", cwd, undefined);
  recordedOnly.__recordedPreset = "codex-ptc-lite";
  eq(String(rulesSec.text(argOf(recordedOnly))), "", "B: registry presetForSession resolves excluded preset");
  eq(String(memCtx.text(argOf(recordedOnly))), "", "B: registry recorded preset blocks context");
  const eventOnly = sessionOf("sess-preset-event", cwd, undefined);
  eventOnly.snapshotEvents = () => [
    { type: "agent-preset/selected", data: { agentPreset: "standard" } },
    { type: "agent-preset/selected", data: { agentPreset: "codex-ptc-lite" } },
  ];
  eq(String(rulesSec.text(argOf(eventOnly))), "", "B: latest agent-preset/selected resolves excluded preset");
  const composedWins = { session: standardSession, ctx: { __composedPreset: "codex-ptc-lite" } };
  eq(String(rulesSec.text(argOf(composedWins.session, composedWins.ctx))), "", "B: composedPreset takes precedence over header");
  const unknownPresetSession = sessionOf("sess-preset-unknown", cwd, "some-other-preset");
  ok(String(rulesSec.text(argOf(unknownPresetSession))).length > 100, "B: preset not in exclusion list still gets rules");

  // 8 个记忆工具：被排除预设全部拒绝，且无任何落盘/泄露。
  const beforeFiles = mdFiles(root).map((f) => ({ f, text: readFileSync(f, "utf8") }));
  const calls = [
    ["memory_save", { title: "DeniedSave", description: "不应落盘", body: "被排除预设不能写。", scope: "project" }],
    ["memory_update", { name: "sharedfact", body: "被排除预设不能改。" }],
    ["memory_delete", { name: "sharedfact" }],
    ["memory_recall", { query: "SharedFact" }],
    ["memory_read", { name: "SharedFact" }],
    ["memory_list", {}],
    ["memory_status", {}],
    ["memory_reindex", { dryRun: false }],
  ];
  for (const [name, args] of calls) {
    const t = toolOf(name);
    ok(!!t, "B: tool missing " + name);
    if (!t) continue;
    const r = await t.execute(args, codexExec);
    eq(r?.ok, false, "B: " + name + " refused for excluded preset");
    ok(String(r?.message || "").includes("codex-ptc-lite"), "B: " + name + " refusal names the preset", r?.message);
    if (name === "memory_recall" || name === "memory_read") {
      ok(Array.isArray(r?.matches) && r.matches.length === 0, "B: " + name + " returns no matches", r);
      ok(!JSON.stringify(r).includes("SharedBody"), "B: " + name + " response must not leak body", r);
    }
    if (name === "memory_list") ok(Array.isArray(r?.items) && r.items.length === 0, "B: memory_list failure has no items", r);
  }
  eq(mdFiles(root).length, beforeFiles.length, "B: refused tools must not create files");
  for (const { f, text } of beforeFiles) eq(readFileSync(f, "utf8"), text, "B: refused tools must not modify " + f);

  // 允许预设的读/写仍正常。
  const listAllowed = await toolOf("memory_list").execute({}, stdExec);
  eq(listAllowed?.ok, true, "B: allowed memory_list ok");
  ok((listAllowed.items || []).some((x) => String(x.name || "").toLowerCase() === "sharedfact"), "B: allowed memory_list sees SharedFact", listAllowed.items);
  const readAllowed = await toolOf("memory_read").execute({ name: "SharedFact" }, stdExec);
  eq(readAllowed?.ok, true, "B: allowed memory_read ok");
  ok((readAllowed.matches || []).some((m) => String(m.body || "").includes("SharedBody")), "B: allowed memory_read returns body");
  const saveAllowed = await toolOf("memory_save").execute(
    { title: "AllowedAfter", description: "允许预设仍可写", body: "AllowedBody 成功写入。", scope: "project" },
    stdExec,
  );
  eq(saveAllowed?.ok, true, "B: allowed memory_save still works after exclusions");
  ok(mdFiles(root).some((f) => readFileSync(f, "utf8").includes("AllowedBody")), "B: allowed save wrote file");

  // /memory 命令：被排除预设一律 error；允许预设仍可浏览。export 也会读全库，必须拒绝。
  const cmd = reg.commands.find((c) => c.name === "memory");
  ok(!!cmd, "B: /memory command missing");
  for (const rawInput of ["list", "status", "export"]) {
    const r = await cmd.handler({ rawInput, agent: codexAgent });
    eq(r?.kind, "error", "B: /memory " + rawInput + " refused for excluded preset");
    ok(String(r?.text || "").includes("codex-ptc-lite"), "B: /memory refusal names preset", r?.text);
  }
  const cmdAllowed = await cmd.handler({ rawInput: "list", agent: standardAgent });
  ok(cmdAllowed?.kind !== "error", "B: /memory list works for allowed preset", cmdAllowed);

  // 直写守卫：Write/Edit 落到记忆根拒绝；无关文件放行；允许预设不受影响。
  const pre = reg.handlers.get("tools/pre-execute")?.[0];
  ok(typeof pre === "function", "B: pre-execute guard missing");
  const next = async () => undefined;
  const memPath = join(root, "projects", "x", "memory", "note.md");
  const denyWrite = await pre({ name: "write", arguments: { path: memPath }, agent: codexAgent }, next);
  eq(denyWrite?.kind, "deny", "B: excluded preset direct write to memory denied");
  ok(String(denyWrite?.reason || "").includes("codex-ptc-lite"), "B: guard denial names preset", denyWrite);
  const denyEdit = await pre({ name: "edit", arguments: { path: memPath }, agent: codexAgent }, next);
  eq(denyEdit?.kind, "deny", "B: excluded preset edit in memory denied");
  const unrelated = join(cwd, "ordinary.txt");
  const allowOther = await pre({ name: "write", arguments: { path: unrelated }, agent: codexAgent }, next);
  ok(!allowOther || allowOther.kind !== "deny", "B: excluded preset can still write unrelated files", allowOther);
  const allowMem = await pre({ name: "write", arguments: { path: memPath }, agent: standardAgent }, next);
  ok(!allowMem || allowMem.kind !== "deny", "B: allowed preset direct memory write not blocked by preset gate", allowMem);

  // 原生文件读取工具也不能读取记忆目录；普通文件与允许预设仍放行。
  for (const [name, args] of [
    ["read", { file_path: memPath }],
    ["grep", { pattern: "SharedBody", path: join(root, "projects") }],
    ["grep", { pattern: "SharedBody", path: tmpdir() }],
    ["glob", { pattern: "**/*.md", path: root }],
  ]) {
    const deniedRead = await pre({ name, arguments: args, agent: codexAgent }, next);
    eq(deniedRead?.kind, "deny", "B: excluded preset native " + name + " into memory dir denied");
    ok(String(deniedRead?.reason || "").includes("codex-ptc-lite"), "B: native read denial names preset", deniedRead);
  }
  const allowReadOther = await pre({ name: "read", arguments: { file_path: unrelated }, agent: codexAgent }, next);
  ok(!allowReadOther || allowReadOther.kind !== "deny", "B: excluded preset can still read unrelated files", allowReadOther);
  const allowReadMem = await pre({ name: "read", arguments: { file_path: memPath }, agent: standardAgent }, next);
  ok(!allowReadMem || allowReadMem.kind !== "deny", "B: allowed preset native memory read not blocked", allowReadMem);

  // 移除排除后可恢复授权。
  const restore = await call("POST", { excludedAgentPresets: ["reviewer"] });
  eq(restore.status, 200, "B: unexclude codex POST status");
  ok((active.get("sess-preset-codex")?.size || 0) === 1, "B: unexcluded preset regains sandbox grant", [...active.entries()]);
  const restoredWrite = await pre({ name: "write", arguments: { path: memPath }, agent: codexAgent }, next);
  ok(!restoredWrite || restoredWrite.kind !== "deny", "B: unexcluded preset direct write guard restored", restoredWrite);
}

// =====================================================================
// C. 自动抽取：排除期不缓冲/不调模型/不写；解除后不补抽；在途抽取不落盘
// =====================================================================
{
  const root = tmp("zcm-preset-extract-");
  const cwd = tmp("zcm-preset-extractc-");
  const prompts = [];
  const { ctx, reg, emitS, call } = makeCtx({
    llm: async function* (options) {
      const raw = JSON.stringify(options);
      prompts.push(raw);
      const title = raw.includes("ALLOWED_TURN") ? "AutoTurnAllowed" : raw.includes("AFTER_UNEXCLUDE") ? "AfterUnexcludeAllowed" : "ShouldNotExtract";
      yield { type: "text-delta", text: JSON.stringify({ writes: [{ op: "create", title, description: "auto extracted " + title, body: "自动抽取正文 " + title }] }) };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  });
  mod.apply(ctx, {
    memoriesRoot: root,
    enabled: true,
    writeEnabled: true,
    promptStyle: "native",
    autoExtract: true,
    autoExtractMinIntervalMs: 0,
    autoExtractMinUserWords: 3,
    autoExtractToolAgent: false,
    autoExtractNativeTools: false,
    autoRecall: false,
  });
  const excl = await call("POST", { excludedAgentPresets: ["codex-ptc-lite"] });
  eq(excl.status, 200, "C: exclude preset");

  const excludedSession = sessionOf("sess-extract-excluded", cwd, "codex-ptc-lite");
  const excludedAgent = agentOf(excludedSession);
  emitS(excludedSession, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emitS(excludedSession, userEvent(2, "SECRET_TURN 这是一段只属于被排除预设的私密对话，绝不能进入抽取器。"));
  emitS(excludedSession, { type: "assistant/message", seq: 3, data: { turn: 1, message: { content: [{ type: "text", text: "SECRET_REPLY 被排除预设的回答也绝不能落盘。" }] } } });
  emitS(excludedSession, { type: "assistant/message", seq: 4, data: { turn: 1, message: { content: [{ type: "text", text: "再补一句足够长的回复内容，让自动抽取本应触发。" }] } } });
  // 同步 emit agent/turn-stopping 的包装
  for (const fn of reg.handlers.get("agent/turn-stopping") || []) fn({ agent: excludedAgent, turn: 1 });
  await tick(120);
  eq(prompts.length, 0, "C: excluded preset must not call extraction model");
  eq(mdFiles(root).length, 0, "C: excluded preset must not write memory files");
  const stateFile = join(root, "_extract-state.json");
  ok(existsSync(stateFile), "C: extraction state records exclusion skip cursor");
  if (existsSync(stateFile)) {
    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    eq(st.lastSkipReason, "preset-excluded", "C: skip reason is preset-excluded");
    ok(!JSON.stringify(st).includes("SECRET_TURN") && !JSON.stringify(st).includes("SECRET_REPLY"), "C: state must not store conversation text", st);
  }

  // 允许预设照常抽取并落盘（证明抽取链路本身可用）。
  const allowedSession = sessionOf("sess-extract-allowed", cwd, "standard");
  const allowedAgent = agentOf(allowedSession);
  emitS(allowedSession, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emitS(allowedSession, userEvent(2, "ALLOWED_TURN 这是一段允许预设的普通对话，足够长以触发后台抽取写入。"));
  for (const fn of reg.handlers.get("agent/turn-stopping") || []) fn({ agent: allowedAgent, turn: 1 });
  await tick(150);
  ok(prompts.length >= 1, "C: allowed preset should call extraction model", prompts.length);
  ok(prompts.some((p) => p.includes("ALLOWED_TURN")), "C: allowed turn reaches extraction prompt");
  ok(prompts.every((p) => !p.includes("SECRET_TURN") && !p.includes("SECRET_REPLY")), "C: excluded secret never reaches model prompt", prompts);
  ok(mdFiles(root).some((f) => readFileSync(f, "utf8").includes("AutoTurnAllowed")), "C: allowed preset extraction writes memory file");

  // 解除排除：旧排除期内容不能被补抽进来；新回合正常抽取。
  const unexcl = await call("POST", { excludedAgentPresets: [] });
  eq(unexcl.status, 200, "C: unexclude preset");
  const beforePrompts = prompts.length;
  emitS(excludedSession, { type: "turn/start", seq: 10, data: { turn: 2 } });
  emitS(excludedSession, userEvent(11, "AFTER_UNEXCLUDE 解除排除之后产生的新回合，应该可以正常抽取。"));
  for (const fn of reg.handlers.get("agent/turn-stopping") || []) fn({ agent: excludedAgent, turn: 2 });
  await tick(150);
  ok(prompts.length > beforePrompts, "C: extraction runs after unexclude", prompts.length);
  const newPrompts = prompts.slice(beforePrompts);
  ok(newPrompts.every((p) => !p.includes("SECRET_TURN") && !p.includes("SECRET_REPLY")), "C: excluded-period conversation must not be backfilled", newPrompts);
  ok(newPrompts.some((p) => p.includes("AFTER_UNEXCLUDE")), "C: new allowed turn reaches extraction");
  ok(!mdText(root).includes("ShouldNotExtract") && !mdText(root).includes("SECRET_REPLY"), "C: no excluded-period content stored as memory");
}
{
  // 在途抽取：模型已开始等待，此时把预设加入排除名单，返回后也不能落盘。
  const root = tmp("zcm-preset-inflight-");
  const cwd = tmp("zcm-preset-inflightc-");
  let release;
  const gate = new Promise((r) => { release = r; });
  let startedResolve;
  const startedP = new Promise((r) => { startedResolve = r; });
  const prompts = [];
  const { ctx, reg, emitS, call } = makeCtx({
    llm: async function* (options) {
      prompts.push(JSON.stringify(options));
      startedResolve();
      await gate;
      yield { type: "text-delta", text: JSON.stringify({ writes: [{ op: "create", title: "InflightShouldNotWrite", description: "在途被排除", body: "被排除后绝不该落盘。" }] }) };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  });
  mod.apply(ctx, {
    memoriesRoot: root,
    enabled: true,
    writeEnabled: true,
    autoExtract: true,
    autoExtractMinIntervalMs: 0,
    autoExtractMinUserWords: 3,
    autoExtractToolAgent: false,
    autoExtractNativeTools: false,
    autoRecall: false,
  });
  const session = sessionOf("sess-extract-inflight", cwd, "codex-ptc-lite");
  const agent = agentOf(session);
  emitS(session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emitS(session, userEvent(2, "INFLIGHT_TURN 这是一段会启动抽取模型的对话，之后在模型等待期间排除这个预设。"));
  for (const fn of reg.handlers.get("agent/turn-stopping") || []) fn({ agent, turn: 1 });
  await Promise.race([startedP, tick(1200)]);
  ok(prompts.length === 1, "C2: extraction should have started before exclusion", prompts.length);
  const post = await call("POST", { excludedAgentPresets: ["codex-ptc-lite"] });
  eq(post.status, 200, "C2: exclude while extraction is in flight");
  release();
  await tick(200);
  eq(mdFiles(root).filter((f) => f.endsWith(".md") && !f.endsWith("MEMORY.md")).length, 0, "C2: in-flight extraction must not write memory after preset is excluded");
  ok(!mdText(root).includes("被排除后绝不该落盘"), "C2: in-flight write body absent from memory files");
}

// =====================================================================
// D. 自动召回：被排除预设不扫描/不注入；允许预设正常；注册表身份兜底
// =====================================================================
{
  const root = tmp("zcm-preset-recall-");
  const cwd = tmp("zcm-preset-recallc-");
  const standardSession = sessionOf("sess-recall-standard", cwd, "standard");
  const codexSession = sessionOf("sess-recall-codex", cwd, "codex-ptc-lite");
  const recordedSession = sessionOf("sess-recall-recorded", cwd, undefined);
  recordedSession.__recordedPreset = "codex-ptc-lite";
  const standardAgent = agentOf(standardSession, "running");
  const codexAgent = agentOf(codexSession, "running");
  const recordedAgent = agentOf(recordedSession, "running");
  const allAgents = [standardAgent, codexAgent, recordedAgent];
  const agents = { list: () => allAgents, get: (id) => allAgents.find((a) => a.session.header.id === id) };
  const { ctx, reg, emitS, call } = makeCtx({ agents });
  mod.apply(ctx, {
    memoriesRoot: root,
    enabled: true,
    writeEnabled: true,
    promptStyle: "native",
    autoExtract: false,
    autoRecall: true,
    autoRecallSelector: "keyword",
    autoRecallMinChars: 2,
    autoRecallMaxFiles: 5,
  });
  const saved = await reg.tools.find((t) => t.name === "memory_save").execute(
    { title: "断网排查要点", description: "排查断网和代理工具 vgate0", body: "断网时先查 vgate0，再用 sing-box 的 2080 端口验证。", scope: "project" },
    execOf(standardAgent),
  );
  eq(saved?.ok, true, "D: seed recall memory");
  const excl = await call("POST", { excludedAgentPresets: ["codex-ptc-lite"] });
  eq(excl.status, 200, "D: exclude preset for recall");

  for (const [label, session, agent] of [["header", codexSession, codexAgent], ["registry-recorded", recordedSession, recordedAgent]]) {
    emitS(session, { type: "turn/start", seq: 1, data: { turn: 1 } });
    emitS(session, userEvent(2, "断网排查要点是什么？"));
    await tick(130);
    eq(agent._state.inserted.length, 0, "D: " + label + " excluded preset gets no recall injection");
    eq(agent._state.inserted.length, 0, "D: " + label + " inbox remains empty");
  }
  emitS(standardSession, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emitS(standardSession, userEvent(2, "断网排查要点是什么？"));
  await tick(130);
  eq(standardAgent._state.inserted.length, 1, "D: allowed preset still gets auto-recall");
  const recallText = standardAgent._state.inserted[0]?.message?.content?.[0]?.text || "";
  ok(recallText.includes("断网排查要点"), "D: allowed recall includes matching memory title", recallText.slice(0, 300));
  ok(!codexAgent._state.inserted.length && !recordedAgent._state.inserted.length, "D: excluded agents never receive the allowed recall");
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
if (!fails.length) {
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
}
process.exit(fails.length ? 1 : 0);
