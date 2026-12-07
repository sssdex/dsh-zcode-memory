// P2（2026-12-05）native 风格必须也读 indexBudgetChars / indexMaxLines：
//   默认值就是原生值（200 行 / 25,000 字符），所以不配置时输出与基线逐字符相同。
//   0 = 不限（与 plugin 风格语义一致）。
// 用法: node index-budget.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, utimesSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};

async function render(cfg, md) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "zcm-bud-")));
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "zcm-bud-cwd-")));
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
  mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native", agentMemoryStorageRoot: root, ...cfg });
  const session = { header: { id: `sess-bud-${Math.random().toString(36).slice(2)}`, cwd, createdAt: "2026-12-05T10:00:00.000Z" } };
  const save = reg.tools.find((t) => t.name === "memory_save");
  const saved = await save.execute({ title: "Seed", description: "seed", body: "seed body", scope: "project" }, { agent: { session } });
  if (!saved?.ok) {
    console.error("FAIL index-budget: seed save failed", saved);
    process.exit(1);
  }
  const projRoot = join(root, "projects");
  const projectDir = join(projRoot, readdirSync(projRoot)[0], "memory");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "MEMORY.md"), typeof md === "function" ? md(projectDir) : md, "utf8");
  // agent memory 是另一套子系统的 MEMORY.md：同一组 indexMaxLines/indexBudgetChars 也作用于它。
  if (cfg.agentMemoryEnabled && cfg.agentMemoryScope === "user" && cfg.agentMemoryName) {
    const agentDir = join(root, "agent-memory", cfg.agentMemoryName);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "MEMORY.md"),
      Array.from({ length: 250 }, (_, k) => `- [m-${k + 1}](${k + 1}.md) — t${k + 1}`).join("\n"),
      "utf8",
    );
  }
  const idx = reg.contexts.find((c) => c.name === "zcode-memory");
  const text = String(idx?.text({ agent: { session } }) || "");
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
  return { text, projectDir };
}

const manyLines = (n, pad = "") => Array.from({ length: n }, (_, k) => `- [m-${k + 1}](${k + 1}.md) — t${k + 1}${pad}`).join("\n");
// 统计只能看正文：WARNING 会回显下一行预览，不排除会把预览算成「可见条目」。
const noWarn = (text) => {
  const k = text.lastIndexOf("\n\n> WARNING:");
  return k < 0 ? text : text.slice(0, k);
};
const countEntries = (text) => [...noWarn(text).matchAll(/\((\d+)\.md\)/g)].length;
const bodyOf = (text) => {
  const i = noWarn(text).indexOf("conversations):\n\n");
  return i < 0 ? noWarn(text) : noWarn(text).slice(i + "conversations):\n\n".length);
};

// --- 1. 默认配置 + 未超限索引 → 与原生逐字符一致（锁死「不破坏对齐」） ---
{
  const small = "- [Alpha](alpha.md) — a\n- [Beta](beta.md) — b";
  const { text, projectDir } = await render({}, small);
  const expect = `Contents of ${join(projectDir, "MEMORY.md")} (user's auto-memory, persists across conversations):\n\n${small}`;
  check(text === expect, "1: 默认配置下 native 索引必须与基线逐字符相同", { got: text.slice(0, 400), want: expect.slice(0, 400) });
}

// --- 2. native + indexBudgetChars=500 → 按字符裁剪并带 WARNING ---
{
  const { text } = await render({ indexBudgetChars: 500 }, manyLines(40, " 补足一些长度用字符 abcdef"));
  const u = bodyOf(text);
  check(u.length <= 500, `2: 字符预算 500 未生效（正文字符 ${u.length}）`);
  check(u.split("\n").every((l) => /^- \[m-\d+\]\(\d+\.md\)/.test(l)), "2: 裁剪必须在整行边界（不得切半行）", u.slice(-120));
  check(text.includes("limit: 500 bytes"), "2: WARNING 应报出 500 字符上限", text.slice(-260));
  check(text.includes("index entries are too long"), "2: 字符超限的 WARNING 分支");
}

