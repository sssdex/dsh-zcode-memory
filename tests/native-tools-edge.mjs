// N5 边界：真 tool-calling 抽取的异常流契约。
// 覆盖：重复 callId 改写、部分结果缺失、execute 抛错、finish=tool-calls 无 block、
//       预置 aborted 不发请求、单轮 >6 调用截断。
// 用法: node native-tools-edge.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const BASE = { enabled: true, promptStyle: "native", autoExtractAgentRounds: 2 };
const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 400)}` : ""));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toolCall(id, name, args) {
  return { type: "block-end", index: 0, block: { type: "tool-call", id, name, arguments: args } };
}
function textBlock(text) {
  return { type: "block-end", index: 0, block: { type: "text", text } };
}
function finish(kind) {
  return { type: "finish", reason: { kind } };
}
const writesEmpty = () => [textBlock('{"writes":[]}'), finish("stop")];

// 跑一个场景：返回 { state, root, memDir, rounds }；rounds 记录每次 llm 请求的 options。
async function scenario({ llm, tools, signal, cfg = {} }) {
  const root = mkdtempSync(join(tmpdir(), "zcm-edge-"));
  const cwd = mkdtempSync(join(tmpdir(), "zcm-edgecwd-"));
  const rounds = [];
  const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
  const defTools = {
    register: (d) => reg.tools.push(d),
    schemas: () => [
      { name: "memory_list", description: "l", parameters: { type: "object" } },
      { name: "memory_read", description: "r", parameters: { type: "object" } },
    ],
    execute:
      tools?.execute ||
      (async ({ calls }) => ({
        results: calls.map((c) => ({
          callId: c.id,
          result: { isError: false, value: null, content: [{ type: "text", text: `R:${c.id}:${c.arguments}` }] },
        })),
        additionalContexts: [],
        concluded: false,
      })),
  };
  // DSH 0.2.3+ 用 ctx.tools.getAll()；同一份定义覆盖新路径（schemas 保留以测回退）。
  defTools.getAll = defTools.schemas;
  const ctx = {
    systemPrompt: { section: (o) => reg.sections.push(o), context: (o) => reg.contexts.push(o) },
    tools: defTools,
    commands: { register: (c) => reg.commands.push(c) },
    get: () => undefined,
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: {
      stream: async function* (opts) {
        rounds.push({ tools: (opts.tools || []).map((t) => t.name), messages: opts.messages });
        for (const ch of llm(rounds.length)) yield ch;
      },
    },
  };
  mod.apply(ctx, { ...BASE, ...cfg, memoriesRoot: root });

  const emit = (ev, ...args) => {
    for (const fn of reg.handlers.get(ev) || []) fn(...args);
  };
  const session = { header: { id: `sess-edge-${Math.random().toString(36).slice(2, 8)}`, cwd, createdAt: "2026-12-05T10:00:00.000Z" } };
  const agent = {
    session,
    status: "idle",
    inbox: { nextTurn: [], nextStep: [] },
    model: { current: () => ({ provider: "mock", model: "mock-1" }) },
    whenIdle: () => Promise.resolve(),
    runMaintenance: async (fn) => fn(signal || new AbortController().signal),
  };
  emit("session/event", session, { type: "turn/start", seq: 1, data: { turn: 1 } });
  emit("session/event", session, {
    type: "user/message",
    seq: 2,
    data: { source: { kind: "user" }, content: [{ type: "text", text: "这个项目的部署脚本路径是 scripts/deploy.ps1，请记住。" }] },
  });
  emit("session/event", session, {
    type: "assistant/message",
    seq: 3,
    data: { turn: 1, message: { content: [{ type: "text", text: "已确认部署脚本是 scripts/deploy.ps1。" }] } },
  });
  emit("agent/turn-stopping", { agent, turn: 1 });

  const stFile = join(root, "_extract-state.json");
  let st = null;
  for (let i = 0; i < 100; i++) {
    if (existsSync(stFile)) {
      try {
        st = JSON.parse(readFileSync(stFile, "utf8"));
        if (st.lastRunAt) break;
      } catch {
        /* mid-write */
      }
    }
    await sleep(30);
  }
  await sleep(50);
  if (existsSync(stFile)) st = JSON.parse(readFileSync(stFile, "utf8"));
  const cursor = st?.cursorBySession?.[session.header.id]?.seq ?? 0;
  return { st, cursor, rounds, root };
}

function toolMsgs(round, n) {
  const msgs = round?.messages || [];
  const assistant = msgs.find((m) => m.role === "assistant" && m.content?.some((b) => b.type === "tool-call"));
  return {
    assistant,
    calls: assistant?.content.filter((b) => b.type === "tool-call") || [],
    tools: msgs.filter((m) => m.role === "tool"),
  };
}

// ---------- 1. 重复 callId：必须改写为唯一 id，结果不能错配 ----------
{
  const executed = [];
  const r = await scenario({
    tools: {
      execute: async ({ calls }) => {
        executed.push(...calls.map((c) => `${c.id}|${c.arguments}`));
        return {
          results: calls.map((c) => ({
            callId: c.id,
            result: { isError: false, value: null, content: [{ type: "text", text: `R:${c.arguments}` }] },
          })),
          additionalContexts: [],
          concluded: false,
        };
      },
    },
    llm: (round) =>
      round === 1
        ? [
            toolCall("dupA", "memory_list", '{"q":"same"}'),
            toolCall("dupA", "memory_list", '{"q":"same"}'),
            toolCall("dupB", "memory_list", '{"q":"one"}'),
            toolCall("dupB", "memory_list", '{"q":"two"}'),
            finish("tool-calls"),
          ]
        : writesEmpty(),
  });
  const { calls, tools } = toolMsgs(r.rounds[1], 4);
  const callIds = calls.map((c) => c.id);
  const toolIds = tools.map((m) => m.toolCallId);
  check(new Set(callIds).size === callIds.length, "duplicate callId must be rewritten in assistant message", callIds);
  check(new Set(toolIds).size === toolIds.length, "tool results must use unique ids", toolIds);
  check(calls.length === 4 && tools.length === 4, "all four calls keep a paired result", { calls: calls.length, tools: tools.length });
  check(executed.length === 3, "same-args duplicate executes once; different args execute separately", executed);
  // 第二个 dupA（同参数）必须是错误结果；两个 dupB 各自拿到自己的结果。
  const texts = tools.map((m) => ({ err: m.isError, t: m.content?.[0]?.text }));
  check(texts.filter((x) => x.err === true).length === 1, "only the same-args duplicate is an error", texts);
  check(texts.some((x) => x.t?.includes('"one"')), "dupB first result delivered", texts);
  check(texts.some((x) => x.t?.includes('"two"')), "dupB second result delivered", texts);
  try { rmSync(r.root, { recursive: true, force: true }); } catch {}
}

// ---------- 2. execute 只返回部分结果：缺失的调用必须补错误结果 ----------
{
  const r = await scenario({
    tools: {
      execute: async ({ calls }) => ({
        results: [
          {
            callId: calls[0].id,
            result: { isError: false, value: null, content: [{ type: "text", text: "OK-FIRST" }] },
          },
        ],
        additionalContexts: [],
        concluded: false,
      }),
    },
    llm: (round) =>
      round === 1
        ? [toolCall("p1", "memory_list", "{}"), toolCall("p2", "memory_read", '{"name":"x"}'), finish("tool-calls")]
        : writesEmpty(),
  });
  const { tools } = toolMsgs(r.rounds[1], 2);
  check(tools.length === 2, "both calls have results", tools.length);
  const second = tools.find((m) => m.toolCallId === "p2");
  check(second?.isError === true && String(second.content?.[0]?.text).includes("没有返回结果"), "missing result becomes isError", second);
  try { rmSync(r.root, { recursive: true, force: true }); } catch {}
}

// ---------- 3. execute 抛错：所有 fresh 调用得到错误结果，抽取仍可完成 ----------
{
  const r = await scenario({
    tools: {
      execute: async () => {
        throw new Error("mock execute boom");
      },
    },
    llm: (round) => (round === 1 ? [toolCall("e1", "memory_list", "{}"), toolCall("e2", "memory_read", '{"name":"y"}'), finish("tool-calls")] : writesEmpty()),
  });
  const { tools } = toolMsgs(r.rounds[1], 2);
  check(tools.length === 2 && tools.every((m) => m.isError === true), "execute throw marks every fresh call isError", tools.map((m) => m.isError));
  check(String(tools[0]?.content?.[0]?.text).includes("execute boom"), "failure reason fed back", tools[0]?.content);
  check(r.st.lastOutcome === "empty" && r.cursor === 3, "extraction completes after tool failure", { out: r.st.lastOutcome, cursor: r.cursor });
  try { rmSync(r.root, { recursive: true, force: true }); } catch {}
}

// ---------- 4. finish=tool-calls 但无 block：抛错、不推进游标 ----------
{
  const r = await scenario({ llm: () => [finish("tool-calls")] });
  check(r.rounds.length === 1, "only one request attempted", r.rounds.length);
  check(r.st.lastOutcome === "failed", "failed outcome recorded", r.st.lastOutcome);
  check(/no tool-call block/.test(String(r.st.lastError)), "protocol error surfaced", r.st.lastError);
  check(r.cursor === 0, "cursor must not advance", r.cursor);
  try { rmSync(r.root, { recursive: true, force: true }); } catch {}
}

// ---------- 5. 预置 aborted signal：不发起 LLM 请求 ----------
{
  const ac = new AbortController();
  ac.abort();
  const r = await scenario({ signal: ac.signal, llm: (n) => (n === 1 ? [finish("stop")] : writesEmpty()) });
  check(r.rounds.length === 0, "no llm request when signal already aborted", r.rounds.length);
  check(r.st.lastOutcome === "aborted", "aborted outcome recorded", r.st.lastOutcome);
  check(r.cursor === 0, "cursor must not advance on abort", r.cursor);
  try { rmSync(r.root, { recursive: true, force: true }); } catch {}
}

// ---------- 6. 单轮 8 个调用：全配对，前 6 个执行，后 2 个标为跳过 ----------
{
  const r = await scenario({
    llm: (round) =>
      round === 1
        ? [
            ...Array.from({ length: 8 }, (_, i) => toolCall(`m${i + 1}`, "memory_list", `{"i":${i + 1}}`)),
            finish("tool-calls"),
          ]
        : writesEmpty(),
  });
  const { calls, tools } = toolMsgs(r.rounds[1], 8);
  check(calls.length === 8 && tools.length === 8, "all eight calls keep a paired result", { calls: calls.length, tools: tools.length });
  check(calls.every((c, i) => c.id === `m${i + 1}`), "call order preserved", calls.map((c) => c.id));
  const overCap = tools.filter((m) => String(m.content?.[0]?.text).includes("超过 6"));
  check(overCap.length === 2 && overCap.every((m) => m.isError === true), "calls beyond six are skipped with an error result", overCap.length);
  check(tools.slice(0, 6).every((m) => m.isError === false), "first six execute", tools.slice(0, 6).map((m) => m.isError));
  try { rmSync(r.root, { recursive: true, force: true }); } catch {}
}

// ---------- 7. 旧版单调用 execute（无 batch.results）：自动退回 JSON 动作模式 ----------
// 注意：这条会置位模块级 nativeToolsUnsupported，必须放在最后。
{
  const r = await scenario({
    tools: {
      // dsh < 0.2.2-rc.3 的形状：单个 result，没有 results 数组。
      execute: async ({ calls }) => ({ callId: calls[0]?.id, result: { isError: true, content: [{ type: "text", text: "UNKNOWN_TOOL" }] } }),
    },
    llm: (round) =>
      round === 1
        ? [toolCall("l1", "memory_list", "{}"), finish("tool-calls")]
        : [
            textBlock(
              JSON.stringify({
                writes: [
                  {
                    op: "create",
                    title: "Legacy Fallback",
                    description: "legacy path",
                    type: "project",
                    body: "fallback wrote this",
                  },
                ],
              }),
            ),
            finish("stop"),
          ],
  });
  const { readdirSync } = await import("node:fs");
  const proj = join(r.root, "projects");
  let files = [];
  if (existsSync(proj)) {
    for (const d of readdirSync(proj)) {
      const m = join(proj, d, "memory");
      if (existsSync(m)) files = readdirSync(m).filter((f) => f.endsWith(".md") && f !== "MEMORY.md");
    }
  }
  check(r.rounds.length === 2, "legacy fallback runs one JSON-agent round", r.rounds.length);
  check(files.length === 1 && readFileSync(join(proj, readdirSync(proj)[0], "memory", files[0]), "utf8").includes("fallback wrote this"), "legacy fallback still writes memory", files);
  try { rmSync(r.root, { recursive: true, force: true }); } catch {}
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
process.exit(fails.length ? 1 : 0);
