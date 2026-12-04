// dsh-zcode-memory — 在 DeepSeek Harness 里读取 ZCode / WorkBuddy 的文件式长期记忆。
//
// 设计（对齐 ZCode 的机制）：
//   1. 索引常驻：把 ZCode 的 MEMORY.md（全局 + 按 cwd 哈希定位的项目目录）注入
//      systemPrompt.section。内容只随记忆文件变化 → 稳定前缀，缓存友好。
//   2. 正文按需：memory_recall 按 title/name/description/关键词打分，只返回 top-k 正文，
//      并按命中位置取窗口，避免"命中在尾部却只回前缀"。
//   3. 只读：绝不写 ZCode 目录，避免与 ZCode 同时写同一文件。
//   4. 零依赖：只 import node: 内置模块。插件经 pnpm link（symlink）装入 profile 时，
//      裸 import @deepseek-ai/* 会从真实路径向上解析而失败——所以不碰它们。
//
// ZCode 项目目录定位（已实测）：
//   sha256(lowercase(路径, 反斜杠), utf8) 前 16 位 → projects/zcode-<hash>/memory/
//   （Windows 下 "D:\\zcode文件" → d4d1ae0484b48fd2）
//   子目录启动时向上回溯，复用最近祖先目录的记忆。

import {
  readFileSync,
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
  statSync,
} from "node:fs";
import { join, basename, dirname, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";

export const name = "zcode-memory";

// cordis 依赖注入：未声明就访问 ctx.systemPrompt / ctx.tools 会直接抛错。
export const inject = ["systemPrompt", "tools", "commands"];

// 不导出 Config：cordis 用 profile 里的原始 config，默认值在此兜底并做类型归一化。
const DEFAULTS = {
  enabled: true,
  memoriesRoot: "~/.zcode/cli/memories",
  injectGlobal: true,
  injectProject: true,
  indexBudgetChars: 12000,
  recallTopK: 3,
  recallBodyChars: 4000,
  recallTotalChars: 10000,
  minScore: 3,
  // 当前 cwd 找不到项目记忆时，退回这个路径再找一次（DSH 主 workspace 与 ZCode 项目不同名时用）。
  fallbackCwd: "",
  // 写入开关：默认开（对齐 ZCode 的主动记忆）；关掉即退回纯只读。
  writeEnabled: true,
  // 主动记忆提示：工具执行后若可能发现非显然事实，给模型追加一次记忆检查上下文。
  autoRemember: true,
};

const WIN = process.platform === "win32";

// 英文停用词：避免 how/is/on/my 之类的词参与打分。
const STOP = new Set(
  (
    "the a an is are was were be been being of to in on at for with and or but not " +
    "how why what when where which who whom whose my your his her its our their " +
    "i you he she it we they do does did can could should would will shall may might must " +
    "have has had this that these those there here about into over under again then once " +
    "from by as if so than too very just also"
  ).split(/\s+/),
);

const SEG = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter("zh", { granularity: "word" }) : null;

// 轻量同义词/别名扩展：只覆盖记忆里高频的本机领域词，权重低于原词，避免过度泛化。
const SYNONYMS = {
  手机: ["安卓", "android", "adb", "usb"],
  安卓: ["android", "adb", "usb"],
  断: ["掉线", "超时", "timeout", "disconnect"],
  掉线: ["断", "超时", "timeout", "fastboot"],
  卡: ["卡顿", "慢", "lag", "性能"],
  卡顿: ["卡", "慢", "lag"],
  网络: ["代理", "proxy", "连不上"],
  代理: ["proxy", "网络", "2080"],
  慢: ["卡", "卡顿", "lag"],
  报错: ["错误", "error", "失败"],
  失败: ["报错", "error", "fail"],
  中文: ["chinese", "语言", "language"],
  语言: ["language", "chinese", "中文"],
  价格: ["price", "pricing", "cost", "费用"],
  套餐: ["pricing", "price", "subscription"],
  涨价: ["pricing", "price", "cost"],
  费用: ["cost", "price", "pricing"],
  记住: ["memory", "记忆", "remember"],
  记忆: ["memory", "remember"],
  传文件: ["文件传输", "mtp", "adb", "usb"],
  文件传输: ["mtp", "传文件", "usb"],
  笔记本: ["笔电", "laptop", "电脑"],
  笔电: ["笔记本", "laptop"],
  方块: ["乱码", "方框", "ascii", "编码"],
  乱码: ["方块", "编码", "ascii"],
  托管: ["github", "git", "托管站"],
  代码托管: ["github", "git"],
  滚动: ["卡顿", "卡", "lag", "掉帧"],
  squares: ["方块", "乱码", "ascii", "方框"],
  laptop: ["笔记本", "笔电", "电脑"],
};

function toPosInt(v, fallback) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// 配置归一化：YAML 里写 memoriesRoot: 会得到 null；写错类型不能每 step 抛 TypeError。
function normCfg(config) {
  const c = { ...DEFAULTS, ...(config || {}) };
  if (typeof c.memoriesRoot !== "string" || !c.memoriesRoot.trim()) c.memoriesRoot = DEFAULTS.memoriesRoot;
  // YAML 里 enabled: "false" / 0 也要真的关闭，不能只认布尔 false。
  const toBool = (v, d) =>
    v === "false" || v === "0" || v === 0 ? false : v === "true" || v === "1" || v === 1 ? true : typeof v === "boolean" ? v : d;
  c.enabled = toBool(c.enabled, true);
  c.injectGlobal = toBool(c.injectGlobal, true);
  c.injectProject = toBool(c.injectProject, true);
  // 只有显式数字 0 表示「不限制」；null / "" / 非数字回退默认，
  // 避免 YAML 写 `indexBudgetChars:` 空值把整份索引灌进 system prompt。
  c.indexBudgetChars =
    c.indexBudgetChars === 0
      ? 0
      : Number.isFinite(Number(c.indexBudgetChars)) && Number(c.indexBudgetChars) > 0
        ? Math.floor(Number(c.indexBudgetChars))
        : DEFAULTS.indexBudgetChars;
  c.recallTopK = toPosInt(c.recallTopK, DEFAULTS.recallTopK);
  c.recallBodyChars = toPosInt(c.recallBodyChars, DEFAULTS.recallBodyChars);
  c.recallTotalChars = toPosInt(c.recallTotalChars, DEFAULTS.recallTotalChars);
  c.minScore = Number.isFinite(Number(c.minScore)) ? Number(c.minScore) : DEFAULTS.minScore;
  if (typeof c.fallbackCwd !== "string") c.fallbackCwd = DEFAULTS.fallbackCwd;
  c.writeEnabled = toBool(c.writeEnabled, true);
  c.autoRemember = toBool(c.autoRemember, true);
  return c;
}

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

// 与 ZCode 一致：sha256(cwd, utf8) 前 16 位。Windows 下路径小写 + 反斜杠；
// POSIX 保留原大小写（zcode.cjs 只在 win32 小写）。
// 根路径保留分隔符：C:\ 不能变成 c:，/ 不能变成空串。
function normalizeCwd(cwd) {
  let p = String(cwd).trim();
  if (WIN) {
    p = p.replace(/\//g, "\\").toLowerCase();
    if (/^[a-z]:\\+$/.test(p)) return p.replace(/\\+$/, "\\");
    return p.replace(/\\+$/, "");
  }
  p = p.replace(/\/+$/, "");
  return p || "/";
}

function projectHash(cwd) {
  return createHash("sha256").update(normalizeCwd(cwd), "utf8").digest("hex").slice(0, 16);
}

// 读文本：UTF-8 严格解码失败时退回 GBK（ZCode/WorkBuddy 可能写 GBK），并剥 BOM。
function readText(file) {
  let buf;
  try {
    buf = readFileSync(file);
  } catch {
    return "";
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gbk").decode(buf);
    } catch {
      return Buffer.from(buf).toString("utf8");
    }
  }
}

// ZCode 目录名 = <项目名 slug>-<hash16>；hash 唯一，按后缀匹配，不依赖前缀
// （D:\myproj 会是 myproj-<hash>，不是 zcode-<hash>）。
function findDirByHash(projectsRoot, hash) {
  let names = [];
  try {
    names = readdirSync(projectsRoot);
  } catch {
    return null;
  }
  const hit = names.find((n) => n.endsWith("-" + hash));
  return hit ? join(projectsRoot, hit, "memory") : null;
}

// 从 cwd 向上找最近的、磁盘上存在的项目记忆目录。
function findProjectDir(base, cwd) {
  let cur = String(cwd).trim();
  const seen = new Set();
  const projectsRoot = join(base, "projects");
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const dir = findDirByHash(projectsRoot, projectHash(cur));
    if (dir) return dir;
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

function scopes(root, cwd, cfg) {
  const base = expandHome(cfg.memoriesRoot);
  const out = [];
  if (cfg.injectGlobal) {
    const g = join(base, "global", "memory");
    if (existsSync(g)) out.push({ scope: "global", dir: g });
  }
  if (cfg.injectProject) {
    let p = cwd ? findProjectDir(base, cwd) : null;
    if (!p && cfg.fallbackCwd) p = findProjectDir(base, cfg.fallbackCwd);
    if (p) out.push({ scope: "project", dir: p });
  }
  return out;
}

// 写操作用的目录解析：项目目录只认当前 cwd，绝不用 fallbackCwd。
// fallback 只用于"读得到"，写进去等于把记忆塞进别的项目。
function scopesStrict(root, cwd, cfg) {
  const base = expandHome(cfg.memoriesRoot);
  const out = [];
  if (cfg.injectGlobal) {
    const g = join(base, "global", "memory");
    if (existsSync(g)) out.push({ scope: "global", dir: g });
  }
  if (cfg.injectProject) {
    const p = cwd ? findProjectDir(base, cwd) : null;
    if (p) out.push({ scope: "project", dir: p });
  }
  return out;
}

// `- [Title](slug.md) — hook` → `- Title — hook`：去掉模型用不上的文件名链接。
function stripMdLinks(text) {
  return text.replace(/^(\s*[-*]\s*)\[(.+?)\]\(([^)]+\.md)\)/gm, "$1$2");
}

// 按行截断：保留首尾，中间标注省略，避免把一条切成半行。
function clipLinesSmart(text, n) {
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

function unquote(v) {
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

// 本地日期（UTC 会让 UTC+8 的晚间 mtime 显示成前一天）。
function localDate(ms) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

// 中文星期：模型不该靠日期自己推星期（2026-12-05 实测被说成星期五）。
function localWeekday(ms) {
  return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][new Date(ms).getDay()];
}

// 记忆的"年龄"：>30 天按 ZCode 的记忆语义只能当时间点观察，引用前要验证。
const DAY_MS = 86400000;
function ageOf(ms) {
  if (!Number.isFinite(ms)) return { ageDays: 0, stale: false };
  const ageDays = Math.max(0, Math.floor((Date.now() - ms) / DAY_MS));
  return { ageDays, stale: ageDays > 30 };
}

// 解析 ZCode 记忆文件的 frontmatter（name / description / metadata.type）。
function parseMemory(text, file) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const meta = {};
  let body = text;
  if (m) {
    body = text.slice(m[0].length);
    let key = null;
    let inMeta = false;
    let block = [];
    const flush = () => {
      if (key === null) return;
      const v = unquote(block.join(" ").replace(/\s+/g, " ").trim());
      if (inMeta) {
        if (key === "type") meta.type = v;
        else if (key === "originSessionId") meta.originSessionId = v;
      } else {
        meta[key] = v;
      }
      key = null;
      block = [];
    };
    for (const line of m[1].split(/\r?\n/)) {
      if (/^metadata:\s*$/.test(line)) {
        flush();
        inMeta = true;
        continue;
      }
      const nested = /^\s+([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
      // 只有处于 metadata 块内才把缩进的 key:value 当子键；
      // 否则（如 description 的续行 "  D:\..."）按折行续接处理。
      if (nested && inMeta) {
        flush();
        if (nested[1] === "type") meta.type = unquote(nested[2]);
        else if (nested[1] === "originSessionId") meta.originSessionId = unquote(nested[2]);
        continue;
      }
      const top = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
      if (top) {
        flush();
        inMeta = false;
        key = top[1];
        block = [top[2]];
        continue;
      }
      // YAML 折行 / 空行：续接到当前 key（多行 description 不能只取首行）。
      if (key !== null) block.push(line);
    }
    flush();
  }
  return {
    name: meta.name || basename(file, ".md"),
    description: meta.description || "",
    type: meta.type || "",
    originSessionId: meta.originSessionId || "",
    body: body.trim(),
    file,
  };
}

// MEMORY.md 的 `[中文标题](slug.md)` → slug → 标题。中文标题是最像查询的字符串。
// 允许行首缩进：ZCode 的索引偶有嵌套列表，漏掉会让 reindex 重复追加同一行。
function indexTitles(md) {
  const map = new Map();
  const re = /^[ \t]*[-*][ \t]*\[(.+?)\]\((.+?\.md)\)/gm;
  let m;
  while ((m = re.exec(md))) {
    map.set(basename(m[2].replace(/\\/g, "/"), ".md").toLowerCase(), m[1].trim());
  }
  return map;
}

// 递归收集记忆文件（ZCode 支持子目录；拒绝 symlink、限制深度防环）。
function walkMd(dir, out, depth = 0) {
  if (depth > 20) return;
  let ents = [];
  try {
    ents = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of ents) {
    if (ent.isSymbolicLink()) continue;
    // _archive 是删除归档，不再作为活记忆召回。
    if (ent.name === "_archive") continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      walkMd(full, out, depth + 1);
    } else if (ent.name.endsWith(".md") && ent.name.toLowerCase() !== "memory.md") {
      out.push(full);
    }
  }
}

// 解析正文里的 [[slug]] 交叉链接，排除自身。
function parseLinks(body, selfSlug) {
  const out = new Set();
  const re = /\[\[([^\]|]+?)(?:\|[^\]]+)?\]\]/g;
  let m;
  while ((m = re.exec(body))) {
    const s = m[1].trim().toLowerCase();
    if (s && s !== selfSlug) out.add(s);
  }
  return [...out];
}

