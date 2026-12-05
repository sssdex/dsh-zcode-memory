// v0.12 backlog 状态统一（对抗复查 P2 后续）：
// - 失败分支保留已成功窗口的 writes/written/lastWrites（不能一律清零）
// - 失败/abort/跳过都按当前游标重算 backlogCount/backlogThroughSeq（不留脏计数）
// - 最终 backlog 写 lastLimit（不再借用 lastSkipReason）
// - 多窗后失败时 lastPoison.throughSeq 指向失败窗末条（不是第一窗）
// - /memory status 与 memory_status 都能看见 backlog/lastLimit
// 用法: node backlog-state.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 400)}` : ""));
};

const cleanups = [];
const mkTmp = (p) => {
  const d = mkdtempSync(join(tmpdir(), p));
  cleanups.push(d);
  return d;
};

function makeCtx(stream) {
  const reg = { tools: [], commands: [], handlers: new Map() };
  const ctx = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: (d) => reg.tools.push(d), schemas: () => [{ name: "write" }] },
    commands: { register: (c) => reg.commands.push(c) },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: { stream },
  };
  return { reg, ctx };
}

function sessionFor(cwd) {
  return { header: { id: "sess-bl", cwd, createdAt: "2026-12-05T11:00:00.000Z" } };
}

function agentFor(session, runMaintenance) {
  return {
    session,
    status: "idle",
    inbox: { nextTurn: [], nextStep: [] },
    model: { current: () => ({ provider: "mock", model: "mock-1" }) },
    whenIdle: () => Promise.resolve(),
    runMaintenance: runMaintenance || (async (fn) => fn(new AbortController().signal)),
  };
}

const emit = async (reg, ev, ...args) => {
  for (const fn of reg.handlers.get(ev) || []) await fn(...args);
};

async function seedTurn(reg, session, tools = 29) {
  await emit(reg, "session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  await emit(reg, "session/event", session, {
    type: "user/message",
    seq: 2,
    data: {
      source: { kind: "user" },
      content: [{ type: "text", text: "请把这个回合里验证过的发布命令和产物目录都记到长期记忆，后面还要用。" }],
    },
  });
  let seq = 3;
  for (let i = 1; i <= tools; i++) {
    await emit(reg, "session/event", session, {
      type: "tool/result",
      seq: seq++,
      data: { turn: 1, message: { toolCallId: `c${i}`, content: [{ type: "text", text: `TOOL-${i}` }] } },
    });
  }
  return seq - 1; // 本回合末条 seq
}

function readState(root) {
  const f = join(root, "_extract-state.json");
  if (!existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return null;
  }
}

async function waitState(root, pred, ms = 4000) {
  const t0 = Date.now();
  for (;;) {
    const st = readState(root);
    if (st && pred(st)) return st;
    if (Date.now() - t0 > ms) return st;
    await new Promise((r) => setTimeout(r, 10));
  }
}

const baseCfg = (root) => ({
  memoriesRoot: root,
  enabled: true,
  writeEnabled: true,
  promptStyle: "native",
  autoExtractMaxMessages: 10,
  autoExtractToolAgent: false,
  autoExtractMinUserWords: 0,
  autoExtractMaxChars: 24000,
});

