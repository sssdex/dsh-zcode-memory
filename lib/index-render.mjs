// index-render.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
// dsh-zcode-memory — 在 DeepSeek Harness 里读取 ZCode / WorkBuddy 的文件式长期记忆。
//
// 设计（对齐 ZCode 的机制）：
//   1. 索引常驻：把 ZCode 的 MEMORY.md（全局 + 按 cwd 哈希定位的项目目录）注入
//      systemPrompt.section。内容只随记忆文件变化 → 稳定前缀，缓存友好。
//   2. 正文按需：memory_recall 按 title/name/description/关键词打分，只返回 top-k 正文，
//      并按命中位置取窗口，避免"命中在尾部却只回前缀"。
//   3. 写入：一个事实一个 .md + MEMORY.md 一行；回合结束后台自动抽取（v0.5，对齐
//      ZCode memoryExtractionScheduler）与 memory_save/update/delete 共用锁和索引同步。
//   4. 零依赖：只 import node: 内置模块。插件经 pnpm link（symlink）装入 profile 时，
//      裸 import @deepseek-ai/* 会从真实路径向上解析而失败——所以不碰它们。
//
// ZCode 项目目录定位（已实测）：
//   sha256(lowercase(路径, 反斜杠), utf8) 前 16 位 → projects/zcode-<hash>/memory/
//   （Windows 下 "D:\\zcode文件" → d4d1ae0484b48fd2）
//   子目录启动时向上回溯，复用最近祖先目录的记忆。

import {
  readFileSync,
  readSync,
  constants,
  readdirSync,
  lstatSync,
  existsSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  unlinkSync,
  openSync,
  closeSync,
  writeSync,
  fsyncSync,
  statSync,
  realpathSync,
} from "node:fs";
import { join, basename, dirname, resolve, sep, relative, isAbsolute } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { safeSliceChars } from "./base.mjs";


// 对齐 ZCode：MEMORY.md 开头的 frontmatter 和顶层 HTML 注释不会进上下文。
export function stripIndexMeta(text) {
  let s = String(text || "");
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  s = s.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/, "");
  // G4：只删顶层 HTML 注释（与原生 tcc / native 路径一致）。之前用整段正则会把
  // 列表项缩进里的 `<!-- -->` 也删掉，而原生保留（marked 只把行首块当 html token）。
  return stripTopLevelHtmlComments(s);
}

// `- [Title](slug.md) — hook` → `- Title — hook`：去掉模型用不上的文件名链接。
export function stripMdLinks(text) {
  return text.replace(/^(\s*[-*]\s*)\[(.+?)\]\(([^)]+\.md)\)/gm, "$1$2");
}

// ===================== ZCode 原生索引渲染（逐字符对齐） =====================
// 对应 zcode.cjs 的 formatProjectMemoryIndexContent / formatMemoryIndexContent：
// 去 frontmatter → 去顶层 HTML 注释 → 200 行 / 25,000 字符裁剪 → 原生 WARNING 文案。
export const NATIVE_INDEX_MAX_LINES = 200;
export const NATIVE_INDEX_MAX_CHARS = 25000;
export const NATIVE_INDEX_PREVIEW_CHARS = 80;

// zcode.cjs formatBytes：把「字符数」当字节数展示（原生就是这么算的，保持一致）。
export function formatBytesNative(n) {
  const kb = n / 1024;
  if (kb < 1) return `${n} bytes`;
  if (kb < 1024) return `${kb.toFixed(1).replace(/\.0$/, "")}KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1).replace(/\.0$/, "")}MB`;
  return `${(mb / 1024).toFixed(1).replace(/\.0$/, "")}GB`;
}