function collect(root, cwd, cfg, scopeFilter) {
  const items = [];
  for (const { scope, dir } of scopes(root, cwd, cfg)) {
    if (scopeFilter && scope !== scopeFilter) continue;
    const titles = indexTitles(readText(join(dir, "MEMORY.md")));
    const files = [];
    walkMd(dir, files);
    for (const full of files) {
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      // 与 ZCode 安全边界一致：拒绝 symlink，避免读取目录外文件。
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const rec = parseMemory(readText(full), full);
      if (!rec.body && !rec.description) continue;
      const rel = full.slice(dir.length + 1).replace(/\\/g, "/");
      const slug = basename(full, ".md").toLowerCase();
      items.push({
        ...rec,
        scope,
        rel,
        title: titles.get(slug) || "",
        updated: localDate(st.mtimeMs),
        mtimeMs: st.mtimeMs,
        related: parseLinks(rec.body, slug),
      });
    }
  }
  // 去重键带上 scope：全局与项目允许同名，不能互相覆盖（scope 过滤后仍各自可见）。
  const seen = new Map();
  for (const it of items) {
    const k = `${it.scope}\u0000${it.rel.toLowerCase()}`;
    if (!seen.has(k)) seen.set(k, it);
  }
  return [...seen.values()];
}

// 英文按词、中文用 Intl.Segmenter 分词 + 2-gram 兜底；同义词做低权重扩展。
// 返回 [{ t, w }]，w 为权重（原词 1，2-gram 0.45，同义词 0.6）。
function tokenize(q) {
  const out = new Map();
  const add = (t, w) => {
    if (!t) return;
    const k = String(t).toLowerCase().trim();
    if (!k) return;
    out.set(k, Math.max(out.get(k) || 0, w));
  };
  const lower = String(q || "").toLowerCase();
  for (const w of lower.match(/[a-z0-9_./:#@-]{2,}/g) || []) if (!STOP.has(w)) add(w, 1);
  const cjkRuns = String(q).match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (SEG) {
      for (const { segment, isWordLike } of SEG.segment(run)) {
        if (isWordLike && segment.length >= 2) add(segment, 1);
      }
    } else {
      add(run, 1);
    }
    // 2-gram 兜底：Segmenter 切不出的专有名词 / 新词。
    for (let i = 0; i + 2 <= run.length; i++) add(run.slice(i, i + 2), 0.45);
  }
  // 同义词扩展：用包含匹配（单字键如「卡」「断」也要能扩），
  // 代价是「判断」会因含「断」扩出 timeout——属已知噪声，靠输出 score 让模型判断。
  for (const [base, syns] of Object.entries(SYNONYMS)) {
    if (String(q).includes(base)) for (const s of syns) add(s, 0.6);
  }
  return [...out.entries()].slice(0, 256).map(([t, w]) => ({ t, w }));
}

function scoreOf(rec, tokens) {
  const title = (rec.title || "").toLowerCase();
  const n = rec.name.toLowerCase();
  const d = rec.description.toLowerCase();
  const b = rec.body.toLowerCase();
  let s = 0;
  let hits = 0;
  for (const { t, w } of tokens) {
    if (!t) continue;
    let hit = false;
    if (title.includes(t)) {
      s += 4 * w;
      hit = true;
    }
    if (n.includes(t)) {
      s += 5 * w;
      hit = true;
    }
    if (d.includes(t)) {
      s += 3 * w;
      hit = true;
    }
    const c = b.split(t).length - 1;
    if (c) {
      // 命中一次给 3 分（单词查询也能过阈值），额外出现每次 +1，封顶 +5。
      s += (3 + Math.min(c - 1, 2)) * w;
      hit = true;
    }
    if (hit) hits++;
  }
  return { s, hits };
}

function pick(query, items, topK, minScore) {
  const tokens = tokenize(query);
  if (!tokens.length) return [];
  // 长查询才要求至少两个 token 命中；短查询（如 screencap/path）单词命中即可。
  // 更严的 2-token 门槛实测会误杀「电脑变卡」这类口语，假阳性改由输出 score 让模型判断。
  const needHits = tokens.length >= 6 ? 2 : 1;
  return items
    .map((it) => {
      const { s, hits } = scoreOf(it, tokens);
      return { it, s, hits };
    })
    .filter((x) => x.s >= minScore && x.hits >= needHits)
    .sort((a, b) => b.s - a.s || String(b.it.updated).localeCompare(String(a.it.updated)))
    .slice(0, topK)
    .map((x) => ({ it: x.it, tokens, score: x.s }));
}

// 按命中位置取窗口：在候选起点里选「窗口内命中 token 数最多」的那个，
// 避免多 token 查询时 focus 落在开头、把正文尾部的答案切掉。
function clipBody(s, n, tokens) {
  if (!s || !(n > 0) || s.length <= n) return { body: s, truncated: false };
  const lower = s.toLowerCase();
  const list = (tokens || []).map((x) => String(x?.t ?? x).toLowerCase()).filter(Boolean);
  const cands = new Set([0]);
  for (const t of list) {
    const i = lower.lastIndexOf(t);
    if (i >= 0) cands.add(Math.max(0, i - Math.floor(n / 3)));
  }
  let start = 0;
  let best = -1;
  for (const c of cands) {
    const win = lower.slice(c, c + n);
    let hits = 0;
    for (const t of list) if (win.includes(t)) hits++;
    if (hits > best) {
      best = hits;
      start = c;
    }
  }
  const prefix = start > 0 ? "…（前略）\n" : "";
  const suffix = "\n…（已截断）";
  const avail = Math.max(0, n - prefix.length - suffix.length);
  return { body: prefix + s.slice(start, start + avail) + suffix, truncated: true };
}

function renderMatches(v) {
  if (!v?.ok) return v?.message || "memory_recall failed";
  if (!v.matches?.length) {
    return (
      (v.message ? `${v.message}\n` : "") +
      "若用户问的是本机/项目历史，可换一个更具体的关键词再试一次；仍无则直接说明「记忆里没有」。"
    );
  }
  const head =
    `命中 ${v.matches.length} 条。**直接采用下面正文作答，不要再全盘检索或翻会话日志**；` +
    "只有正文明确缺少细节时才再次调用 memory_recall / memory_read。" +
    (v.matches.some((m) => m.stale) ? "\n标注「已 N 天未更新」的记忆是当时的事实，引用前先验证是否仍成立。" : "") +
    "\n\n";
  return (
    head +
    v.matches
      .map(
        (m) =>
          `### ${m.title || m.name}${m.type && m.type !== "project" ? ` (${m.type})` : ""}${m.scope === "global" ? " · 全局" : " · 项目"}` +
          `${m.updated ? ` · ${m.updated}` : ""}${m.stale ? ` · 已 ${m.ageDays} 天未更新` : ""}` +
          `${m.truncated ? " · 已截断" : ""}${m.score != null ? ` · 匹配 ${m.score}` : ""}\n` +
          (m.description ? `> ${m.description}\n` : "") +
          m.body +
          (m.related?.length ? `\n\n相关：${m.related.map((x) => `[[${x}]]`).join(" ")}` : "") +
          (m.truncated && m.file
            ? `\n（已截断。下一步必须用 Read 打开 ${m.file} 读全文，再作答。）`
            : ""),
      )
      .join("\n\n")
  );
}

const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    ok: { type: "boolean" },
    hit: { type: "boolean" },
    message: { type: "string" },
    matches: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          name: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          type: { type: "string" },
          scope: { type: "string" },
          updated: { type: "string" },
          ageDays: { type: "number" },
          stale: { type: "boolean" },
          truncated: { type: "boolean" },
          score: { type: "number" },
          file: { type: "string" },
          rel: { type: "string" },
          related: { type: "array", items: { type: "string" } },
          body: { type: "string" },
        },
      },
    },
  },
  required: ["ok"],
};

