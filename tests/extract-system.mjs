// B（v0.11）抽取 system 复用 Memory 规则 + Notes：
// - 含 when_to_save / applicable / durable（来自 Memory 段与 # Memory, notes and feedback）
// - 不含「用 Write 直接写 / mkdir」这类会让抽取器去找写工具的机制描述
// - JSON 输出约束在最后 300 字符内
// - 总长 ≤ 4500 字符（三条路径都验）
// 用法: node extract-system.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};

async function captureSystem(overrides, schemas) {
  const root = mkdtempSync(join(tmpdir(), "zcm-sysroot-"));
  const cwd = mkdtempSync(join(tmpdir(), "zcm-syscwd-"));
  const seen = [];
  const reg = { tools: [], handlers: new Map() };
  const ctx = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: {
      register: (d) => reg.tools.push(d),
      schemas: schemas || (() => [{ name: "memory_list", description: "list", parameters: { type: "object", properties: {} } }]),
      execute: async () => ({ ok: true, value: { message: "ok" } }),
    },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: {
      stream: async function* (opts) {
        seen.push({ system: String(opts.system || ""), tools: opts.tools });
        yield { type: "text-delta", text: JSON.stringify({ writes: [] }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    },
  };
  const cfg = {
    memoriesRoot: root,
    enabled: true,
    promptStyle: "native",
    autoExtractToolAgent: true,
    autoExtractNativeTools: true,
    ...overrides,
  };
  mod.apply(ctx, cfg);
  const emit = async (ev, ...args) => {
    for (const fn of reg.handlers.get(ev) || []) await fn(...args);
  };
  const session = { header: { id: "sess-sys", cwd, createdAt: "2026-12-05T09:00:00.000Z" } };
  const agent = {
    session,
    status: "idle",
    inbox: { nextTurn: [], nextStep: [] },
    model: { current: () => ({ provider: "mock", model: "mock-1" }) },
    whenIdle: () => Promise.resolve(),
    runMaintenance: async (fn) => fn(new AbortController().signal),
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
  for (let i = 0; i < 200 && !seen.length; i++) await new Promise((r) => setTimeout(r, 10));
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
  return seen[0] || { system: "", tools: undefined };
}

const cases = [
  ["native-tools", { autoExtractToolAgent: true, autoExtractNativeTools: true }],
  ["legacy-json", { autoExtractToolAgent: true, autoExtractNativeTools: false }],
  ["single-json", { autoExtractToolAgent: false }],
];
const lengths = {};
for (const [label, overrides] of cases) {
  const { system, tools } = await captureSystem(overrides);
  lengths[label] = system.length;
  check(system.length > 0, `${label}: no system captured`);
  check(system.includes("when_to_save"), `${label}: missing when_to_save`);
  check(system.includes("applicable"), `${label}: missing applicable`);
  check(system.includes("durable"), `${label}: missing durable`);
  check(system.length <= 4500, `${label}: system too long (${system.length})`);
  const tail = system.slice(-300);
  check(tail.includes('"writes"'), `${label}: JSON contract not within last 300 chars`, tail);
  check(tail.includes("Output strict JSON"), `${label}: JSON-only instruction not last`, tail);
  // 抽取器没有写工具：system 不能教它用 Write/mkdir（出现「不要用」是否定句，允许）。
  check(!/write to it directly with the Write tool/i.test(system), `${label}: leaked direct-write instructions`);
  check(!/do not run mkdir/i.test(system), `${label}: leaked mkdir instruction`);
  check(!/You have a persistent file-based memory/i.test(system), `${label}: leaked plugin memory header`);
  // G3（v0.12）：原生 `_di` 的角色句在最前，带窗口条数——缺它时模型更容易判空。
  check(
    system.startsWith("You are now acting as the memory extraction subagent."),
    `${label}: role sentence must lead the system prompt`,
    system.slice(0, 120),
  );
  check(system.includes("~2 messages above"), `${label}: role sentence should carry the window size`, system.slice(0, 260));
  // 角色/探索边界：不能把原生「Read/Grep/Bash 工具」段带进来。
  check(!/Available tools: Read, Grep, Glob/i.test(system), `${label}: leaked native tool inventory`);
  if (label === "native-tools") check(Array.isArray(tools) && tools.length > 0, "native path should declare tools");
}
console.log("system lengths:", JSON.stringify(lengths));

// 回退路径：配置仍是 native tools，但本会话没有 memory_* schema →
// runMemoryToolAgent 返回 null，必须用 legacy 协议 system（含 {"tool":"list"}），
// 不能继续发 EXTRACT_TOOLS_NATIVE（否则模型不知道单 JSON 动作格式）。
{
  const fb = await captureSystem({ autoExtractToolAgent: true, autoExtractNativeTools: true }, () => []);
  check(fb.system.length > 0, "fallback: no system captured");
  check(fb.system.includes('{"tool":"list"}'), "fallback must use legacy JSON-action protocol", fb.system.slice(-600));
  check(!fb.system.includes("一轮可以并行多个调用"), "fallback must not keep native tool instructions");
  check(fb.tools === undefined || !Array.isArray(fb.tools), "fallback should not declare tools");
}

if (fails.length) {
  console.error("FAIL extract-system");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS extract-system");
