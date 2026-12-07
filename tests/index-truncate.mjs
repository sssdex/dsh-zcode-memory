// P1（2026-12-05）索引超限时保留哪一段：
//   indexTruncateOrder="newest"（默认）→ 按记忆文件 mtime 从新到旧保留，结构行不裁，
//     保留行仍按原文件顺序输出（追加写的最新条目不会掉出注入）。
//   indexTruncateOrder="native"        → 保留前 N 行（zcode.cjs 行为，逐字符对齐，可回退）。
// 用法: node index-truncate.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};

const BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
const at = (i) => {
  const d = new Date(BASE_MS + i * 60000);
  return d;
};

// 走真实注入路径：apply → memory_save 建项目目录 → 覆写 MEMORY.md → 取 context 段文本。
async function render(cfg, build) {
  const root = mkdtempSync(join(tmpdir(), "zcm-trunc-"));
  const cwd = mkdtempSync(join(tmpdir(), "zcm-trunc-cwd-"));
  const reg = { sections: [], contexts: [], tools: [], commands: [], handlers: new Map() };
  const ctx = {
    systemPrompt: {
      section: (o) => reg.sections.push(o),
      context: (o) => reg.contexts.push(o),
    },
    tools: { register: (d) => reg.tools.push(d), schemas: () => [{ name: "write" }] },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!reg.handlers.has(ev)) reg.handlers.set(ev, []);
      reg.handlers.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native", ...cfg });
  const session = { header: { id: `sess-trunc-${Math.random().toString(36).slice(2)}`, cwd, createdAt: "2026-12-05T10:00:00.000Z" } };
  const save = reg.tools.find((t) => t.name === "memory_save");
  const saved = await save.execute({ title: "Seed", description: "seed", body: "seed body", scope: "project" }, { agent: { session } });
  if (!saved?.ok) {
    console.error("FAIL index-truncate: seed save failed", saved);
    process.exit(1);
  }
  const projRoot = join(root, "projects");
  const projectDir = join(projRoot, readdirSync(projRoot)[0], "memory");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "MEMORY.md"), build(projectDir), "utf8");
  const idx = reg.contexts.find((c) => c.name === "zcode-memory");
  const text = String(idx?.text({ agent: { session } }) || "");
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  } catch {
    /* noop */
  }
  return text;
}

// 250 条链接行，mtime 随行号递增（越靠后越新）。
const build250 = (dir) => {
  const lines = [];
  for (let i = 1; i <= 250; i++) {
    const f = join(dir, `mem-${i}.md`);
    writeFileSync(f, `body ${i}`, "utf8");
    utimesSync(f, at(i), at(i));
    lines.push(`- [mem-${i}](mem-${i}.md) — hook ${i}`);
  }
  return lines.join("\n");
};
// 统计只能看正文：WARNING 会回显下一行预览（基线里那「可见的 1 条」就是这么来的）。
const noWarn = (text) => {
  const k = text.lastIndexOf("\n\n> WARNING:");
  return k < 0 ? text : text.slice(0, k);
};
const entryNos = (text) => [...noWarn(text).matchAll(/\(mem-(\d+)\.md\)/g)].map((m) => Number(m[1]));
// 去掉 `Contents of …` 头，只留真正进索引的正文。
const bodyOf = (text) => {
  const i = noWarn(text).indexOf("conversations):\n\n");
  return i < 0 ? noWarn(text) : noWarn(text).slice(i + "conversations):\n\n".length);
};

