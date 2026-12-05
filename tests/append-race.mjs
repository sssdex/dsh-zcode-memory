// N1 验收：memory_save 的新索引行走 O_APPEND 纯追加，外部进程同时追加的行不会被覆盖。
// 两个进程：子进程每 2ms 往 MEMORY.md 追加一行编号；父进程循环 memory_save 200 次。
// 判定：外部行编号必须连续（1..N 无缺口）、每条记忆索引行恰好一次。
// 用法: node append-race.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
const ctx = {
  systemPrompt: { section: (o) => reg.sections.push(o), context: (o) => reg.contexts.push(o) },
  tools: { register: (d) => reg.tools.push(d) },
  commands: { register: (c) => reg.commands.push(c) },
  on: (ev, fn) => { if (!reg.handlers.has(ev)) reg.handlers.set(ev, []); reg.handlers.get(ev).push(fn); },
  llm: { stream: async function* () {} },
};

const root = mkdtempSync(join(tmpdir(), "zcm-race-"));
const cfg = { memoriesRoot: root, enabled: true };
mod.apply(ctx, cfg);
const save = reg.tools.find((t) => t.name === "memory_save");
const exec = { agent: { session: { id: "sess-race", header: { cwd: process.cwd(), createdAt: new Date().toISOString() } } } };

const first = await save.execute({ title: "race seed", description: "seed", body: "seed body", scope: "project" }, exec);
if (!first.ok) {
  console.log("FAIL seed save:", JSON.stringify(first));
  process.exit(1);
}

const dir = join(root, "projects");
const projectDir = dirname(first.file);
const mem = join(projectDir, "MEMORY.md");

// 子进程：持续追加外部行（模拟 ZCode 直写 MEMORY.md）。
const childCode = `
const fs = require("node:fs");
const p = process.argv[1];
let i = 0;
const t = setInterval(() => { i += 1; try { fs.appendFileSync(p, "- EXTERNAL " + i + "\\n"); } catch {} }, 2);
setTimeout(() => { clearInterval(t); process.stdout.write(String(i)); process.exit(0); }, 4000);
`;
const child = spawn(process.execPath, ["-e", childCode, mem], { stdio: ["ignore", "pipe", "inherit"] });
let externalCount = 0;
const done = new Promise((resolve) => {
  child.stdout.on("data", (b) => (externalCount = Number(String(b).trim()) || externalCount));
  child.on("exit", resolve);
});

const N = 200;
let failed = 0;
for (let i = 1; i <= N; i++) {
  const r = await save.execute(
    { title: `race ${i}`, description: `race item ${i}`, body: `body ${i}`, scope: "project" },
    exec,
  );
  if (!r.ok) {
    failed += 1;
    if (failed <= 3) console.log("save failed:", r.message);
  }
}
await done;

const text = readFileSync(mem, "utf8");
const external = [...text.matchAll(/^- EXTERNAL (\d+)$/gm)].map((m) => Number(m[1]));
const gaps = [];
for (let i = 1; i <= externalCount; i++) if (!external.includes(i)) gaps.push(i);
const memLines = new Map();
for (const m of text.matchAll(/^- \[race (\d+)\]/gm)) memLines.set(Number(m[1]), (memLines.get(Number(m[1])) || 0) + 1);
const dupes = [...memLines].filter(([, n]) => n > 1).map(([k]) => k);
const missing = [];
for (let i = 1; i <= N; i++) if (!memLines.has(i)) missing.push(i);

const fails = [];
if (externalCount < 10) fails.push(`external writer only wrote ${externalCount} lines (test ineffective)`);
if (gaps.length) fails.push(`external lines lost: ${gaps.slice(0, 10).join(",")}${gaps.length > 10 ? "…" : ""}`);
if (failed) fails.push(`memory_save failures: ${failed}/${N}`);
if (missing.length) fails.push(`missing index lines: ${missing.slice(0, 10).join(",")}${missing.length > 10 ? "…" : ""}`);
if (dupes.length) fails.push(`duplicate index lines: ${dupes.slice(0, 10).join(",")}`);

console.log(`external=${externalCount} kept=${external.length} saves=${N - failed}/${N}`);
console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
try {
  rmSync(root, { recursive: true, force: true });
} catch {}
process.exit(fails.length ? 1 : 0);
