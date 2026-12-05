// A（v0.11）Memory Notes 段：native 风格逐字符注入 `# Memory, notes and feedback`，
// 位置在 Memory 段之后、索引块之前；writeEnabled=false 不注入；plugin 风格不重复英文 Notes。
// 用法: node memory-notes.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};

// G9 起规则在 system 段（zcode-memory-rules）、索引在 context 段（zcode-memory）；
// 这里按注册顺序拼回完整注入文本再断言（规则在前、索引在后）。
function runText(cfg, sessionHeader = { cwd: process.cwd() }) {
  const grabbed = [];
  const grab = (o) => {
    if (o.name === "zcode-memory" || o.name === "zcode-memory-rules") grabbed.push(o);
  };
  const ctx = {
    systemPrompt: { section: grab, context: grab },
    tools: { register: () => {} },
    commands: { register: () => {} },
    on: () => {},
    llm: { stream: async function* () {} },
  };
  mod.apply(ctx, cfg);
  const arg = { agent: { session: { header: sessionHeader } } };
  return grabbed.map((o) => String(o.text(arg))).join("\n\n");
}

const root = mkdtempSync(join(tmpdir(), "zcm-notes-"));
try {
  // 造一个带索引的项目目录：验证 Notes 排在 Memory 段之后、Contents 块之前。
  const hash = createHash("sha256").update("notes-identity", "utf8").digest("hex").slice(0, 16);
  const dir = join(root, "projects", `project-${hash}`, "memory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "MEMORY.md"), "- [项目事实](fact.md) — 一条索引\n");

  const base = { memoriesRoot: root, enabled: true, promptStyle: "native", workspaceIdentity: "notes-identity" };

  const text = runText(base);
  for (const needle of ["# Memory, notes and feedback", "applicable", "durable", "completed work", "planning"]) {
    check(text.includes(needle), `native notes missing: ${needle}`);
  }
  // 概念都在；段落本身只注入一次（原生文本里 applicable/durable 自然会出现多次）。
  const count = (s, n) => text.split(n).length - 1;
  check(count(text, "applicable") >= 1, "applicable missing");
  check(count(text, "durable") >= 1, "durable missing");
  check(count(text, "# Memory, notes and feedback") === 1, "notes header duplicated");

  const notesAt = text.indexOf("# Memory, notes and feedback");
  const memoryAt = text.indexOf("# Memory\n");
  const contentsAt = text.indexOf("Contents of ");
  check(memoryAt >= 0, "missing # Memory header");
  check(notesAt > memoryAt, "notes must come after Memory header");
  check(contentsAt > notesAt, "notes must come before the index block");

  // 逐字符抽查：原文用 em dash（U+2014），不是 " - "。
  check(text.includes("unless the user asks for them \u2014 work from the context"), "em dash text mismatch");

  // 只读模式：不教保存规则。
  const readonly = runText({ ...base, writeEnabled: false });
  check(!readonly.includes("# Memory, notes and feedback"), "notes must not appear when writeEnabled=false");
  check(!readonly.includes("Save only what is applicable and durable"), "saving rules leaked in read-only");

  // plugin 风格：已有中文等价提示，不重复英文 Notes。
  const plugin = runText({ ...base, promptStyle: "plugin" });
  check(!plugin.includes("# Memory, notes and feedback"), "plugin style must not include English notes");
  check(!plugin.includes("applicable: it would directly change"), "plugin style leaked English notes body");
  check(plugin.includes("只保存 applicable 且 durable"), "plugin style lost its Chinese equivalent");
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

if (fails.length) {
  console.error("FAIL memory-notes");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS memory-notes");