// --- A: 默认（newest）：250 行 → 保留最新 200 行，最新 50 条必须全部可见 ---
const A = await render({}, build250);
const aNos = entryNos(A);
check(aNos.length === 200, `A: 应保留 200 行，实际 ${aNos.length}`);
// 「正好是 mtime 最新的 200 条」，不是「首尾拼凑到 200 条」。
check(aNos[0] === 51, `A: 必须正好保留最新 200 条（首条应是 mem-51，实际 ${aNos[0]}）`);
const aNew = aNos.filter((n) => n >= 201);
check(aNew.length === 50, `A: 最新 50 条应全部可见，实际 ${aNew.length}`, aNew.slice(0, 5));
check(
  aNos.every((n, k) => k === 0 || n > aNos[k - 1]),
  "A: 保留行必须保持原文件顺序（不得重排）",
  aNos.slice(0, 12),
);
check(bodyOf(A).length <= 25000, `A: 正文字符超预算 (${bodyOf(A).length})`);
check(A.includes("250 lines (limit: 200)"), "A: WARNING 应报总行数与上限", A.slice(-260));
check(A.includes("50 of 250 lines were cut off"), "A: WARNING 应报被裁行数", A.slice(-260));

// --- B: 结构行 + 悬空链接行在裁剪时的处理（配额只数链接行，结构行不占） ---
const B = await render({ indexMaxLines: 2 }, (dir) => {
  for (const i of [1, 2, 3, 4]) {
    const f = join(dir, `mem-${i}.md`);
    writeFileSync(f, "x", "utf8");
    utimesSync(f, at(i), at(i));
  }
  return [
    "# 记忆索引",
    "",
    "- [mem-1](mem-1.md) — a",
    "- [mem-2](mem-2.md) — b",
    "- [ghost](ghost.md) — 悬空目标",
    "- [mem-3](mem-3.md) — c",
    "- [mem-4](mem-4.md) — d",
  ].join("\n");
});
check(noWarn(B).includes("# 记忆索引"), "B: 标题行不能被裁", B.slice(0, 200));
check(noWarn(B).includes("(mem-4.md)") && noWarn(B).includes("(mem-3.md)"), "B: mtime 最新的两条应保留", B.slice(0, 300));
check(!noWarn(B).includes("(mem-1.md)") && !noWarn(B).includes("(mem-2.md)"), "B: 最旧两条应被裁", B.slice(0, 300));
check(!noWarn(B).includes("(ghost.md)"), "B: stat 失败的悬空行按最旧处理（不得崩溃）", B.slice(0, 300));
check(B.indexOf("(mem-3.md)") < B.indexOf("(mem-4.md)"), "B: 保留行顺序不变");
check(B.includes("WARNING"), "B: 超限应有 WARNING");

// --- C: native 顺序 → 与 zcode.cjs 一致：保留前 200 行（可回退性） ---
const C = await render({ indexTruncateOrder: "native" }, build250);
const cNos = entryNos(C);
check(cNos.length === 200, `C: native 顺序应保留 200 行，实际 ${cNos.length}`);
check(cNos[0] === 1 && cNos[cNos.length - 1] === 200, "C: native 顺序应保留前 200 行", [cNos[0], cNos.at(-1)]);
check(!noWarn(C).includes("(mem-201.md)"), "C: native 顺序丢弃最新条目（回退到原生行为）");
check(C.includes("50 of 250 lines were cut off, starting at line 201"), "C: WARNING 起始行号与基线一致", C.slice(-260));
// 字节级锁定：native 顺序的正文必须逐字等于前 200 行（不含 WARNING）。
const cExpect = Array.from({ length: 200 }, (_, k) => `- [mem-${k + 1}](mem-${k + 1}.md) — hook ${k + 1}`).join("\n");
check(bodyOf(C) === cExpect, "C: native 顺序正文必须逐字符等于前 200 行（不可重排/丢行）");

// --- D: keepIndexLinks=false 时也要按 mtime 选行（去掉链接后就没有文件名可 stat，
//        所以选择必须在去链接之前完成） ---
const D = await render({ keepIndexLinks: false }, build250);
const dLines = noWarn(D).split("\n").filter((l) => /^- mem-\d+ — hook \d+$/.test(l));
const dNos = dLines.map((l) => Number(/^- mem-(\d+) —/.exec(l)[1]));
check(!noWarn(D).includes("]("), "D: keepIndexLinks=false 应去掉链接", noWarn(D).slice(0, 200));
check(dNos.length === 200, `D: 去链接后仍应保留 200 行，实际 ${dNos.length}`);
check(dNos[0] === 51, `D: 去链接后也必须正好保留最新 200 条（首条应是 mem-51，实际 ${dNos[0]}）`);
check(dNos.filter((n) => n >= 201).length === 50, "D: 去链接后最新 50 条仍应全部可见", dNos.slice(-5));
check(dNos.every((n, k) => k === 0 || n > dNos[k - 1]), "D: 保留行顺序不变");