// 1. 失败分支（非 abort）：每个 job 第一窗成功、第二窗抛错。
//    writes/written 不能清零；backlog 按游标重算；连续 3 次失败后毒丸区间指向失败窗末条
//    （多窗 job 里不能退回第一窗的末条——那一段已经抽过了）。
{
  const root = mkTmp("zcm-bl-fail-");
  const cwd = mkTmp("zcm-bl-failcwd-");
  let calls = 0;
  const { reg, ctx } = makeCtx(async function* () {
    calls += 1;
    if (calls % 2 === 1) {
      yield {
        type: "text-delta",
        text: JSON.stringify({
          writes: [{ op: "create", title: `Window${calls}`, description: "d", body: "b", type: "project" }],
        }),
      };
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    throw new Error("mock window failure");
  });
  mod.apply(ctx, baseCfg(root));
  const session = sessionFor(cwd);
  const agent = agentFor(session);
  const lastSeq = await seedTurn(reg, session, 39);
  await emit(reg, "agent/turn-stopping", { agent, turn: 1 });
  const st1 = await waitState(root, (s) => s.lastOutcome === "failed");
  check(st1?.lastOutcome === "failed", "failure outcome recorded", st1?.lastOutcome);
  check(st1?.writes === 1 && st1?.written === 1, "failure must keep writes from the successful window", {
    writes: st1?.writes,
    written: st1?.written,
  });
  check(st1?.backlogCount === 30, `failure must report the remaining backlog (got ${st1?.backlogCount})`, st1);
  check(st1?.backlogThroughSeq === lastSeq, "failure backlog must run through the turn tail", st1?.backlogThroughSeq);
  check(st1?.lastLimit === "", "failure must not leave a stale lastLimit", st1?.lastLimit);
  check(Array.isArray(st1?.lastWrites) && st1.lastWrites.length === 1, "failure must keep lastWrites", st1?.lastWrites);

  // 再失败两次（同一回合）→ 毒丸。等待 extracting 结束再触发，避免被 startPending 的早退吞掉。
  for (let i = 0; i < 2; i++) {
    await new Promise((r) => setTimeout(r, 120));
    await emit(reg, "agent/turn-stopping", { agent, turn: 1 });
  }
  const st2 = await waitState(root, (s) => Number(s.lastPoison?.throughSeq) > 0);
  check(
    Number(st2?.lastPoison?.throughSeq) === 41,
    `poison must point at the failed window tail (41), not the already-extracted first window (got ${st2?.lastPoison?.throughSeq})`,
    st2?.lastPoison,
  );
}

// 2. abort 分支：第一窗成功后维护信号被中止。
//    abort 前已写入的计数与剩余 backlog 都必须落盘。
{
  const root = mkTmp("zcm-bl-abort-");
  const cwd = mkTmp("zcm-bl-abortcwd-");
  let calls = 0;
  let acRef = null;
  const { reg, ctx } = makeCtx(async function* () {
    calls += 1;
    if (calls === 1) {
      yield {
        type: "text-delta",
        text: JSON.stringify({
          writes: [{ op: "create", title: "AbortWindow", description: "d", body: "b", type: "project" }],
        }),
      };
      yield { type: "finish", reason: { kind: "stop" } };
      acRef?.abort();
      return;
    }
    // 后续重试挂起：不让它覆盖 abort 状态（测试只关心 abort 落盘）。
    await new Promise(() => {});
  });
  mod.apply(ctx, baseCfg(root));
  const session = sessionFor(cwd);
  const agent = agentFor(session, async (fn) => {
    const ctrl = new AbortController();
    acRef = ctrl;
    return fn(ctrl.signal);
  });
  const lastSeq = await seedTurn(reg, session);
  await emit(reg, "agent/turn-stopping", { agent, turn: 1 });
  const st = await waitState(root, (s) => s.lastOutcome === "aborted");
  check(st?.lastOutcome === "aborted", "abort outcome recorded", st?.lastOutcome);
  check(st?.writes === 1 && st?.written === 1, "abort must keep writes from completed windows", {
    writes: st?.writes,
    written: st?.written,
  });
  check(st?.backlogCount === 20, `abort must report the remaining backlog (got ${st?.backlogCount})`, st);
  check(st?.backlogThroughSeq === lastSeq, "abort backlog must run through the turn tail", st?.backlogThroughSeq);
  check(st?.lastLimit === "", "abort must not leave a stale lastLimit", st?.lastLimit);
}

// 3. 触顶 backlog 的可观测性 + 跳过清脏状态：
//    deadline 触顶写 lastLimit（不借 lastSkipReason）；随后同回合直写跳过把游标推过积压，
//    backlog 计数必须归零而不是继续显示旧值。
{
  const root = mkTmp("zcm-bl-limit-");
  const cwd = mkTmp("zcm-bl-limitcwd-");
  const realNow = Date.now;
  let calls = 0;
  const { reg, ctx } = makeCtx(async function* () {
    calls += 1;
    if (calls === 1) Date.now = () => realNow() + 400000;
    yield { type: "text-delta", text: JSON.stringify({ writes: [] }) };
    yield { type: "finish", reason: { kind: "stop" } };
  });
  mod.apply(ctx, baseCfg(root));
  const session = sessionFor(cwd);
  const agent = agentFor(session);
  const lastSeq = await seedTurn(reg, session);
  await emit(reg, "agent/turn-stopping", { agent, turn: 1 });
  const st1 = await waitState(root, (s) => s.lastOutcome === "backlog");
  Date.now = realNow;
  check(st1?.lastOutcome === "backlog", "deadline must be recorded as backlog", st1?.lastOutcome);
  check(st1?.lastLimit === "deadline", `deadline must be recorded in lastLimit (got ${st1?.lastLimit})`, st1);
  check(!st1?.lastSkipReason, "backlog must not borrow lastSkipReason", st1?.lastSkipReason);
  check(st1?.backlogCount === 20, `deadline backlog count should be 20 (got ${st1?.backlogCount})`, st1);

  // memory_status 工具：能看到积压与触顶原因。
  const statusTool = reg.tools.find((t) => t.name === "memory_status");
  const sr = await statusTool.execute({}, { agent: { session } });
  check(/积压/.test(String(sr?.message)), "memory_status must show backlog", sr?.message);
  check(/续抽触顶（deadline）/.test(String(sr?.message)), "memory_status must show lastLimit", sr?.message);

  // /memory status 命令：同样要显示。
  const cmd = reg.commands.find((c) => c.name === "memory");
  const cr = await cmd.handler({ rawInput: "status", agent: { session } });
  check(/积压/.test(String(cr?.text)), "/memory status must show backlog", cr?.text);
  check(/续抽触顶（deadline）/.test(String(cr?.text)), "/memory status must show lastLimit", cr?.text);

  // 同回合直写跳过：游标推到本回合末条，backlog 计数必须清掉。
  await emit(reg, "session/event", session, {
    type: "tool/call",
    seq: lastSeq + 1,
    data: { turn: 1, callId: "w1", name: "memory_save", arguments: "{}" },
  });
  await emit(reg, "agent/turn-stopping", { agent, turn: 1 });
  const st2 = await waitState(root, (s) => s.lastSkipReason === "direct-write");
  check(st2?.lastSkipReason === "direct-write", "same-turn direct write should skip extraction", st2?.lastSkipReason);
  check(st2?.backlogCount === 0 && st2?.backlogThroughSeq === 0, "skip past the backlog must clear stale backlog state", {
    backlogCount: st2?.backlogCount,
    backlogThroughSeq: st2?.backlogThroughSeq,
  });
  check(st2?.lastLimit === "", "skip past the backlog must clear lastLimit", st2?.lastLimit);
}

for (const d of cleanups) {
  try {
    rmSync(d, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

if (fails.length) {
  console.error("FAIL backlog-state");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS backlog-state");
