// 插件 mock-ctx 冒烟：确认 apply 能在无 DSH 环境下注册 section/tools/commands
// 用法: node smoke.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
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

ok(reg.sections.length === 3, `sections=${reg.sections.length}`);
const sec = reg.sections.find((s) => s.name === "zcode-memory");
const rulesSec = reg.sections.find((s) => s.name === "zcode-memory-rules");
const dateSec = reg.sections.find((s) => s.name === "current-date");
ok(!!sec, "memory section missing");
ok(!!rulesSec, "memory rules section missing");
ok(!!dateSec, "current-date section missing");
ok(sec.order === 8900, "section order");
ok(rulesSec.order === 8890, "rules section order");
ok(sec.interpolate === false && rulesSec.interpolate === false, "interpolate false");
// injectDate 默认关：DSH standard preset 的 dsh-time-context 已注入带日期的时间快照。
ok(dateSec.text({}) === "", "date section must be empty by default", dateSec.text({}));

// context 通道：systemPrompt.context 存在时应注册为 required 快照，不再注册 section。
const reg2 = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
const ctx2 = {
  systemPrompt: {
    section: (o) => reg2.sections.push(o),
    context: (o) => reg2.contexts.push(o),
  },
  tools: { register: (d) => reg2.tools.push(d) },
  commands: { register: (c) => reg2.commands.push(c) },
  on: (ev, fn) => { if (!reg2.handlers.has(ev)) reg2.handlers.set(ev, []); reg2.handlers.get(ev).push(fn); },
  llm: { stream: async function* () {} },
};
const root2 = mkdtempSync(join(tmpdir(), "zcm-smoke2-"));
mod.apply(ctx2, { memoriesRoot: root2, enabled: true, injectDate: true });
// G9：规则段永远走 system section；只有索引随通道变化。
ok(reg2.sections.length === 1, `context mode should register only the rules section (got ${reg2.sections.length})`);
ok(reg2.sections[0]?.name === "zcode-memory-rules", "rules section must stay on the system channel");
ok(reg2.contexts.length === 2, `contexts=${reg2.contexts.length}`);
const memCtx = reg2.contexts.find((c) => c.name === "zcode-memory");
const dateCtx = reg2.contexts.find((c) => c.name === "current-date");
ok(!!memCtx && !!dateCtx, "context entries missing");
ok(memCtx.order === 155 && dateCtx.order === 150, "context order");
ok(memCtx.required === true && dateCtx.required === true, "context required");
ok(memCtx.interpolate === false && dateCtx.interpolate === false, "context interpolate false");
ok(/^Today's date is \d{4}-\d{2}-\d{2}\.$/.test(String(dateCtx.text({}))), "date context text", dateCtx.text({}));
// memo：同一 step 的第二次求值命中缓存，返回同一文本。
const c1 = memCtx.text({ agent: { session: { header: { cwd: process.cwd() } } } });
const c2 = memCtx.text({ agent: { session: { header: { cwd: process.cwd() } } } });
ok(c1 === c2, "context memo mismatch");
try { rmSync(root2, { recursive: true, force: true }); } catch {}

// 空库：规则段仍在 system（指令文本），索引段为空（原生不注入空 Contents 块）。
const emptyRules = rulesSec.text({ agent: { session: { header: { cwd: process.cwd() } } } });
const emptyText = sec.text({ agent: { session: { header: { cwd: process.cwd() } } } });
ok(typeof emptyRules === "string" && emptyRules.length > 200, "rules text too short");
ok(emptyText === "", "empty library must not inject an index block");

// 工具与命令清单
const toolNames = reg.tools.map((t) => t.name).sort();
const cmdNames = reg.commands.map((c) => c.name);
console.log("tools:", toolNames.join(", "));
console.log("commands:", cmdNames.join(", "));
console.log("events:", [...reg.handlers.keys()].join(", "));
ok(toolNames.includes("memory_save") && toolNames.includes("memory_read"), "core tools");

// 只读工具标记并发安全；写工具不标记（默认排他）。
for (const n of ["memory_recall", "memory_read", "memory_list", "memory_status"]) {
  const t = reg.tools.find((x) => x.name === n);
  ok(!!t && t.isConcurrencySafe?.() === true, `${n}: isConcurrencySafe`);
}
for (const n of ["memory_save", "memory_update", "memory_delete", "memory_reindex"]) {
  const t = reg.tools.find((x) => x.name === n);
  ok(!!t && t.isConcurrencySafe === undefined, `${n}: must stay exclusive`);
}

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