// --- E: 只超字符预算（行数未超）时也要按 mtime 保留最新 ---
// 150 行 × 约 220 字符 ≈ 33k > 25k：旧实现在这条路径上按前缀硬切，最新条目会消失。
const E = await render({}, (dir) => {
  const a = [];
  for (let i = 1; i <= 150; i++) {
    const f = join(dir, `mem-${i}.md`);
    writeFileSync(f, "x", "utf8");
    utimesSync(f, at(i), at(i));
    a.push(`- [mem-${i}](mem-${i}.md) — ${"y".repeat(180)}${i}`);
  }
  return a.join("\n");
});
const eNos = entryNos(E);
check(eNos.includes(150), "E: 最终超过字符预算时，最新一条（mem-150）必须仍可见", eNos.slice(-5));
check(!eNos.includes(1), "E: 字符预算裁剪应先丢最旧的（mem-1 应被裁）", eNos.slice(0, 5));
check(eNos.length > 0 && eNos.length < 150, `E: 应裁掉一部分（实际保留 ${eNos.length} 行）`);
check(eNos.every((n, k) => k === 0 || n > eNos[k - 1]), "E: 保留行顺序不变");
check(bodyOf(E).length <= 25000, `E: 正文字符不得超预算（实际 ${bodyOf(E).length}）`);
check(E.includes("index entries are too long"), "E: 应走字符超限的 WARNING 分支", E.slice(-260));

// --- F: 全是结构行（无链接可裁）→ 整段保留且不打自相矛盾的 WARNING ---
const F = await render({ indexMaxLines: 5 }, () =>
  Array.from({ length: 12 }, (_, k) => (k % 3 === 0 ? `# 段 ${k}` : `手写说明 ${k}`)).join("\n"),
);
const fBody = bodyOf(F);
check(fBody.split("\n").length === 12, `F: 无链接行时整段保留（实际 ${fBody.split("\n").length} 行）`, fBody.slice(0, 200));
check(!F.includes("WARNING"), "F: 没东西可裁时不得打「裁掉 0 行」的假 WARNING", F.slice(-200));
check(!/line 0\b/.test(F), "F: 不得出现 starting at line 0", F.slice(-200));

// --- G: 行数与字符同时超限 → newest 先留 200 行，再按字符预算从最旧丢整条 ---
const G = await render({}, (dir) => {
  const a = [];
  for (let i = 1; i <= 250; i++) {
    const f = join(dir, `mem-${i}.md`);
    writeFileSync(f, "x", "utf8");
    utimesSync(f, at(i), at(i));
    a.push(`- [mem-${i}](mem-${i}.md) — ${"z".repeat(180)}${i}`);
  }
  return a.join("\n");
});
const gNos = entryNos(G);
check(gNos.length > 0 && gNos.length < 200, `G: 双超限应在 200 行基础上继续按字符裁（实际 ${gNos.length}）`);
check(gNos.includes(250), "G: 双超限时最新条目仍必须可见", gNos.slice(-3));
check(gNos.every((n, k) => k === 0 || n > gNos[k - 1]), "G: 保留行顺序不变");
check(bodyOf(G).length <= 25000, `G: 正文不得超字符预算（实际 ${bodyOf(G).length}）`);
check(/\d+ of 250 lines were cut off, starting at line [1-9]\d*/.test(G), "G: WARNING 必须给出有效起始行（不能是 line 0）", G.slice(-260));