// ===================== 写入（对齐 ZCode 文件协议） =====================
// 真源仍是 Markdown：一个事实一个文件 + MEMORY.md 索引一行。
// 安全：memory root 内路径校验、目录锁、temp+rename 原子写、删除只归档。

function slugify(s) {
  return (
    String(s || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "note"
  );
}

// 一律输出 JSON 双引号串（JSON 字符串是合法 YAML 标量），避免 : # ? - 等触发的解析歧义。
function yamlScalar(v) {
  const s = String(v ?? "").replace(/[\u0000-\u001f]+/g, " ").trim();
  return JSON.stringify(s);
}

function renderMemory({ name, description, type, body, sessionId }) {
  const lines = [
    "---",
    `name: ${yamlScalar(name)}`,
    `description: ${yamlScalar(description)}`,
    "metadata:",
    "  node_type: memory",
    `  type: ${yamlScalar(type || "project")}`,
  ];
  if (sessionId) lines.push(`  originSessionId: ${sessionId}`);
  lines.push("---", "");
  return lines.join("\n") + String(body || "").trim() + "\n";
}

function indexLine({ title, slug, description }) {
  const t = String(title || slug).replace(/[\r\n]+/g, " ").replace(/[\[\]]/g, "").trim();
  const d = String(description || "").replace(/\s+/g, " ").trim();
  return d ? `- [${t}](${slug}.md) — ${d}` : `- [${t}](${slug}.md)`;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function upsertIndexLine(md, rel, line) {
  const text = String(md || "").trim() ? md : "# Memory Index\n";
  // 允许行首缩进；g + 只保留第一条：重复行收敛成一行（不是每行都替换成同一行）。
  const re = new RegExp(`^[ \\t]*[-*][ \\t]*\\[.*?\\]\\(${escapeRe(rel)}\\)[^\\n]*(?:\\n|$)`, "gm");
  let first = true;
  // 函数替换：line 里的 $& / $' 不能被当成替换模式。
  if (re.test(text)) {
    re.lastIndex = 0;
    return text.replace(re, () => {
      if (first) {
        first = false;
        return `${line}\n`;
      }
      return "";
    });
  }
  return text.replace(/\s*$/, "") + "\n" + line + "\n";
}

function removeIndexLine(md, rel) {
  // g：同一条记忆的重复索引行要全部删掉，否则自愈永远修不干净；缩进行同样要删。
  const re = new RegExp(`^[ \\t]*[-*][ \\t]*\\[.*?\\]\\(${escapeRe(rel)}\\)[^\\n]*\\n?`, "gm");
  return String(md || "").replace(re, "");
}

// 同一目标（a.md 与 ./a.md、重复追加的行）只保留第一条；非 md / 外链不动。
function dedupeIndexLines(md, dir) {
  const seen = new Set();
  const kept = [];
  let removed = 0;
  for (const line of String(md || "").split(/\r?\n/)) {
    const m = /^\s*[-*]\s*\[[^\]]*\]\(([^)]+)\)/.exec(line);
    const rel = m ? m[1].trim() : "";
    if (rel && /\.md$/i.test(rel) && !/^https?:/i.test(rel) && !/^[a-zA-Z]:[\\/]|^[\\/]/.test(rel)) {
      const key = resolve(join(dir, rel)).toLowerCase();
      if (seen.has(key)) {
        removed++;
        continue;
      }
      seen.add(key);
    }
    kept.push(line);
  }
  return { text: kept.join("\n"), removed };
}

function atomicWrite(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, file);
  } finally {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* noop */
    }
  }
}

async function withLock(dir, fn) {
  const lock = join(dir, ".dsh-memory.lock");
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let fd;
  // 等待 10s，与 stale 判定一致；否则 3s 后放弃、而 10s 才判死，会误伤慢写者。
  for (let i = 0; i < 200; i++) {
    try {
      fd = openSync(lock, "wx");
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10000) unlinkSync(lock);
      } catch {
        /* 锁刚被释放 */
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  if (fd === undefined) throw new Error("memory lock busy (another writer)");
  try {
    writeSync(fd, token);
    return await fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* noop */
    }
    try {
      // 只删自己持有的锁，避免删掉后来者的锁。
      if (readText(lock).trim().startsWith(`${process.pid}-`)) unlinkSync(lock);
    } catch {
      /* noop */
    }
  }
}

function assertInside(base, file) {
  const b = resolve(base);
  const f = resolve(file);
  if (f !== b && !f.startsWith(b + sep)) throw new Error("path escapes memory root");
  return f;
}

// 复刻 ZCode 的目录 slug 规则：
// toLowerCase → 非 [a-z0-9._-] 变 '-' → 去首尾 '-' → 截 48。
// （中文会被丢弃；D:\zcode文件 → "zcode"，CJK 目录名 → 空 → 回落 "project"。）
function fpcName(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function resolveWriteDir(cfg, cwd, scope) {
  const base = expandHome(cfg.memoriesRoot);
  if (scope === "global") {
    const dir = join(base, "global", "memory");
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  // 写入只用当前 cwd：fallbackCwd 仅用于读取，不能把记忆写进别的项目。
  const hit = cwd ? findProjectDir(base, cwd) : null;
  if (hit) return hit;
  const anchor = cwd || process.cwd();
  const hash = projectHash(anchor);
  const slug = fpcName(basename(anchor)) || "project";
  const dir = join(base, "projects", `${slug}-${hash}`, "memory");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function isIndexPath(dir, file) {
  return resolve(file).toLowerCase() === resolve(join(dir, "MEMORY.md")).toLowerCase();
}

function findMemoryFile(dir, name) {
  const want = String(name || "").trim().toLowerCase().replace(/\.md$/, "");
  // 保留名：Windows 大小写不敏感，memory.md 就是 MEMORY.md，绝不能当记忆命中。
  if (want === "memory") return null;
  const direct = join(dir, `${slugify(name)}.md`);
  if (existsSync(direct) && !isIndexPath(dir, direct)) return direct;
  const files = [];
  walkMd(dir, files);
  const recs = [];
  for (const f of files) {
    if (isIndexPath(dir, f)) continue;
    const rec = parseMemory(readText(f), f);
    if (rec.name.toLowerCase() === want) return f;
    recs.push({ f, rec });
  }
  // 模型在索引里只看到标题，不该逼它先 memory_list 找 slug；按索引标题再解析一次。
  const titles = indexTitles(readText(join(dir, "MEMORY.md")));
  const minLen = /[\u4e00-\u9fff]/.test(want) ? 2 : 3;
  const canPartial = want.length >= minLen;
  const partial = [];
  for (const { f } of recs) {
    const title = (titles.get(basename(f, ".md").toLowerCase()) || "").toLowerCase();
    if (!title) continue;
    if (title === want) return f;
    if (canPartial && title.includes(want)) partial.push(f);
  }
  // 只有唯一标题匹配才动手；多条匹配交给调用方报候选，避免改错记忆。
  return partial.length === 1 ? partial[0] : null;
}

// 找不到时给模型/用户报几个接近的标题，避免只能看到一句"找不到"。
function titleCandidates(dir, name) {
  const want = String(name || "").trim().toLowerCase().replace(/\.md$/, "");
  const minLen = /[\u4e00-\u9fff]/.test(want) ? 2 : 3;
  if (want.length < minLen) return [];
  const titles = indexTitles(readText(join(dir, "MEMORY.md")));
  const out = [];
  for (const [slug, title] of titles) {
    if (title.toLowerCase().includes(want)) out.push(`${title}（${slug}）`);
  }
  return out.slice(0, 8);
}

// 列出 memoriesRoot/projects 下所有工作区（ZCode 记忆查看器的"工作区树"）。
// 只读；拒绝 symlink；按最近更新时间倒序。
function listWorkspaces(cfg) {
  const root = join(expandHome(cfg.memoriesRoot), "projects");
  let ents = [];
  try {
    ents = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of ents) {
    if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
    const dir = join(root, ent.name, "memory");
    if (!existsSync(dir)) continue;
    const files = [];
    walkMd(dir, files);
    if (!files.length) continue;
    let updated = 0;
    for (const f of files) {
      try {
        const st = lstatSync(f);
        if (st.isFile() && !st.isSymbolicLink()) updated = Math.max(updated, st.mtimeMs);
      } catch {
        /* ignore */
      }
    }
    out.push({
      id: ent.name,
      label: ent.name.replace(/-[a-f0-9]{16}$/i, "") || ent.name,
      dir,
      count: files.length,
      updated: updated ? localDate(updated) : "",
    });
  }
  return out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)) || a.id.localeCompare(b.id));
}