// 原生只删「顶层」HTML 注释（marked 的 block html token），代码围栏里的 <!-- --> 保留。
// G4：列表项缩进内的注释属于 item 内容（nested token），也不能删——用轻量状态机跟
// 当前列表项的内容列：缩进 >= 内容列的注释行不是顶层。
export function stripTopLevelHtmlComments(text) {
  const s = String(text || "");
  if (!s.includes("<!--")) return s;
  const out = [];
  const NL = String.fromCharCode(10);
  const lines = s.split(NL);
  let fence = null;
  // 列表项内容列栈：父项在子项结束后仍要记住自己的内容列，否则 `- a` → `  - b` →
  // `  <!-- c -->` 这种「回到父项」的注释会被误判为顶层删掉（复查 P3）。
  const itemStack = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // 围栏只认 0-3 空格缩进（4+ 空格是代码块，里面的 <!-- 不能被当注释）。
    const fm = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (!fence && fm) {
      fence = fm[1];
      out.push(line);
      continue;
    }
    if (fence) {
      // 闭合围栏：同字符、长度 >= 开启、整行只有围栏（原生 CommonMark 语义）。
      if (/^ {0,3}(`{3,}|~{3,})\s*$/.test(line) && line.trim()[0] === fence[0] && line.trim().length >= fence.length) {
        fence = null;
      }
      out.push(line);
      continue;
    }
    const indent = (line.match(/^ */) || [""])[0].length;
    const lm = /^(\s*)([-*+]|\d+[.)])\s+/.exec(line);
    if (lm) {
      // 新列表项：先关掉缩进比它深的项，再压入自己的内容列。
      while (itemStack.length && lm[1].length < itemStack[itemStack.length - 1]) itemStack.pop();
      itemStack.push(lm[0].length);
    } else if (line.trim()) {
      // 普通行缩进退到当前项之外 → 关闭该项（空行不关闭，宽松列表语义）。
      while (itemStack.length && indent < itemStack[itemStack.length - 1]) itemStack.pop();
    }
    const insideItem = itemStack.length > 0 && indent >= itemStack[itemStack.length - 1];
    if (/^ {0,3}<!--/.test(line) && !insideItem) {
      if (line.includes("-->")) {
        const kept = line.replace(/<!--[\s\S]*?-->/g, "");
        if (kept.trim()) out.push(kept);
        continue;
      }
      // 未闭合的顶层注释：原生 tcc 只在块内出现 --> 时才剥离；否则整段原样保留。
      // 这里向后找闭合，找不到就把剩余内容原样输出——不能静默吞掉后面的索引行。
      let j = i + 1;
      while (j < lines.length && !lines[j].includes("-->")) j++;
      if (j >= lines.length) {
        out.push(...lines.slice(i));
        return out.join(NL);
      }
      const rest = lines[j].slice(lines[j].indexOf("-->") + 3);
      if (rest.trim()) out.push(rest);
      i = j;
      continue;
    }
    out.push(line);
  }
  return out.join(NL);
}

// zcode.cjs previewOmittedLine：超 80 字符时按词边界截断并加省略号。
export function dropTrailingHighSurrogate(s) {
  if (!s) return s;
  const c = s.charCodeAt(s.length - 1);
  return c >= 0xd800 && c <= 0xdbff ? s.slice(0, -1) : s;
}

export function previewOmittedLineNative(line) {
  const s = String(line || "");
  if (s.length <= NATIVE_INDEX_PREVIEW_CHARS) return s;
  const head = dropTrailingHighSurrogate(s.slice(0, NATIVE_INDEX_PREVIEW_CHARS - 1));
  const m = /\s\S*$/u.exec(head);
  const cut = m ? head.slice(0, m.index).trimEnd() : "";
  return `${cut.length > NATIVE_INDEX_PREVIEW_CHARS / 2 ? cut : head.trimEnd()}…`;
}

// 索引行里的链接目标（`- [Title](slug.md)`）。拿不到目标的（标题/空行/外部链接）
// 返回 null：这类结构行在超限裁剪时一律保留。
export const INDEX_LINK_TARGET = /^\s*(?:[-*+]|\d+[.)])\s+\[[^\]]*\]\(\s*<?([^)>]+?)>?\s*(?:"[^"]*"|'[^']*')?\s*\)/;

// 链接目标的候选绝对路径：处理 `#fragment`/`?query`、URL 编码、`<angle>`、以及文件名里
// 带括号的 `[x](a(b).md)`（惰性捕获会停在第一个 `)`，依次尝试更长的捕获）。
// 外部链接（http:/mailto:/锚点）返回空 → 按结构行处理。
export function indexLinkCandidates(line, dir) {
  const s = String(line || "");
  const m = INDEX_LINK_TARGET.exec(s);
  if (!m) return [];
  const out = [];
  const push = (raw) => {
    const rel = String(raw || "").trim().replace(/^</, "").replace(/>$/, "");
    if (!rel) return;
    // 先原文，再去 fragment/query（文件名本身真有 # 时原文优先）。
    for (const cand of [rel, rel.replace(/[#?].*$/, "")]) {
      let dec = cand;
      if (!dec) continue;
      try {
        dec = decodeURIComponent(cand);
      } catch {
        /* 非法转义保持原样 */
      }
      if (!dec || dec.startsWith("#")) continue;
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(dec)) continue;
      const abs = isAbsolute(dec) ? dec : join(dir, dec);
      if (!out.includes(abs)) out.push(abs);
    }
  };
  push(m[1]);
  const open = s.indexOf("](", m.index);
  if (open >= 0) {
    for (let i = open + 2; i < s.length; i++) if (s[i] === ")" && i > open + 2) push(s.slice(open + 2, i));
  }
  return out;
}

// 解析到「能 stat 到的那个候选」；都 stat 不到就返回第一个（悬空 → 调用方按最旧处理）。
export function indexLinkPath(line, dir) {
  const cands = indexLinkCandidates(line, dir);
  if (!cands.length) return null;
  if (cands.length === 1) return cands[0]; // 常见情况不额外 stat
  for (const p of cands) {
    try {
      if (statSync(p, { throwIfNoEntry: false })) return p;
    } catch {
      /* 试下一个 */
    }
  }
  return cands[0];
}

// 超限时选保留行：结构行全留，链接行按对应文件 mtime 从新到旧填满配额，
// 保留集合再按原行号升序应用 → 输出顺序不变（diff 友好，不重排手写顺序）。
// maxLines 只限制**链接行**（结构行不占配额）；maxLines=0 表示不限行数、只按 mtime 排序
// （只超字符预算时用，让字符裁剪也能先丢最旧的）。返回 null 表示「无需选行」。
export function pickNewestIndexLines(lines, maxLines, dir) {
  const unlimited = !(maxLines > 0);
  const fixed = [];
  const cands = [];
  for (let i = 0; i < lines.length; i++) {
    const p = indexLinkPath(lines[i], dir);
    if (!p) {
      fixed.push(i);
      continue;
    }
    let mtime = -Infinity;
    try {
      const st = statSync(p, { throwIfNoEntry: false });
      if (st) mtime = st.mtimeMs;
    } catch {
      /* 悬空/不可读：按最旧 */
    }
    cands.push({ i, mtime });
  }
  // 链接行没超配额就不必选行（结构行不占配额，可能就是「行数超了但条目没超」）。
  if (!unlimited && cands.length <= maxLines) return null;
  // 同 mtime 时行号大的优先：索引是追加写的，后出现的条目更新。
  cands.sort((a, b) => b.mtime - a.mtime || b.i - a.i);
  // 只有**链接行**计入 maxLines：标题/空行/说明行是想让人读的结构，不该把记忆条目挤出
  // 配额（松散列表格式「每条后一个空行」是常见写法，按总行数算会把条目砍到个位数）。
  const kept = new Set(fixed);
  const room = unlimited ? cands.length : maxLines;
  for (let k = 0; k < cands.length && k < room; k++) kept.add(cands[k].i);
  return { kept, byAge: cands };
}

// 按字符预算裁索引（newest 模式，plugin 风格用）：按 mtime 从最旧丢整条，保留行顺序不变。
// 返回 null = 丢不动了（没有可裁的链接行 / 单行本身超预算），调用方退回 clipLinesSmart。
export function clipOldestLinesToBudget(text, budget, dir) {
  const lines = String(text || "").split("\n");
  const picked = pickNewestIndexLines(lines, 0, dir);
  if (!picked) return null;
  let kept = [...picked.kept].sort((a, b) => a - b);
  const keptSet = new Set(kept);
  let u = kept.map((i) => lines[i]).join("\n");
  const victims = picked.byAge.filter((c) => keptSet.has(c.i));
  while (u.length > budget && kept.length > 1 && victims.length) {
    keptSet.delete(victims.pop().i);
    kept = kept.filter((i) => keptSet.has(i));
    u = kept.map((i) => lines[i]).join("\n");
  }
  return u.length <= budget && u !== text ? u : null;
}

// zcode.cjs formatMemoryIndexContent（裁剪 + WARNING）。空索引返回空串（原生不注入空块）。
// 参数默认值就是原生值（200 行 / 25,000 字符），所以不配置时输出与原生逐字符一致。
// order="newest" 且给了 dir 时按记忆文件 mtime 选保留哪 maxLines 行——索引是追加写的，
// 原生「保留前 N 行」会让最新存的条目永远掉出注入。
export function formatMemoryIndexBody(
  text,
  {
    dir = "",
    order = "native",
    maxLines = NATIVE_INDEX_MAX_LINES,
    maxChars = NATIVE_INDEX_MAX_CHARS,
    // keepIndexLinks=false 时预览行也要去掉链接语法（基线预览是裸标题）。
    stripLinks = false,
  } = {},
) {
  const t = String(text || "").trim();
  if (!t) return "";
  const lines = t.split("\n");
  const totalLines = lines.length;
  const totalChars = t.length;
  const lineLimit = Number(maxLines) > 0 ? Math.floor(Number(maxLines)) : 0;
  const charLimit = Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : 0;
  // newest 模式的「行数」按条目（链接行）算：标题/空行不占配额。native 顺序保持原生
  // 的总行数口径（逐字符对齐）。
  // 但只有「能解析到本地文件」的链接才算候选：外部链接（https/mailto/#anchor）在
  // pickNewestIndexLines 里不进 cands。若这里只按正则可视计数，会出现「链接行超限、
  // 本地候选不足」→ picked=null → 退化成保留前 N 行，最新本地记忆反而被裁掉。
  // 行数或字符超限都可能裁到链接行：两种超限都要按「本地可解析链接」精算，
  // 否则 char-only + 外部链接时 WARNING 的 unitTotal 与 keptLinks 不是同一口径。
  const overChars = charLimit > 0 && totalChars > charLimit;
  let linkLines =
    order === "newest" && dir ? lines.reduce((n, l) => n + (INDEX_LINK_TARGET.test(l) ? 1 : 0), 0) : totalLines;
  if (order === "newest" && dir && lineLimit > 0 && (linkLines > lineLimit || overChars)) {
    linkLines = lines.reduce((n, l) => n + (indexLinkPath(l, dir) ? 1 : 0), 0);
  }
  const overLines = lineLimit > 0 && linkLines > lineLimit;
  if (!overLines && !overChars) return t;
  // 只超字符预算时也要走 mtime 选行（maxLines=0 = 不限行数）：否则字符裁剪会按
  // 前缀硬切，最新条目在 char-only 路径上照样消失。
  const picked =
    order === "newest" && dir && (overLines || overChars)
      ? pickNewestIndexLines(lines, overLines ? lineLimit : 0, dir)
      : null;
  let kept = picked
    ? [...picked.kept].sort((a, b) => a - b)
    : Array.from({ length: lineLimit > 0 ? Math.min(lineLimit, totalLines) : totalLines }, (_, i) => i);
  const keptSet = new Set(kept);
  let u = kept.map((i) => lines[i]).join("\n");
  let midLineCut = false;
  if (charLimit > 0 && u.length > charLimit) {
    if (picked) {
      // 字符超限：先按 mtime 从最旧丢**整条**（byAge 降序 → 从尾部 pop），至少留 1 行。
      const victims = picked.byAge.filter((c) => keptSet.has(c.i));
      while (u.length > charLimit && kept.length > 1 && victims.length) {
        keptSet.delete(victims.pop().i);
        kept = kept.filter((i) => keptSet.has(i));
        u = kept.map((i) => lines[i]).join("\n");
      }
    }
    if (u.length > charLimit) {
      // 剩下的都是结构行 / 单行本身超预算：与原生一样按字符数在行边界硬切。
      const k = u.lastIndexOf("\n", charLimit);
      u = u.slice(0, k > 0 ? k : charLimit);
      midLineCut = k <= 0;
    }
  }
  // 什么都裁不掉（索引全是手写的标题/空行/非链接行）→ 整段保留。
  // 硬裁只会撕掉用户内容，而打一条「裁掉 0 行」的 WARNING 是假信息。
  if (u === t) return t;
  // kept 与实际注入对齐：字符硬切后可能少几行、也可能只剩一行的一部分。
  if (u !== kept.map((i) => lines[i]).join("\n")) {
    kept = midLineCut ? kept.slice(0, 1) : kept.slice(0, u.length ? u.split("\n").length : 0);
  }
  const finalSet = new Set(kept);
  const previewOf = (raw) => {
    const line = String(raw || "").trim();
    return previewOmittedLineNative(stripLinks ? stripMdLinks(line) : line);
  };
  let keptLines;
  let firstDropped = 0;
  let preview = "";
  if (picked && !midLineCut) {
    keptLines = kept.length;
    for (let i = 0; i < totalLines; i++) {
      if (!finalSet.has(i)) {
        firstDropped = i + 1;
        break;
      }
    }
    preview = previewOf(lines[firstDropped - 1]);
  } else if (picked) {
    // 单行本身超过字符预算：沿用原生「line 1 被字符截断」的说法（此时只剩一行）。
    keptLines = 0;
  } else {
    // 与基线同式：u 是完整行前缀时才能报「从第 K 行起被裁掉」，否则是首行字符截断。
    keptLines = t.startsWith(u) && t[u.length] === "\n" ? u.split("\n").length : 0;
    firstDropped = keptLines + 1;
    preview = previewOf(t.slice(u.length + 1).split("\n", 1)[0]);
  }
  let keptLinks = 0;
  // picked.byAge 就是「本地可解析链接行」的索引；有它就别再对每行 stat 一遍。
  if (order === "newest" && dir) {
    const linkRows = picked ? new Set(picked.byAge.map((c) => c.i)) : null;
    for (const i of kept) if (linkRows ? linkRows.has(i) : indexLinkPath(lines[i], dir)) keptLinks++;
  }
  const unitTotal = order === "newest" && dir ? linkLines : totalLines;
  const unitKept = order === "newest" && dir ? keptLinks : keptLines;
  const why =
    overChars && !overLines
      ? `${formatBytesNative(totalChars)} (limit: ${formatBytesNative(charLimit)}) — index entries are too long`
      : overLines && !overChars
        ? `${unitTotal} lines (limit: ${lineLimit})`
        : `${unitTotal} lines and ${formatBytesNative(totalChars)}`;
  const cut =
    keptLines === 0
      ? `everything after the first ${u.length} characters of line 1 was cut off`
      : `${unitTotal - unitKept} of ${unitTotal} lines were cut off, starting at line ${firstDropped}` +
        (preview ? ` ("${preview}")` : "");
  return `${u}\n\n> WARNING: MEMORY.md is ${why}. Only part of it was loaded: ${cut}. Keep index entries to one line under ~200 chars; move detail into topic files.`;
}

// 完整原生索引：去 frontmatter、去顶层注释、（可选）去链接，再裁剪。
// newest 模式要按文件名 stat，去链接会把目标一起删掉 → 那种组合先裁剪再去链接。
export function formatMemoryIndexNative(
  content,
  { keepLinks = true, dir = "", order = "native", maxLines, maxChars } = {},
) {
  let t = String(content || "").replace(/^---\s*\n[\s\S]*?---\s*\n?/u, "");
  t = stripTopLevelHtmlComments(t);
  if (!keepLinks && order === "newest" && dir) {
    return stripMdLinks(formatMemoryIndexBody(t, { dir, order, maxLines, maxChars, stripLinks: true }));
  }
  if (!keepLinks) t = stripMdLinks(t);
  return formatMemoryIndexBody(t, { dir, order, maxLines, maxChars, stripLinks: !keepLinks });
}

// 按行截断：保留首尾，中间标注省略，避免把一条切成半行。
export function clipLinesSmart(text, n) {
  if (!(n > 0) || text.length <= n) return text;
  const lines = text.split(/\r?\n/);
  let total = 0;
  for (const l of lines) total += l.length + 1;
  if (total <= n) return text;
  const half = Math.floor(n / 2);
  const head = [];
  let hlen = 0;
  for (const l of lines) {
    if (hlen + l.length + 1 > half) break;
    head.push(l);
    hlen += l.length + 1;
  }
  const tail = [];
  let tlen = 0;
  for (let i = lines.length - 1; i >= head.length; i--) {
    const l = lines[i];
    if (tlen + l.length + 1 > half) break;
    tail.unshift(l);
    tlen += l.length + 1;
  }
  // 单行超长（首行就超过 half）：head/tail 都为空，硬切首行，不能只剩省略标记。
  if (!head.length && lines.length) {
    return lines[0].slice(0, Math.max(0, n - 12)) + "\n…（已截断）";
  }
  const omitted = lines.length - head.length - tail.length;
  if (omitted <= 0) return lines.slice(0, head.length + tail.length).join("\n");
  return [...head, `…（省略 ${omitted} 条，可用 memory_recall 精确检索）`, ...tail].join("\n");
}

export function unquote(v) {
  const s = String(v ?? "").trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1);
  return s;
}

export const INDEX_LINE_MAX_CHARS = 200;
export function indexLine({ title, slug, description }) {
  let t = String(title || slug).replace(/[\r\n]+/g, " ").replace(/[\[\]]/g, "").trim();
  const head = "- [";
  const tail = `](${slug}.md)`;
  // 原生注入段要求「索引条目保持一行、约 200 字符以内」。标题本身也受预算约束：
  // 只压缩 description 会让长标题把整行顶到 383 字符（且 budget=0 时描述直接消失）。
  const maxTitle = Math.max(1, INDEX_LINE_MAX_CHARS - head.length - tail.length - 3);
  if (t.length > maxTitle) t = `${safeSliceChars(t, Math.max(1, maxTitle - 1))}…`;
  const prefix = `${head}${t}${tail} — `;
  const budget = Math.max(0, INDEX_LINE_MAX_CHARS - prefix.length);
  const rawDesc = String(description || "").replace(/\s+/g, " ").trim();
  const d = safeSliceChars(rawDesc, Math.min(160, budget));
  if (!d) return `${head}${t}${tail}`;
  const line = d ? prefix + d : `${head}${t}${tail}`;
  // slug 极长（>~194）时前缀本身就超预算。Markdown 链接目标不能截断（会指向不存在的
  // 文件），所以这一类明确允许超过 200；正常 slug 下上面已经保证整行 ≤200。
  return line;
}