// --- 3. indexMaxLines=0 → 不限行数（250 行全可见，无 WARNING） ---
{
  const { text } = await render({ indexMaxLines: 0 }, manyLines(250));
  const n = countEntries(text);
  check(n === 250, `3: indexMaxLines=0 应不限行（实际 ${n} 条）`, text.slice(-260));
  check(!text.includes("WARNING"), "3: 不限行时不应出现 WARNING");
}

// --- 4. 两个键都设 0 → 完全不裁剪 ---
{
  const { text } = await render({ indexMaxLines: 0, indexBudgetChars: 0 }, manyLines(250));
  const n = countEntries(text);
  check(n === 250, `4: 双 0 应完全不裁剪（实际 ${n} 条）`);
  check(!text.includes("WARNING"), "4: 双 0 不应出现 WARNING");
}

// --- 5. indexMaxLines=50（native 顺序）→ 只注入 50 行 ---
{
  const { text } = await render({ indexMaxLines: 50, indexTruncateOrder: "native" }, manyLines(250));
  const n = countEntries(text);
  check(n === 50, `5: indexMaxLines=50 应只保留 50 行（实际 ${n}）`);
  check(text.includes("250 lines (limit: 50)"), "5: WARNING 应报 50 行上限", text.slice(-260));
}

// --- 6. plugin 风格 indexMaxLines=0 → 同样不限（语义一致） ---
{
  const { text } = await render({ promptStyle: "plugin", indexMaxLines: 0 }, manyLines(250));
  const n = countEntries(text);
  check(n === 250, `6: plugin 风格 indexMaxLines=0 应不限行（实际 ${n}）`, text.slice(-260));
}

// --- 7. plugin 风格超限也按 mtime 保留最新；WARNING 的行数按实际注入报 ---
{
  const { text } = await render({ promptStyle: "plugin", indexMaxLines: 200 }, (dir) => {
    const out = [];
    for (let i = 1; i <= 250; i++) {
      const f = join(dir, `${i}.md`);
      writeFileSync(f, "x", "utf8");
      const d = new Date(Date.UTC(2026, 0, 1) + i * 60000);
      utimesSync(f, d, d);
      out.push(`- [m-${i}](${i}.md) — t${i}`);
    }
    return out.join("\n");
  });
  const n = countEntries(text);
  check(n === 200, `7: plugin 风格应保留 200 行（实际 ${n}）`);
  check(text.includes("(250.md)"), "7: plugin 风格最新条目必须可见", text.slice(-200));
  check(!text.includes("(1.md)"), "7: plugin 风格最旧条目应被裁", text.slice(0, 260));
  check(text.includes("本次注入 200 行"), "7: WARNING 行数应按实际注入报（200）", text.slice(-300));
  check(text.includes("源索引 250 行"), "7: WARNING 应同时标注源索引行数", text.slice(-300));
}

// --- 8. agent memory 的 ## MEMORY.md 索引也受同一组上限约束 ---
{
  const { text } = await render(
    { agentMemoryEnabled: true, agentMemoryScope: "user", agentMemoryName: "probe-agent" },
    "",
  );
  check(text.includes("## MEMORY.md"), "8: 应注入 agent memory 索引段", text.slice(0, 120));
  const n = countEntries(text);
  check(n === 200, `8: agent 索引超 250 行应只保留 200 行（实际 ${n}）`);
  check(text.includes("(250.md)"), "8: agent 索引最新条目必须可见", text.slice(-200));
}