// --- H: 松散列表（每条后一个空行）→ 空行不占 200 条配额，条目不能被挤掉 ---
const H = await render({}, (dir) => {
  const a = [];
  for (let i = 1; i <= 200; i++) {
    const f = join(dir, `mem-${i}.md`);
    writeFileSync(f, "x", "utf8");
    utimesSync(f, at(i), at(i));
    a.push(`- [mem-${i}](mem-${i}.md) — hook ${i}`, "");
  }
  return a.join("\n");
});
const hNos = entryNos(H);
check(hNos.length === 200, `H: 松散列表里 200 条记忆不能被空行挤出配额（实际 ${hNos.length}）`);
check(hNos.includes(200) && hNos.includes(1), "H: 条目没超配额时应全部保留", [hNos[0], hNos.at(-1)]);
check(!noWarn(H).includes("WARNING"), "H: 条目未超配额时不该有 WARNING", H.slice(-200));

// --- I: `#fragment` / 文件名带括号的链接也要能 stat 到（否则被当悬空、优先裁掉） ---
const I = await render({ indexMaxLines: 2 }, (dir) => {
  const mk = (name, i) => {
    const f = join(dir, name);
    writeFileSync(f, "x", "utf8");
    utimesSync(f, at(i), at(i));
  };
  mk("a.md", 3); // 最新，但索引里带 #fragment
  mk("b.md", 1); // 最旧
  mk("c(d).md", 2); // 文件名带括号
  return ["- [a](a.md#sec) — a", "- [b](b.md) — b", "- [c](c(d).md) — c"].join("\n");
});
const iBody = noWarn(I);
check(iBody.includes("(a.md#sec)"), "I: 带 #fragment 的最新条目不能被裁（要先剥 fragment 再 stat）", iBody.slice(0, 260));
check(iBody.includes("(c(d).md)"), "I: 文件名带括号的最新条目不能被裁", iBody.slice(0, 260));
check(!iBody.includes("(b.md)"), "I: 真正最旧的条目才该被裁", iBody.slice(0, 260));

// --- EXT: 外部/锚点链接不能把本地条目挤出 newest 配额（linkLines 只算本地可解析链接） ---
const EXT_INDEX = await render({ indexMaxLines: 200 }, (dir) => {
  const lines = [];
  for (let i = 0; i < 150; i++) lines.push(`- [web-${i}](https://example.com/${i}) — ext`);
  for (let i = 0; i < 60; i++) {
    const f = join(dir, `local-${i}.md`);
    writeFileSync(f, "x", "utf8");
    utimesSync(f, at(i), at(i));
    lines.push(`- [local-${i}](local-${i}.md) — local`);
  }
  return lines.join("\n");
});
const iNos = [...noWarn(EXT_INDEX).matchAll(/\(local-(\d+)\.md\)/g)].map((m) => Number(m[1]));
check(iNos.length === 60, `I: 60 条本地链接都应保留，实际 ${iNos.length}`, iNos.slice(0, 5));
check(iNos.includes(59), "I: 最新本地条目（local-59）不能被外部链接挤掉", iNos.slice(-5));

// --- EXT_CHAR: char-only 裁剪 + 外部链接：WARNING 计数必须按「本地可解析链接」口径 ---
const CHAR_ONLY = await render({ indexMaxLines: 200, indexBudgetChars: 25000 }, (dir) => {
  const lines = [];
  for (let i = 0; i < 150; i++) lines.push(`- [web-${i}](https://example.com/${"x".repeat(150)}) — ext`);
  for (let i = 0; i < 10; i++) {
    const f = join(dir, `local-${i}.md`);
    writeFileSync(f, "x", "utf8");
    utimesSync(f, at(i), at(i));
    lines.push(`- [local-${i}](local-${i}.md) — ${"y".repeat(150)}`);
  }
  return lines.join("\n");
});
check(!CHAR_ONLY.includes("160 of 160"), "EXT_CHAR: 外部结构行不能被算成被裁条目", CHAR_ONLY.slice(-300));
check(CHAR_ONLY.includes("of 10 lines were cut off"), "EXT_CHAR: WARNING 按本地链接数计", CHAR_ONLY.slice(-300));

if (fails.length) {
  console.error("FAIL index-truncate");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS index-truncate");