// 生成静态 HTML 查看器所需的数据：所有工作区 + 全局，只读。
function collectForViewer(cfg) {
  const out = [];
  const addDir = (dir, scope, workspace) => {
    if (!existsSync(dir)) return;
    const files = [];
    walkMd(dir, files);
    const titles = indexTitles(readText(join(dir, "MEMORY.md")));
    for (const f of files) {
      const rec = parseMemory(readText(f), f);
      if (!rec.body && !rec.description) continue;
      const slug = basename(f, ".md");
      let updated = "";
      try {
        updated = localDate(lstatSync(f).mtimeMs);
      } catch {
        /* ignore */
      }
      out.push({
        workspace,
        scope,
        title: titles.get(slug.toLowerCase()) || rec.name,
        name: rec.name,
        description: rec.description,
        body: rec.body,
        type: rec.type,
        updated,
      });
    }
  };
  for (const ws of listWorkspaces(cfg)) addDir(ws.dir, "project", ws.label);
  addDir(join(expandHome(cfg.memoriesRoot), "global", "memory"), "global", "全局");
  return out;
}

// 自包含 HTML：左侧工作区/记忆列表 + 搜索，右侧正文预览。零依赖，浏览器直接打开。
function memoryViewerHtml(items) {
  const data = JSON.stringify(items).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ZCode 记忆查看器</title>
<style>
:root{color-scheme:dark;--bg:#0f1115;--panel:#171a21;--line:#2a2f3a;--fg:#e6e8ee;--dim:#98a0b3;--accent:#7aa2ff}
*{box-sizing:border-box}
body{margin:0;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--fg)}
#app{display:flex;height:100vh}
aside{width:380px;min-width:280px;border-right:1px solid var(--line);background:var(--panel);display:flex;flex-direction:column}
header{padding:14px 16px;border-bottom:1px solid var(--line)}
h1{font-size:15px;margin:0 0 8px;font-weight:600}
#count{color:var(--dim);font-weight:400;font-size:12px;margin-left:6px}
input{width:100%;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:#0f1217;color:var(--fg);outline:none}
input:focus{border-color:var(--accent)}
#list{overflow:auto;padding:6px}
.item{padding:9px 10px;border-radius:8px;cursor:pointer;border:1px solid transparent}
.item:hover{background:#1d212a}
.item.active{background:#202838;border-color:#33405a}
.item .t{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.item .m{color:var(--dim);font-size:12px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
main{flex:1;overflow:auto;padding:28px 34px}
main h2{margin:0 0 6px;font-size:20px}
main .meta{color:var(--dim);font-size:12px;margin-bottom:14px}
main .hook{color:var(--accent);margin:0 0 16px}
pre{white-space:pre-wrap;word-break:break-word;font:13px/1.65 "Cascadia Code",Consolas,monospace;background:#0c0e13;border:1px solid var(--line);border-radius:10px;padding:16px}
.empty{color:var(--dim);margin-top:40px}
@media(max-width:720px){#app{flex-direction:column}aside{width:auto;height:45vh;border-right:0;border-bottom:1px solid var(--line)}main{padding:18px}}
</style></head><body>
<div id="app"><aside><header><h1>ZCode 记忆<span id="count"></span></h1><input id="q" placeholder="搜索标题、摘要、正文…"></header><div id="list"></div></aside><main id="view"></main></div>
<script>
const DATA = ${data};
const list=document.getElementById('list'), view=document.getElementById('view'), q=document.getElementById('q'), count=document.getElementById('count');
let active=-1;
function matches(it, needle){ if(!needle) return true; const n=needle.toLowerCase(); return [it.title,it.description,it.body,it.name,it.workspace].some(function(x){return String(x||'').toLowerCase().indexOf(n)>=0;}); }
function render(){ const needle=q.value.trim(); list.innerHTML=''; let shown=0; DATA.forEach(function(it,idx){ if(!matches(it,needle)) return; shown++; const d=document.createElement('div'); d.className='item'+(idx===active?' active':''); d.onclick=function(){show(idx);}; const t=document.createElement('div'); t.className='t'; t.textContent=it.title||it.name; const m=document.createElement('div'); m.className='m'; m.textContent=(it.scope==='global'?'全局':it.workspace)+' · '+(it.updated||'')+(it.description?' · '+it.description:''); d.appendChild(t); d.appendChild(m); list.appendChild(d); }); count.textContent=' · '+shown+' 条'; if(shown===0){ view.innerHTML='<div class="empty">没有匹配的记忆</div>'; } }
function show(idx){ active=idx; const it=DATA[idx]; view.innerHTML=''; const h=document.createElement('h2'); h.textContent=it.title||it.name; const meta=document.createElement('div'); meta.className='meta'; meta.textContent=(it.scope==='global'?'全局':it.workspace)+' · '+(it.updated||'')+(it.type?' · '+it.type:''); const hook=document.createElement('div'); hook.className='hook'; hook.textContent=it.description||''; const pre=document.createElement('pre'); pre.textContent=it.body||''; view.appendChild(h); view.appendChild(meta); if(it.description) view.appendChild(hook); view.appendChild(pre); render(); }
q.addEventListener('input',render); render(); if(DATA.length) show(0);
</script></body></html>`;
}

// 按名字/标题解析记忆：精确 > 包含。ZCode 的用法是「看索引 → 打开那条」，
// 名字匹配比关键词打分更贴近这种用法，避免口语查询把对的那条排掉。
// 返回 [{ it, tier }]，tier 4=精确 3=名字包含 2=标题包含 1=描述包含。
function resolveByName(items, want) {
  const raw = String(want || "").trim();
  if (!raw) return [];
  const lower = raw.toLowerCase().replace(/\.md$/i, "").trim();
  const slug = slugify(raw).toLowerCase();
  const rawLower = raw.toLowerCase();
  // 太短的输入不能做子串匹配：单字母/单字会命中几乎全部条目，再被当成"命中"喂给模型。
  const minLen = /[\u4e00-\u9fff]/.test(raw) ? 2 : 3;
  const canPartial = lower.length >= minLen;
  const out = [];
  for (const it of items) {
    const n = it.name.toLowerCase();
    const t = (it.title || "").toLowerCase();
    let tier = 0;
    if (n === lower || (slug && n === slug) || (t && t === rawLower)) tier = 4;
    else if (canPartial && (n.includes(lower) || (slug && n.includes(slug)))) tier = 3;
    else if (canPartial && t && t.includes(rawLower)) tier = 2;
    else if (canPartial && (it.description || "").toLowerCase().includes(rawLower)) tier = 1;
    if (tier) out.push({ it, tier });
  }
  out.sort(
    (a, b) =>
      b.tier - a.tier ||
      (b.it.scope === "project") - (a.it.scope === "project") ||
      String(b.it.updated).localeCompare(String(a.it.updated)),
  );
  return out;
}

function registerWriteTools(ctx, readCfg) {
  const common = { type: "object", additionalProperties: false };

  ctx.tools.register({
    name: "memory_save",
    description:
      "Save a durable memory to the ZCode/WorkBuddy store as one Markdown file plus a MEMORY.md index line. " +
      "Use for lasting preferences, conventions, decisions, or root-cause fixes — or when the user asks to " +
      "remember something. Not for step-by-step work logs. Fails if the same name exists (use memory_update).",
    parameters: {
      ...common,
      properties: {
        title: { type: "string", description: "Short human title shown in the index." },
        name: { type: "string", description: "Optional kebab-case slug; derived from title when omitted." },
        description: { type: "string", description: "One-line hook used to judge relevance." },
        body: { type: "string", description: "Full memory body in Markdown." },
        type: { type: "string", description: "user | feedback | project | reference (default project)." },
        scope: { type: "string", description: "project (default) | global." },
      },
      required: ["title", "description", "body"],
    },
    output: {
      schema: { ...common, properties: { ok: { type: "boolean" }, message: { type: "string" }, file: { type: "string" } }, required: ["ok"] },
      render: (_a, v) => [{ type: "text", text: v?.message || "saved" }],
    },
    async execute(args, exec) {
      const c = readCfg();
      if (!c.writeEnabled) return { ok: false, message: "writeEnabled=false" };
      const cwd = exec?.agent?.session?.header?.cwd;
      const scope = String(args?.scope ?? "project").toLowerCase() === "global" ? "global" : "project";
      const title = String(args?.title ?? "").trim();
      const description = String(args?.description ?? "").trim();
      const body = String(args?.body ?? "").trim();
      if (!title || !body) return { ok: false, message: "title 和 body 不能为空" };
      const name = slugify(args?.name || title);
      if (name === "memory") return { ok: false, message: "name 不能为 memory（与 MEMORY.md 冲突）" };
      const type = ["user", "feedback", "project", "reference"].includes(String(args?.type))
        ? String(args.type)
        : "project";
      try {
        const dir = resolveWriteDir(c, cwd, scope);
        const file = assertInside(expandHome(c.memoriesRoot), join(dir, `${name}.md`));
        await withLock(dir, async () => {
          // exists 检查放进锁内，避免两个并发 save 都通过检查后互相覆盖。
          if (existsSync(file) || isIndexPath(dir, file)) {
            throw new Error(`记忆 "${name}" 已存在，用 memory_update`);
          }
          atomicWrite(
            file,
            renderMemory({
              name,
              description,
              type,
              body,
              sessionId: exec?.agent?.session?.header?.id ?? exec?.agent?.session?.header?.sessionId,
            }),
          );
          const mem = join(dir, "MEMORY.md");
          atomicWrite(mem, upsertIndexLine(readText(mem), `${name}.md`, indexLine({ title, slug: name, description })));
        });
        return { ok: true, message: `已保存 ${name}.md 并更新索引`, file };
      } catch (e) {
        return { ok: false, message: String(e?.message || e) };
      }
    },
  });

  ctx.tools.register({
    name: "memory_update",
    description:
      "Update an existing ZCode/WorkBuddy memory by slug, frontmatter name, or index title: replace body " +
      "and/or description, then resync its MEMORY.md index line. Read-modify-write runs under a directory " +
      "lock; aborts if the file changed underneath.",
    parameters: {
      ...common,
      properties: {
        name: { type: "string", description: "Memory slug, frontmatter name, or index title (partial title OK if unique)." },
        body: { type: "string", description: "New full body (omit to keep current)." },
        description: { type: "string", description: "New one-line hook (omit to keep current)." },
        title: { type: "string", description: "New index title (omit to keep current)." },
        type: { type: "string", description: "New type (omit to keep current)." },
        scope: { type: "string", description: "project (default) | global." },
      },
      required: ["name"],
    },
    output: {
      schema: { ...common, properties: { ok: { type: "boolean" }, message: { type: "string" }, file: { type: "string" } }, required: ["ok"] },
      render: (_a, v) => [{ type: "text", text: v?.message || "updated" }],
    },
    async execute(args, exec) {
      const c = readCfg();
      if (!c.writeEnabled) return { ok: false, message: "writeEnabled=false" };
      const name = String(args?.name ?? "").trim();
      if (!name) return { ok: false, message: "name 不能为空" };
      const cwd = exec?.agent?.session?.header?.cwd;
      const scope = String(args?.scope ?? "project").toLowerCase() === "global" ? "global" : "project";
      try {
        const dir = resolveWriteDir(c, cwd, scope);
        const found = findMemoryFile(dir, name);
        if (!found) {
          const near = titleCandidates(dir, name);
          return { ok: false, message: `找不到记忆 "${name}"${near.length ? `；接近的：${near.join("、")}` : ""}` };
        }
        const file = assertInside(expandHome(c.memoriesRoot), found);
        const rel = found.slice(dir.length + 1).replace(/\\/g, "/");
        const slug = basename(file, ".md");
        await withLock(dir, async () => {
          const rec = parseMemory(readText(file), file);
          if (args?.type !== undefined && !["user", "feedback", "project", "reference"].includes(String(args.type))) {
            throw new Error(`非法 type: ${args.type}（可选 user|feedback|project|reference）`);
          }
          const body = args?.body !== undefined ? String(args.body) : rec.body;
          const description = args?.description !== undefined ? String(args.description) : rec.description;
          const type = args?.type !== undefined ? String(args.type) : rec.type || "project";
          const mem = join(dir, "MEMORY.md");
          const titles = indexTitles(readText(mem));
          const title =
            args?.title !== undefined ? String(args.title) : titles.get(slug.toLowerCase()) ?? rec.name ?? slug;
          // ZCode 语义：缺失才补当前会话，已有则保留。
          const sessionId =
            rec.originSessionId || exec?.agent?.session?.header?.id || exec?.agent?.session?.header?.sessionId;
          atomicWrite(file, renderMemory({ name: slug, description, type, body, sessionId }));
          atomicWrite(mem, upsertIndexLine(readText(mem), rel, indexLine({ title, slug: rel.replace(/\.md$/, ""), description })));
        });
        return { ok: true, message: `已更新 ${slug}.md`, file };
      } catch (e) {
        return { ok: false, message: String(e?.message || e) };
      }
    },
  });

  ctx.tools.register({
    name: "memory_delete",
    description:
      "Archive a ZCode/WorkBuddy memory by slug, frontmatter name, or index title: move the file into _archive/ " +
      "(never hard-delete) and remove its MEMORY.md index line. Use when the user asks to forget something or " +
      "a memory is obsolete.",
    parameters: {
      ...common,
      properties: {
        name: { type: "string", description: "Memory slug, frontmatter name, or index title (partial title OK if unique)." },
        scope: { type: "string", description: "project (default) | global." },
      },
      required: ["name"],
    },
    output: {
      schema: { ...common, properties: { ok: { type: "boolean" }, message: { type: "string" }, archived: { type: "string" } }, required: ["ok"] },
      render: (_a, v) => [{ type: "text", text: v?.message || "archived" }],
    },
    async execute(args, exec) {
      const c = readCfg();
      if (!c.writeEnabled) return { ok: false, message: "writeEnabled=false" };
      const name = String(args?.name ?? "").trim();
      if (!name) return { ok: false, message: "name 不能为空" };
      const cwd = exec?.agent?.session?.header?.cwd;
      const scope = String(args?.scope ?? "project").toLowerCase() === "global" ? "global" : "project";
      try {
        const dir = resolveWriteDir(c, cwd, scope);
        const found = findMemoryFile(dir, name);
        if (!found) {
          const near = titleCandidates(dir, name);
          return { ok: false, message: `找不到记忆 "${name}"${near.length ? `；接近的：${near.join("、")}` : ""}` };
        }
        const rel = found.slice(dir.length + 1).replace(/\\/g, "/");
        const slug = basename(found, ".md");
        const archiveDir = join(dir, "_archive");
        const dest = join(archiveDir, `${slug}-${Date.now()}.md`);
        await withLock(dir, async () => {
          mkdirSync(archiveDir, { recursive: true });
          renameSync(found, dest);
          const mem = join(dir, "MEMORY.md");
          atomicWrite(mem, removeIndexLine(readText(mem), rel));
        });
        return { ok: true, message: `已归档到 _archive/`, archived: dest };
      } catch (e) {
        return { ok: false, message: String(e?.message || e) };
      }
    },
  });

  ctx.tools.register({
    name: "memory_list",
    description: "List ZCode/WorkBuddy memories visible to this workspace (name, title, type, updated, scope).",
    parameters: {
      ...common,
      properties: { scope: { type: "string", description: "all (default) | project | global." } },
    },
    output: {
      schema: {
        ...common,
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
          items: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                name: { type: "string" },
                title: { type: "string" },
                type: { type: "string" },
                scope: { type: "string" },
                updated: { type: "string" },
                file: { type: "string" },
              },
            },
          },
        },
        required: ["ok"],
      },
      render: (_a, v) => [
        {
          type: "text",
          text: (v?.items || []).map((x) => `- ${x.name} (${x.type}) ${x.updated} [${x.scope}]`).join("\n") || v?.message || "empty",
        },
      ],
    },
    async execute(args, exec) {
      const c = readCfg();
      const cwd = exec?.agent?.session?.header?.cwd;
      const raw = String(args?.scope ?? "all").toLowerCase();
      const scope = ["all", "project", "global"].includes(raw) ? raw : "all";
      const items = collect(c.memoriesRoot, cwd, c, scope === "all" ? null : scope).map((x) => ({
        name: x.name,
        title: x.title,
        type: x.type,
        scope: x.scope,
        updated: x.updated,
        file: x.file,
      }));
      return { ok: true, message: `${items.length} 条`, items };
    },
  });

  ctx.tools.register({
    name: "memory_status",
    description: "Report ZCode/WorkBuddy memory health for this workspace: directories, file count, index lines, broken [[links]].",
    parameters: { ...common, properties: {} },
    output: {
      schema: {
        ...common,
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
          dirs: { type: "array", items: { type: "string" } },
          files: { type: "number" },
          indexLines: { type: "number" },
          brokenLinks: { type: "array", items: { type: "string" } },
        },
        required: ["ok"],
      },
      render: (_a, v) => [{ type: "text", text: v?.message || "status" }],
    },
    async execute(_args, exec) {
      const c = readCfg();
      const cwd = exec?.agent?.session?.header?.cwd;
      const dirs = scopes(c.memoriesRoot, cwd, c);
      const items = collect(c.memoriesRoot, cwd, c);
      const names = new Set(items.map((x) => basename(x.file, ".md").toLowerCase()));
      let indexLines = 0;
      const broken = new Set();
      for (const { dir } of dirs) {
        const md = readText(join(dir, "MEMORY.md"));
        indexLines += (md.match(/^[ \t]*[-*][ \t]*\[/gm) || []).length;
      }
      for (const it of items) for (const l of it.related) if (!names.has(l)) broken.add(l);
      return {
        ok: true,
        message: `${items.length} 条记忆 / ${indexLines} 行索引 / ${broken.size} 个断链`,
        dirs: dirs.map((d) => d.dir),
        files: items.length,
        indexLines,
        brokenLinks: [...broken],
      };
    },
  });

  // ---------- 索引自愈（外部手写/别的工具改了文件后用） ----------
  ctx.tools.register({
    name: "memory_reindex",
    description:
      "Repair a MEMORY.md index from the memory files on disk: append a line for every file missing from the " +
      "index, drop index lines whose file no longer exists, and report near-duplicate memories. " +
      "Dry-run by default; pass dryRun:false to write.",
    parameters: {
      ...common,
      properties: {
        scope: { type: "string", description: "all (default) | project | global." },
        dryRun: { type: "boolean", description: "默认 true：只报告，不改文件。" },
      },
    },
    output: {
      schema: {
        ...common,
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
          dryRun: { type: "boolean" },
          written: { type: "boolean" },
          dirs: { type: "array", items: { type: "string" } },
          added: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: { name: { type: "string" }, title: { type: "string" }, rel: { type: "string" } },
            },
          },
          missing: { type: "array", items: { type: "string" } },
          duplicates: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: { a: { type: "string" }, b: { type: "string" }, why: { type: "string" } },
            },
          },
        },
        required: ["ok"],
      },
      render: (_a, v) => [{ type: "text", text: renderReindex(v) }],
    },
    async execute(args, exec) {
      const c = readCfg();
      const cwd = exec?.agent?.session?.header?.cwd;
      const rawScope = String(args?.scope ?? "all").toLowerCase();
      const scope = ["all", "project", "global"].includes(rawScope) ? rawScope : "all";
      const dryRun = args?.dryRun !== false;
      // 写操作只认 cwd 解析出的项目目录：fallbackCwd 仅供读取，不能写进别的项目。
      const dirs = scopesStrict(c.memoriesRoot, cwd, c).filter((d) => scope === "all" || d.scope === scope);
      if (!dirs.length) return { ok: false, message: `未找到记忆目录（cwd=${cwd ?? "?"}）。`, dryRun, written: false };

      const added = [];
      const missing = [];
      const duplicates = [];
      let written = 0;

      const lowerPath = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
      for (const { dir } of dirs) {
        const indexPath = join(dir, "MEMORY.md");
        // 分析必须在锁内做：锁外读快照再写回，会覆盖并发 memory_save 刚加的索引行。
        const analyze = () => {
          const md = readText(indexPath);
          const titles = indexTitles(md);
          const files = [];
          walkMd(dir, files);
          const items = [];
          for (const f of files) {
            let st;
            try {
              st = lstatSync(f);
            } catch {
              continue;
            }
            if (st.isSymbolicLink() || !st.isFile()) continue;
            const rec = parseMemory(readText(f), f);
            if (!rec.body && !rec.description) continue;
            const slug = basename(f, ".md");
            items.push({
              ...rec,
              rel: f.slice(dir.length + 1).replace(/\\/g, "/"),
              mtimeMs: st.mtimeMs,
              // 标题优先用索引里的中文标题；索引没有才用 H1 / slug。
              title: titles.get(slug.toLowerCase()) || displayTitle(rec),
            });
          }
          // 只认 .md 链接；非 md（图片/外链）和越界 ../ 链接一律不动，避免误删手工索引。
          const linked = new Map();
          const archiveSeg = `${sep}_archive${sep}`.toLowerCase();
          for (const line of md.split(/\r?\n/)) {
            const m = /^\s*[-*]\s*\[[^\]]*\]\(([^)]+)\)/.exec(line);
            if (!m) continue;
            const rel = m[1].trim();
            if (/^https?:/i.test(rel) || !/\.md$/i.test(rel)) continue;
            if (/^[a-zA-Z]:[\\/]|^[\\/]/.test(rel)) continue; // 绝对路径不是本目录的记忆
            if (rel.split(/[\\/]/).includes("..")) continue;
            const target = resolve(join(dir, rel));
            // _archive 里的文件存在但不再是活记忆：索引行仍要清掉，否则注入段留死条目。
            const archived = lowerPath(target).includes(archiveSeg);
            linked.set(lowerPath(target), { rel, target, archived });
          }
          const dirAdded = items.filter((x) => !linked.has(lowerPath(resolve(x.file))));
          const dirMissing = [...linked.values()]
            .filter((v) => v.archived || !existsSync(v.target))
            .map((v) => [v.target, v.rel]);
          const dirDups = [];
          // 近重复：短标题（<8 字）要求 0.85，长标题 0.8；0.70–0.80 的长标题只报"弱相似"。
          // 阈值太低会把反义/差一位数字的短标题误报成重复。
          for (let i = 0; i < items.length; i++) {
            for (let j = i + 1; j < items.length; j++) {
              const a = items[i];
              const b = items[j];
              const why = [];
              const ts = dice(a.title, b.title);
              const shortTitle = Math.min(String(a.title).length, String(b.title).length) < 8;
              if (ts >= (shortTitle ? 0.85 : 0.8)) why.push(`标题相似 ${ts.toFixed(2)}`);
              else if (!shortTitle && ts >= 0.7) why.push(`标题弱相似 ${ts.toFixed(2)}（仅提示）`);
              const ds = dice(a.description, b.description);
              if (ds >= 0.85) why.push(`描述相似 ${ds.toFixed(2)}`);
              if (why.length) dirDups.push({ a: a.title, b: b.title, why: why.join("，") });
            }
          }
          let out = md;
          for (const [, rel] of dirMissing) out = removeIndexLine(out, rel);
          for (const x of dirAdded)
            out = upsertIndexLine(
              out,
              x.rel,
              indexLine({ title: x.title, slug: x.rel.replace(/\.md$/i, ""), description: x.description }),
            );
          out = dedupeIndexLines(out, dir).text;
          return { md, out, changed: out !== md, dirAdded, dirMissing, dirDups };
        };

        const apply = (r) => {
          added.push(...r.dirAdded.map((x) => ({ name: x.name, title: x.title, rel: x.rel })));
          missing.push(...r.dirMissing.map(([, rel]) => rel));
          duplicates.push(...r.dirDups);
        };

        if (dryRun || !c.writeEnabled || !c.enabled) {
          try {
            apply(analyze());
          } catch (e) {
            return { ok: false, message: `memory_reindex 失败（${dir}）：${e.message}`, dryRun, written: written > 0, dirs: dirs.map((d) => d.dir), added, missing, duplicates };
          }
        } else {
          let r;
          try {
            await withLock(dir, async () => {
              r = analyze();
              if (r.changed) {
                atomicWrite(indexPath, r.out);
                written++;
              }
            });
          } catch (e) {
            // 锁争用/写盘失败：返回结构化错误，不把整个工具调用炸掉（与 save/update 一致）。
            return { ok: false, message: `memory_reindex 失败（${dir}）：${e.message}`, dryRun, written: written > 0, dirs: dirs.map((d) => d.dir), added, missing, duplicates };
          }
          apply(r);
        }
      }

      const base = expandHome(c.memoriesRoot);
      const hasCwdProject = !!(cwd && findProjectDir(base, cwd));
      const hasFallbackProject = !!(c.fallbackCwd && findProjectDir(base, c.fallbackCwd));
      const parts = [`${dirs.length} 个目录：+${added.length} 行 / -${missing.length} 行 / ${duplicates.length} 组疑似重复`];
      if (dryRun) parts.push("dry-run，未改文件；确认后传 dryRun:false 写入。");
      else if (!c.enabled || !c.writeEnabled) parts.push("插件或写入已关闭，未写入。");
      else parts.push(written ? `已写入 ${written} 个 MEMORY.md。` : "索引无需变更。");
      if (scope !== "global" && !hasCwdProject && hasFallbackProject) {
        parts.push("fallbackCwd 的项目记忆仅可读，未纳入 reindex。");
      }
      return { ok: true, message: parts.join(" "), dryRun, written: written > 0, dirs: dirs.map((d) => d.dir), added, missing, duplicates };
    },
  });
}

// 索引自愈用：给没有索引行的文件起标题（正文 H1 > frontmatter name）。
function displayTitle(rec) {
  const h = /^#\s+(.+)$/m.exec(rec.body || "");
  return (h ? h[1] : rec.name || basename(rec.file, ".md")).trim();
}

// 2-gram Dice 相似度：短标题里一个字的差别不会误报，整句改写才报。
function dice(a, b) {
  const norm = (s) => String(s || "").toLowerCase().replace(/[\s\p{P}]+/gu, "");
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const grams = (s) => {
    const set = new Set();
    for (let i = 0; i + 1 < s.length; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const A = grams(x);
  const B = grams(y);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return (2 * inter) / (A.size + B.size);
}

function renderReindex(v) {
  if (!v?.ok) return v?.message || "memory_reindex failed";
  const lines = [v.message];
  if (v.added?.length) lines.push("", "缺索引行：", ...v.added.map((x) => `+ ${x.title}（${x.name}）`));
  if (v.missing?.length) lines.push("", "索引指向不存在的文件：", ...v.missing.map((x) => `- ${x}`));
  if (v.duplicates?.length) {
    lines.push("", "疑似重复（合并前请先 memory_read 确认）：", ...v.duplicates.map((d) => `~ ${d.a} ↔ ${d.b}（${d.why}）`));
  }
  return lines.join("\n");
}

const MEMORY_USAGE =
  "用法：/memory list | search <关键词> | read <名字或标题> | read <工作区>/<标题> | projects [工作区] | export | status";

// 这些工具的结果可能带出非显然事实；memory_* 自己排除，避免自我触发。
const FACT_TOOLS = new Set([
  "pwsh",
  "bash",
  "read",
  "grep",
  "glob",
  "web_search",
  "web_fetch",
  "webfetch",
  "fetch",
  "write",
  "edit",
  "apply_patch",
]);
const AUTO_REMEMBER_TEXT =
  "[memory] 这轮工具执行可能发现了值得长期记住的非显然事实（本机路径/版本限制/验证过的命令/环境坑/偏好/决策）。" +
  "结束前检查：索引已有就 memory_update，没有就 memory_save；没有这类事实就忽略本条，不要向用户复述这条提示。";

// 主动记忆：不靠用户说「记住」。工具结果后追加一次模型可见的检查上下文，
// 每会话最多每 60s 一次，避免每步都加 token。
function registerAutoRemember(ctx, readCfg) {
  if (typeof ctx.on !== "function") return;
  const nudged = new WeakMap();
  ctx.on("tools/post-execute", async (exec, _result, next) => {
    const decision = await next();
    const c = readCfg();
    if (!c.enabled || !c.writeEnabled || !c.autoRemember) return decision;
    if (decision.kind !== "accept") return decision;
    if (!FACT_TOOLS.has(String(exec?.name || "").toLowerCase())) return decision;
    const session = exec?.agent?.session;
    if (!session) return decision;
    const now = Date.now();
    if (now - (nudged.get(session) || 0) < 60000) return decision;
    nudged.set(session, now);
    const msg = {
      id: randomUUID(),
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text: AUTO_REMEMBER_TEXT }],
    };
    return { ...decision, additionalContexts: [...(decision.additionalContexts || []), msg] };
  });
}

// 人类命令：不经过模型，直接在 UI 里浏览/搜索/打开记忆。
// 对齐 ZCode 设置里的记忆查看器（树 + 预览 + 搜索）的文本版体验。
function registerMemoryCommand(ctx, readCfg) {
  if (typeof ctx.commands?.register !== "function") return;
  ctx.commands.register({
    name: "memory",
    description: "浏览、搜索或打开 ZCode/WorkBuddy 长期记忆（不经过模型）",
    input: { hint: "list | search <关键词> | read <名字或标题> | projects [工作区] | export | status" },
    async handler(inv) {
      const c = readCfg();
      if (!c.enabled) return { kind: "error", text: "zcode-memory 已禁用（enabled=false）。" };
      const cwd = inv?.agent?.session?.header?.cwd;
      const raw = String(inv?.rawInput ?? "").trim();
      const words = raw.split(/\s+/).filter(Boolean);
      const verb = (words[0] || "list").toLowerCase();
      const arg = words.slice(1).join(" ").trim();
      try {
        if (verb === "export" || verb === "html") {
          const items = collectForViewer(c);
          const file = join(tmpdir(), "zcode-memory-viewer.html");
          writeFileSync(file, memoryViewerHtml(items), "utf8");
          return {
            kind: "success",
            text: `已生成静态查看器（${items.length} 条，含所有工作区与全局）：${file}\n用浏览器打开即可；左侧搜索，右侧预览。`,
          };
        }

        if (verb === "status") {
          const dirs = scopes(c.memoriesRoot, cwd, c);
          const items = collect(c.memoriesRoot, cwd, c);
          const lines = [`ZCode 记忆 · ${items.length} 条`];
          for (const { scope, dir } of dirs) {
            const idx = readText(join(dir, "MEMORY.md"));
            const n = idx.split(/\r?\n/).filter((l) => /^\s*[-*]\s+/.test(l)).length;
            lines.push(`- ${scope === "global" ? "全局" : "项目"}：${dir}（索引 ${n} 行）`);
          }
          return { kind: "success", text: lines.join("\n") };
        }

        const pool = collect(c.memoriesRoot, cwd, c);
        if (!pool.length) return { kind: "success", text: "当前工作区没有可见的 ZCode 记忆。" };

        if (verb === "list") {
          const project = pool.filter((x) => x.scope === "project").length;
          const lines = [`ZCode 记忆 · ${pool.length} 条（项目 ${project} / 全局 ${pool.length - project}）`];
          const sorted = pool.slice().sort(
            (a, b) =>
              (b.scope === "project") - (a.scope === "project") ||
              String(b.updated).localeCompare(String(a.updated)),
          );
          for (const it of sorted) {
            const hook = it.description
              ? ` — ${it.description.length > 100 ? `${it.description.slice(0, 100)}…` : it.description}`
              : "";
            lines.push(
              `- [${it.scope === "global" ? "全局" : "项目"}] ${it.title || it.name}` +
                `${hook}${it.updated ? `（${it.updated}）` : ""}`,
            );
          }
          return { kind: "success", text: lines.join("\n") };
        }

        if (verb === "projects") {
          const list = listWorkspaces(c);
          if (!list.length) return { kind: "success", text: "没有其他工作区记忆。" };
          if (!arg) {
            const lines = [`ZCode 工作区记忆 · ${list.length} 个`];
            for (const w of list) {
              lines.push(
                `- ${w.label}（${w.id}）· ${w.count} 个文件${w.updated ? ` · ${w.updated}` : ""}`,
              );
            }
            return { kind: "success", text: lines.join("\n") };
          }
          const ws = list.find(
            (w) => w.id === arg || w.label.toLowerCase() === arg.toLowerCase() || w.id.startsWith(arg),
          );
          if (!ws) return { kind: "error", text: `没有找到工作区「${arg}」。用 /memory projects 查看列表。` };
          const files = [];
          walkMd(ws.dir, files);
          const titles = indexTitles(readText(join(ws.dir, "MEMORY.md")));
          const lines = [`${ws.label}（${ws.id}）· ${files.length} 个文件`];
          for (const f of files) {
            const slug = basename(f, ".md");
            const rec = parseMemory(readText(f), f);
            lines.push(`- ${titles.get(slug.toLowerCase()) || rec.name}（${slug}）`);
          }
          return { kind: "success", text: lines.join("\n") };
        }

        if (verb === "search") {
          if (!arg) return { kind: "error", text: MEMORY_USAGE };
          const hits = pick(arg, pool, 5, c.minScore);
          if (!hits.length) return { kind: "success", text: `没有匹配「${arg}」的记忆。` };
          const parts = [`搜索「${arg}」命中 ${hits.length} 条：`];
          for (const { it, score } of hits) {
            const { body } = clipBody(it.body, 1200, tokenize(arg));
            parts.push(
              `### ${it.title || it.name} · ${it.scope === "global" ? "全局" : "项目"} · ${it.updated} · 匹配 ${score}\n` +
                `${it.description ? `> ${it.description}\n` : ""}${body}`,
            );
          }
          return { kind: "success", text: parts.join("\n\n") };
        }

        if (verb === "read") {
          if (!arg) return { kind: "error", text: MEMORY_USAGE };
          // /memory read <workspace>/<title>：跨工作区读取（查看器能力）。
          let ws = null;
          let want = arg;
          const slash = arg.indexOf("/");
          if (slash > 0) {
            const wsKey = arg.slice(0, slash);
            ws = listWorkspaces(c).find(
              (w) => w.id === wsKey || w.label.toLowerCase() === wsKey.toLowerCase(),
            );
            if (ws) want = arg.slice(slash + 1);
          }
          if (ws) {
            const found = findMemoryFile(ws.dir, want);
            if (!found) {
              const near = titleCandidates(ws.dir, want);
              return {
                kind: "error",
                text: `没有找到「${want}」${near.length ? `；接近的：${near.join("、")}` : ""}。`,
              };
            }
            const rec = parseMemory(readText(found), found);
            const title =
              indexTitles(readText(join(ws.dir, "MEMORY.md"))).get(basename(found, ".md").toLowerCase()) ||
              rec.name;
            return {
              kind: "success",
              text:
                `### ${title} · ${ws.label}（${ws.id}）\n` +
                `${rec.description ? `> ${rec.description}\n\n` : ""}${rec.body}`,
            };
          }
          const ranked = resolveByName(pool, arg);
          if (!ranked.length) {
            return { kind: "error", text: `没有找到「${arg}」。用 /memory list 或 /memory search <词> 查找。` };
          }
          if (ranked[0].tier <= 2) {
            const near = ranked.slice(0, 8).map(({ it }) => it.title || it.name).join("、");
            return { kind: "error", text: `没有精确名为「${arg}」的记忆；接近的：${near}。` };
          }
          const { it } = ranked[0];
          return {
            kind: "success",
            text:
              `### ${it.title || it.name} · ${it.scope === "global" ? "全局" : "项目"} · ${it.updated}\n` +
              `${it.description ? `> ${it.description}\n\n` : ""}${it.body}`,
          };
        }

        return { kind: "error", text: MEMORY_USAGE };
      } catch (e) {
        return { kind: "error", text: `memory 命令失败：${String(e?.message || e)}` };
      }
    },
  });
}

