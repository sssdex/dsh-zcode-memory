// 插件 mock-ctx 冒烟：确认 apply 能在无 DSH 环境下注册 section/tools/commands
// 用法: node smoke.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const reg = { sections: [], tools: [], commands: [], handlers: new Map() };
const ctx = {
  systemPrompt: { section: (o) => reg.sections.push(o) },
  tools: { register: (d) => reg.tools.push(d) },
  commands: { register: (c) => reg.commands.push(c) },
  on: (ev, fn) => { if (!reg.handlers.has(ev)) reg.handlers.set(ev, []); reg.handlers.get(ev).push(fn); },
  llm: { stream: async function* () {} },
};

const root = mkdtempSync(join(tmpdir(), "zcm-smoke-"));
const cfg = { memoriesRoot: root, enabled: true, promptStyle: "native" };
mod.apply(ctx, cfg);

const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); };

ok(reg.sections.length === 2, `sections=${reg.sections.length}`);
const sec = reg.sections.find((s) => s.name === "zcode-memory");
const dateSec = reg.sections.find((s) => s.name === "current-date");
ok(!!sec, "memory section missing");
ok(!!dateSec, "current-date section missing");
ok(sec.order === 8900, "section order");
ok(sec.interpolate === false, "interpolate false");
ok(/^Today's date is \d{4}-\d{2}-\d{2}\.$/.test(String(dateSec.text({}))), "date section text", dateSec.text({}));

// 空库：原生风格下应有指令文本、不抛错
const emptyText = sec.text({ agent: { session: { header: { cwd: process.cwd() } } } });
ok(typeof emptyText === "string" && emptyText.length > 200, "empty library text too short");

// 工具与命令清单
const toolNames = reg.tools.map((t) => t.name).sort();
const cmdNames = reg.commands.map((c) => c.name);
console.log("tools:", toolNames.join(", "));
console.log("commands:", cmdNames.join(", "));
console.log("events:", [...reg.handlers.keys()].join(", "));
ok(toolNames.includes("memory_save") && toolNames.includes("memory_read"), "core tools");

// 每个工具必须有 output schema 与 execute
for (const t of reg.tools) {
  ok(t.output && t.output.schema, `${t.name}: missing output.schema`);
  ok(typeof t.execute === "function", `${t.name}: missing execute`);
}

// 写入后索引与正文
const save = reg.tools.find((t) => t.name === "memory_save");
const exec = { agent: { session: { id: "sess-test", header: { cwd: process.cwd(), createdAt: new Date().toISOString() } } } };
const r = await save.execute({ title: "冒烟测试条目", description: "smoke", type: "project", body: "这是一条冒烟测试记忆。", scope: "project" }, exec);
ok(r && r.ok, "memory_save failed: " + JSON.stringify(r).slice(0, 300));
const txt = sec.text({ agent: { session: { header: { cwd: process.cwd() } } } });
ok(txt.includes("冒烟测试条目"), "index not injected after save");

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
try { rmSync(root, { recursive: true, force: true }); } catch {}
process.exit(fails.length ? 1 : 0);
