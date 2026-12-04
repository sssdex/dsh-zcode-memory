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
import { createHash } from "node:crypto";
import { homedir } from "node:os";

export const name = "zcode-memory";

// cordis 依赖注入：未声明就访问 ctx.systemPrompt / ctx.tools 会直接抛错。
export const inject = ["systemPrompt", "tools"];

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
function indexTitles(md) {
  const map = new Map();
  const re = /^[-*]\s*\[(.+?)\]\((.+?\.md)\)/gm;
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
        related: parseLinks(rec.body, slug),
      });
    }
  }
  // 去重键用相对路径（不同子目录允许同名），project（更具体）优先。
  const seen = new Map();
  for (const it of items) {
    const k = it.rel.toLowerCase();
    if (!seen.has(k) || it.scope === "project") seen.set(k, it);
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
    return "没有匹配到记忆。若用户问的是本机/项目历史，可换一个更具体的关键词再试一次；仍无则直接说明「记忆里没有」。";
  }
  const head =
    `命中 ${v.matches.length} 条。**直接采用下面正文作答，不要再全盘检索或翻会话日志**；` +
    "只有正文明确缺少细节时才再次调用 recall。\n\n";
  return (
    head +
    v.matches
      .map(
        (m) =>
          `### ${m.title || m.name}${m.type ? ` (${m.type})` : ""}${m.scope === "global" ? " · 全局" : " · 项目"}` +
          `${m.updated ? ` · ${m.updated}` : ""}${m.truncated ? " · 已截断" : ""}${m.score != null ? ` · 匹配 ${m.score}` : ""}\n` +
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
  return `- [${t}](${slug}.md) — ${d}`;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function upsertIndexLine(md, rel, line) {
  const text = String(md || "").trim() ? md : "# Memory Index\n";
  const re = new RegExp(`^[-*] \\[.*?\\]\\(${escapeRe(rel)}\\)[^\\n]*$`, "m");
  // 函数替换：line 里的 $& / $' 不能被当成替换模式。
  if (re.test(text)) return text.replace(re, () => line);
  return text.replace(/\s*$/, "") + "\n" + line + "\n";
}

function removeIndexLine(md, rel) {
  const re = new RegExp(`^[-*] \\[.*?\\]\\(${escapeRe(rel)}\\)[^\\n]*\\n?`, "m");
  return String(md || "").replace(re, "");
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
  for (const f of files) {
    if (isIndexPath(dir, f)) continue;
    const rec = parseMemory(readText(f), f);
    if (rec.name.toLowerCase() === want) return f;
  }
  return null;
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
      "Update an existing ZCode/WorkBuddy memory by name: replace body and/or description, then resync its " +
      "MEMORY.md index line. Read-modify-write runs under a directory lock; aborts if the file changed underneath.",
    parameters: {
      ...common,
      properties: {
        name: { type: "string", description: "Memory slug or frontmatter name." },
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
        if (!found) return { ok: false, message: `找不到记忆 "${name}"` };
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
      "Archive a ZCode/WorkBuddy memory by name: move the file into _archive/ (never hard-delete) and remove its " +
      "MEMORY.md index line. Use when the user asks to forget something or a memory is obsolete.",
    parameters: {
      ...common,
      properties: {
        name: { type: "string", description: "Memory slug or frontmatter name." },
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
        if (!found) return { ok: false, message: `找不到记忆 "${name}"` };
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
        indexLines += (md.match(/^[-*] \[/gm) || []).length;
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
      return [
        "[ZCode 记忆]",
        "真源是 ~/.zcode/cli/memories 下的 Markdown 文件。下面只是索引（每条一行：标题 — 摘要）。",
        "需要正文时调用 memory_recall（按 title/description/关键词检索），不要凭标题编造内容。",
        "召回命中后直接采用正文作答，不要因为「不确定」就反复全盘检索或翻会话日志；recall 明确返回空时，直接说明记忆里没有。",
        "",
        parts.join("\n\n"),
      ].join("\n");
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
        matches.push({
          name,
          title,
          description,
          type,
          scope,
          updated,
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

  registerWriteTools(ctx, readCfg);
}