export function apply(ctx, config) {
  const readCfg = () => normCfg(config);

  // ---------- 读取：索引常驻（systemPrompt.section 要求同步） ----------
  // 只放「索引」——它随记忆文件变化，不随对话变化；正文走 memory_recall，避免上下文膨胀。
  // interpolate:false 必须加：MEMORY.md 是用户数据，含 {{...}} 时默认插值会让整个 prompt 组装抛错。
  // order 放在工具段（500+）之后：索引变化时少失效前面的工具指令与 schema。
  ctx.systemPrompt.section({
    name: "zcode-memory",
    order: 8900,
    interpolate: false,
    text: (context) => {
      const c = readCfg();
      if (!c.enabled) return "";
      const cwd = context?.agent?.session?.header?.cwd;
      const dirs = scopes(c.memoriesRoot, cwd, c);
      if (!dirs.length) return "";

      // 项目优先分配预算：全局索引变大时不能把项目索引整段吃掉。
      const ordered = [...dirs].sort((a, b) => (a.scope === "project" ? 0 : 1) - (b.scope === "project" ? 0 : 1));
      const unlimited = !(c.indexBudgetChars > 0);
      let remaining = c.indexBudgetChars;
      const parts = [];
      for (const { scope, dir } of ordered) {
        let idx = readText(join(dir, "MEMORY.md")).trim();
        if (!idx) continue;
        idx = stripMdLinks(idx);
        const piece = unlimited ? idx : clipLinesSmart(idx, Math.max(100, remaining));
        const chunk = `### ${scope === "global" ? "全局记忆" : "项目记忆"}索引\n${piece}`;
        parts.push(chunk);
        remaining -= chunk.length;
        if (!unlimited && remaining <= 100) break;
      }
      if (!parts.length) return "";
      const lines = [
        "[ZCode 记忆]",
        "真源是 ~/.zcode/cli/memories 下的 Markdown 文件。下面只是索引（每条一行：标题 — 摘要）。",
        "需要正文时：索引里已经点名相关的，用 memory_read 直接打开（给名字或标题，支持部分匹配）；" +
          "不确定该看哪条，再用 memory_recall 按关键词检索。不要凭标题编造内容。",
        "召回命中后直接采用正文作答，不要因为「不确定」就反复全盘检索或翻会话日志；" +
          "索引和 memory_recall 都没有时，直接说明记忆里没有，不要用 glob/grep/pwsh 递归扫描磁盘去找记忆。",
      ];
      if (c.writeEnabled) {
        const now = Date.now();
        lines.push(
          `今天是 ${localDate(now)}（${localWeekday(now)}）。保存记忆时把它当作「当天」，相对时间（今天/昨天/上周）` +
            "一律换算成绝对日期。",
          "主动记忆（不需要用户说「记住」）：出现非显而易见、可长期复用的事实时，用 memory_save 记一条。" +
            "典型：本机路径/版本限制/验证过的命令/环境坑、用户偏好、项目约定、根因明确的决策。" +
            "先查索引去重；一个事实一个文件；标题短、不带路径/日期，description 写清什么时候该用它；" +
            "正文写事实和结论，通常 5–15 行，不要寒暄/称呼/过程流水账。" +
            "不要记录显而易见的信息、一次性任务过程、临时状态、计划或状态摘要。",
          "保存前先在索引里找有没有已覆盖的条目：有就 memory_update 补充，没有才 memory_save；" +
            "相关记忆用 [[name]] 互链；写错了用 memory_delete 归档（不硬删）。",
        );
      }
      return lines.join("\n") + "\n\n" + parts.join("\n\n");
    },
  });

  // ---------- 按需召回 ----------
  ctx.tools.register({
    name: "memory_recall",
    description:
      "Recall long-term memories stored by ZCode in ~/.zcode/cli/memories. " +
      "Searches the current project's memory files (located by a hash of cwd, walking up to the " +
      "nearest ancestor that has memories) and the global scope, ranking name > title > description " +
      "> body keyword matches. Use when the injected MEMORY.md index mentions something relevant and " +
      "you need the full note, or when the user asks about past decisions, preferences, or project " +
      "history. Read-only.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", description: "关键词、记忆标题或主题（支持中英文）。" },
        scope: { type: "string", description: "'all'（默认）| 'project' | 'global'。" },
        topK: { type: "number", description: "返回条数，1–10，默认取插件配置。" },
      },
      required: ["query"],
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: "text", text: renderMatches(value) }],
    },
    async execute(args, exec) {
      const c = readCfg();
      if (!c.enabled) return { ok: false, message: "zcode-memory is disabled in settings." };
      const cwd = exec?.agent?.session?.header?.cwd;
      const query = String(args?.query ?? "").trim().slice(0, 2000);
      if (!query) return { ok: false, message: "query 不能为空。" };

      const rawScope = String(args?.scope ?? "all").toLowerCase();
      const scope = ["all", "project", "global"].includes(rawScope) ? rawScope : "all";
      const requested = Math.floor(Number(args?.topK));
      const topK = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 10) : c.recallTopK;

      const dirs = scopes(c.memoriesRoot, cwd, c);
      if (!dirs.length) {
        return {
          ok: true,
          message: `未找到 ZCode 记忆目录（cwd=${cwd ?? "?"}，已向上查找）。请确认 memoriesRoot 配置。`,
          matches: [],
        };
      }

      const pool = collect(c.memoriesRoot, cwd, c, scope === "all" ? null : scope);
      const hits = pick(query, pool, topK, c.minScore);
      if (!hits.length) {
        return { ok: true, hit: false, message: `没有匹配到记忆（query=${query}，scope=${scope}）。`, matches: [] };
      }

      let remainingTotal = c.recallTotalChars;
      const matches = [];
      for (const { it, tokens, score } of hits) {
        // 第一条无论如何返回，避免 total 配小了直接吞掉全部结果。
        if (matches.length > 0 && remainingTotal <= 200) break;
        const per = Math.min(c.recallBodyChars, Math.max(200, remainingTotal));
        const { body, truncated } = clipBody(it.body, per, tokens);
        // 显式挑字段：originSessionId 不进输出（schema 未声明，且不该泄露给模型）。
        const { name, title, description, type, scope, updated, related, file, rel } = it;
        const { ageDays, stale } = ageOf(it.mtimeMs);
        matches.push({
          name,
          title,
          description,
          type,
          scope,
          updated,
          ageDays,
          stale,
          related,
          file,
          rel,
          body,
          truncated,
          score: Math.round(score),
        });
        remainingTotal -= body.length;
      }
      return { ok: true, hit: matches.length > 0, message: `命中 ${matches.length} 条`, matches };
    },
  });

  // ---------- 按名/标题直接打开（对齐 ZCode：索引里看到哪条就读哪条） ----------
  ctx.tools.register({
    name: "memory_read",
    description:
      "Open one memory note by its exact name (slug) or the exact title shown in the injected ZCode memory " +
      "index. Prefer this over memory_recall when the index already names the memory you need: it returns " +
      "that note's full body in one call, with no keyword ranking. Partial names also open the note; partial " +
      "titles only return a candidate list (hit:false) to pick from. Multiple matches share a character budget.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "记忆名字（slug）或索引里显示的标题，可只给一部分。" },
        scope: { type: "string", description: "'all'（默认）| 'project' | 'global'。" },
        maxChars: { type: "number", description: "单条正文上限，默认 8000；多条共用 recallTotalChars 预算（最低 12000）；0 = 不限制。" },
      },
      required: ["name"],
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: "text", text: renderMatches(value) }],
    },
    async execute(args, exec) {
      const c = readCfg();
      if (!c.enabled) return { ok: false, message: "zcode-memory is disabled in settings." };
      const cwd = exec?.agent?.session?.header?.cwd;
      const want = String(args?.name ?? "").trim().slice(0, 300);
      if (!want) return { ok: false, message: "name 不能为空。" };

      const rawScope = String(args?.scope ?? "all").toLowerCase();
      const scope = ["all", "project", "global"].includes(rawScope) ? rawScope : "all";
      const dirs = scopes(c.memoriesRoot, cwd, c);
      if (!dirs.length) {
        return { ok: true, hit: false, message: `未找到 ZCode 记忆目录（cwd=${cwd ?? "?"}）。`, matches: [] };
      }

      const items = collect(c.memoriesRoot, cwd, c, scope === "all" ? null : scope);
      const ranked = resolveByName(items, want);
      if (!ranked.length) {
        // 没匹配上：给出最接近的几条标题，省得模型再盲猜名字。
        const near = pick(want, items, 5, 0)
          .map((x) => `${x.it.title || x.it.name}（${x.it.name}）`)
          .join("、");
        return {
          ok: true,
          hit: false,
          message: `没有名为「${want}」的记忆。${near ? `接近的有：${near}。` : ""}可以用 memory_recall 换关键词再找。`,
          matches: [],
        };
      }

      const topTier = ranked[0].tier;
      // tier ≤2 只是"名字或描述里提到过"，不叫打开成功：只给候选名字，别把无关正文喂给模型。
      if (topTier <= 2) {
        const near = ranked
          .slice(0, 8)
          .map(({ it }) => `${it.title || it.name}（${it.name}）`)
          .join("、");
        return {
          ok: true,
          hit: false,
          message: `没有精确名为「${want}」的记忆，只有这些标题/描述提到过：${near}。请挑一个准确名字再调 memory_read。`,
          matches: [],
        };
      }

      // 只认显式数字：Number(null)/Number("") 都是 0，会把"没传"误判成"不限"。
      const rawMax = args?.maxChars;
      const hasMax = typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax >= 0;
      const unlimited = hasMax && rawMax === 0;
      const per = unlimited ? Infinity : hasMax ? Math.max(200, Math.floor(rawMax)) : 8000;
      // 总量预算：多条匹配共用，避免一次误调用吃掉几万 token。
      let remaining = unlimited ? Infinity : Math.max(c.recallTotalChars, 12000);
      const tokens = tokenize(want);
      const matches = [];
      const seenBodies = new Set();
      let consumed = 0;
      for (const { it } of ranked.slice(0, topTier === 4 ? 3 : 2)) {
        consumed++;
        if (matches.length > 0 && remaining <= 200) break;
        // 全局/项目各有一份完全相同的同名条目时只返回一份，省 token。
        const fp = `${it.rel}\u0000${it.body}`;
        if (seenBodies.has(fp)) continue;
        seenBodies.add(fp);
        const cap = Math.min(per, Math.max(500, remaining));
        const { body, truncated } = Number.isFinite(cap) ? clipBody(it.body, cap, tokens) : { body: it.body, truncated: false };
        const { name, title, description, type, scope: sc, updated, related, file, rel } = it;
        const { ageDays, stale } = ageOf(it.mtimeMs);
        matches.push({ name, title, description, type, scope: sc, updated, ageDays, stale, related, file, rel, body, truncated });
        remaining -= body.length;
      }
      const next = ranked[consumed];
      let ambiguous = "";
      if (next && next.tier === ranked[0].tier) {
        ambiguous =
          `有 ${ranked.length} 条同级匹配，已返回前 ${matches.length} 条；其余：` +
          ranked.slice(consumed, consumed + 5).map(({ it }) => it.title || it.name).join("、") +
          "。";
      } else if (ranked.length > consumed) {
        ambiguous = `另有 ${ranked.length - consumed} 条较低匹配未返回。`;
      }
      return { ok: true, hit: true, message: `${ambiguous}打开 ${matches.length} 条`, matches };
    },
  });

  registerWriteTools(ctx, readCfg);
  registerMemoryCommand(ctx, readCfg);
  registerAutoRemember(ctx, readCfg);
}