// --- 9. plugin 风格：字符预算裁剪必须保住「位置在中间、刚更新」的条目 ---
// clipLinesSmart 的首尾保留会把中间整段丢掉（更新老条目后 mtime 最新但位置在中间）。
{
  const { text } = await render({ promptStyle: "plugin", indexBudgetChars: 300 }, (dir) => {
    const out = [];
    for (let i = 1; i <= 20; i++) {
      const f = join(dir, `${i}.md`);
      writeFileSync(f, "x", "utf8");
      const d = new Date(Date.UTC(2026, 0, 1) + (i === 10 ? 999 : i) * 60000);
      utimesSync(f, d, d);
      out.push(`- [m-${i}](${i}.md) — t${i}${"-".repeat(20)}`);
    }
    return out.join("\n");
  });
  check(text.includes("(10.md)"), "9: plugin 字符预算裁剪必须保住「中间位置、刚更新」的条目", text.slice(-400));
  check(text.length <= 1200, `9: 预算 300 下注入不应爆炸（实际 ${text.length}）`);
}

// --- 10. 索引行总长 ≤ 200 字符：标题更长时压缩描述，而不是整行超预算 ---
// 25k 字符预算下，单行长度直接决定能装多少条（原生提示词要求「一行约 200 字符」）。
{
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "zcm-bud-line-")));
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "zcm-bud-line-cwd-")));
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
  mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native", agentMemoryStorageRoot: root });
  const session = { header: { id: "sess-bud-line", cwd, createdAt: "2026-12-07T10:00:00.000Z" } };
  const save = reg.tools.find((t) => t.name === "memory_save");
  const title = "索引行总长上限测试标题".repeat(2); // 22 字
  const description = "描述".repeat(200); // 400 字，远超旧的 160 字截断
  const saved = await save.execute({ title, description, body: "body", scope: "project" }, { agent: { session } });
  check(saved?.ok, "10: memory_save 应成功", saved);
  const projRoot = join(root, "projects");
  const dir = join(projRoot, readdirSync(projRoot)[0], "memory");
  const md = readFileSync(join(dir, "MEMORY.md"), "utf8");
  const line = md.split(/\r?\n/).find((l) => l.startsWith("- [") && l.includes("索引行总长上限测试标题"));
  check(!!line, "10: 索引行应存在", md.slice(0, 200));
  if (line) {
    check(line.length <= 200, `10: 索引行应 ≤200 字符（实际 ${line.length}）`, line);
    check(line.includes("描述描述"), "10: 描述仍应有内容", line);
  }
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
}

// --- 11: indexLine 的标题也受 200 预算约束，且不能切坏代理对 ---
{
  const { indexLine, INDEX_LINE_MAX_CHARS } = await import(new URL("../lib/index-render.mjs", import.meta.url).href);
  const longTitle = indexLine({ title: "T".repeat(300), slug: "s", description: "D".repeat(300) });
  check(longTitle.length <= INDEX_LINE_MAX_CHARS, `11: 长标题整行应 ≤200（实际 ${longTitle.length}）`, longTitle.slice(0, 80));
  check(longTitle.startsWith("- [") && longTitle.includes("](s.md)"), "11: 长标题仍保留链接语法", longTitle.slice(0, 60));
  const emoji = indexLine({ title: "emoji", slug: "e", description: "😀".repeat(150) });
  check(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji), "11: 不能留下孤立高位代理", emoji.slice(-20));
  check(emoji.length <= INDEX_LINE_MAX_CHARS, `11: emoji 行应 ≤200（实际 ${emoji.length}）`, emoji.length);
  // 超长 slug：链接目标不能截断（会指向不存在的文件），明确允许 >200，但链接必须完整。
  const longSlug = "s".repeat(300);
  const slugLine = indexLine({ title: "标题", slug: longSlug, description: "d" });
  check(slugLine.includes(`](${longSlug}.md)`), "11: 超长 slug 保留完整链接（允许 >200）", slugLine.length);
  check(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(slugLine), "11: 超长 slug 不产生孤立代理", null);
}

if (fails.length) {
  console.error("FAIL index-budget");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS index-budget");
