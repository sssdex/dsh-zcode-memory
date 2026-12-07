// memory.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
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
import { SEG, STOP, SYNONYMS, expandHome, isPlainDir, isRealDirChain, pathKey, readText, scopes, sensitiveMemorySegment } from "./base.mjs";
import { unquote } from "./index-render.mjs";

// 本地日期（UTC 会让 UTC+8 的晚间 mtime 显示成前一天）。
export function localDate(ms) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

// 中文星期：模型不该靠日期自己推星期（2026-12-05 实测被说成星期五）。
export function localWeekday(ms) {
  return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][new Date(ms).getDay()];
}

// 状态里的时间戳一律以 ISO 存储，展示时换成本地日期（与其余记忆展示一致，UTC 会差一天）。
export function localStamp(iso) {
  const ms = Date.parse(String(iso || ""));
  return Number.isFinite(ms) ? localDate(ms) : String(iso || "");
}

// 记忆的"年龄"：>30 天按 ZCode 的记忆语义只能当时间点观察，引用前要验证。
export const DAY_MS = 86400000;
export function ageOf(ms) {
  if (!Number.isFinite(ms)) return { ageDays: 0, stale: false };
  const ageDays = Math.max(0, Math.floor((Date.now() - ms) / DAY_MS));
  return { ageDays, stale: ageDays > 30 };
}

// 解析 ZCode 记忆文件的 frontmatter（name / description / metadata.type）。
export function parseMemory(text, file) {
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
      // flow 写法：metadata: {type: user, originSessionId: x}（原生用真 YAML，能读；这里补上）
      const flow = /^metadata:[ \t]*\{(.*)\}[ \t]*$/.exec(line);
      if (flow) {
        flush();
        inMeta = false;
        for (const part of flow[1].split(",")) {
          const kv = /^[ \t]*([A-Za-z_][\w-]*)[ \t]*:[ \t]*(.*)$/.exec(part);
          if (!kv) continue;
          const v = unquote(kv[2].trim());
          if (kv[1] === "type") meta.type = v;
          else if (kv[1] === "originSessionId") meta.originSessionId = v;
        }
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
export function indexTitles(md) {
  const map = new Map();
  const re = /^[ \t]*[-*][ \t]*\[(.+?)\]\((.+?\.md)\)/gm;
  let m;
  while ((m = re.exec(md))) {
    map.set(basename(m[2].replace(/\\/g, "/"), ".md").toLowerCase(), m[1].trim());
  }
  return map;
}

// 递归收集记忆文件（ZCode 支持子目录；拒绝 symlink、限制深度防环）。
export function walkMd(dir, out, depth = 0) {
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
    // 敏感段目录（config/agents/.git/node_modules…）不是记忆：读侧也一并隐藏，
    // 否则这些文件会「可见、可读、但 update/delete 全部拒绝」，变成无法修正的僵尸条目。
    if (ent.isDirectory() && sensitiveMemorySegment(ent.name)) continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      walkMd(full, out, depth + 1);
    } else if (ent.name.endsWith(".md") && ent.name.toLowerCase() !== "memory.md") {
      out.push(full);
    }
  }
}

// 解析正文里的 [[slug]] 交叉链接，排除自身。
export function parseLinks(body, selfSlug) {
  const out = new Set();
  const re = /\[\[([^\]|]+?)(?:\|[^\]]+)?\]\]/g;
  let m;
  while ((m = re.exec(body))) {
    const s = m[1].trim().toLowerCase();
    if (s && s !== selfSlug) out.add(s);
  }
  return [...out];
}

// 同名 + 正文指纹折叠：同一事实在主根与只读来源（外部/fallback）各存一份时只留一份。
// 结果与遍历顺序无关——可写主根副本一定会替换先到的只读副本；两个可写副本内容相同
// 时只留第一个（注入两份同样的正文没有意义）。memory_recall / 自动召回共用这一份口径。
export function foldMirrorCopies(items) {
  const fpOf = (it) => `${it.name}\u0000${it.body}`;
  const byFp = new Map();
  for (const it of items) {
    const fp = fpOf(it);
    const prev = byFp.get(fp);
    if (!prev || (prev.readOnly === true && it.readOnly !== true)) byFp.set(fp, it);
  }
  return [...byFp.values()];
}

export function collect(root, cwd, cfg, scopeFilter, dirsOverride) {
  const items = [];
  const entries = dirsOverride || scopes(root, cwd, cfg);
  for (const { scope, dir, external, fallback, root: storeRoot } of entries) {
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
        // 来源标记：读工具要能告诉调用方"这条来自外部只读库/回退库"，不能只靠绝对路径猜。
        external: external === true,
        fallback: fallback === true,
        readOnly: external === true || fallback === true,
        root: String(storeRoot || ""),
        _dir: dir,
        rel,
        title: titles.get(slug) || "",
        updated: localDate(st.mtimeMs),
        mtimeMs: st.mtimeMs,
        related: parseLinks(rec.body, slug),
      });
    }
  }
  // 去重键带上 scope 与目录：全局与项目允许同名；fallbackCwd 作为次级 project scope 时
  // 两个项目目录也可能出现同名文件，不能互相覆盖（scope 过滤后仍各自可见）。
  const seen = new Map();
  for (const it of items) {
    const k = `${it.scope}\u0000${pathKey(it._dir)}\u0000${pathKey(it.rel)}`;
    if (!seen.has(k)) seen.set(k, it);
  }
  const out = [...seen.values()];
  for (const it of out) delete it._dir;
  return out;
}

// 单字同义词键（断/卡/慢）只在「这个字独立出现」时扩展：
// 「判断一下」里的「断」、「卡顿」里的「卡」都不该扩出 timeout/掉线（实测假阳性）。
// 独立 = 前后都不是汉字（标点/空格/串首尾都算）。
export function standaloneCharHit(q, ch) {
  return new RegExp(`(?:^|[^\\u4e00-\\u9fff])${ch}(?:[^\\u4e00-\\u9fff]|$)`).test(String(q));
}

// 英文按词、中文用 Intl.Segmenter 分词 + 2-gram 兜底；同义词做低权重扩展。
// 返回 [{ t, w, o }]，w 为权重（原词 1，2-gram 0.45，同义词 0.4），o=1 表示原词。
// 截断时原词优先：宁可丢扩展词，也不丢用户真正输入的词（旧版按插入序截 256，
// 长查询里扩展词会把原词挤出预算）。
export const TOKEN_CAP = 512;
export function tokenize(q) {
  const orig = new Map();
  const syn = new Map();
  const add = (map, t, w) => {
    if (!t) return;
    const k = String(t).toLowerCase().trim();
    if (!k) return;
    map.set(k, Math.max(map.get(k) || 0, w));
  };
  const lower = String(q || "").toLowerCase();
  for (const w of lower.match(/[a-z0-9_./:#@-]{2,}/g) || []) if (!STOP.has(w)) add(orig, w, 1);
  const cjkRuns = String(q).match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (SEG) {
      for (const { segment, isWordLike } of SEG.segment(run)) {
        if (isWordLike && segment.length >= 2) add(orig, segment, 1);
      }
    } else {
      add(orig, run, 1);
    }
    // 2-gram 兜底：Segmenter 切不出的专有名词 / 新词。
    for (let i = 0; i + 2 <= run.length; i++) add(orig, run.slice(i, i + 2), 0.45);
  }
  for (const [base, syns] of Object.entries(SYNONYMS)) {
    const hit = base.length === 1 ? standaloneCharHit(q, base) : String(q).includes(base);
    // 扩展词权重 0.4：够用来召回语义变体，但几个扩展词叠起来也不能压过原词本身
    // （实测 0.6 会让「掉线+timeout+fastboot」把「断网」精确标题挤出 top-3）。
    if (hit) for (const s of syns) add(syn, s, 0.4);
  }
  const out = [...orig.entries()].map(([t, w]) => ({ t, w, o: 1 }));
  const rest = [...syn.entries()].filter(([t]) => !orig.has(t)).sort((a, b) => b[1] - a[1]);
  for (const [t, w] of rest) {
    if (out.length >= TOKEN_CAP) break;
    out.push({ t, w, o: 0 });
  }
  return out.slice(0, TOKEN_CAP);
}

// 关键词出现次数（不用 split，避免为长正文每个 token 分配数组）。
export function countOcc(hay, needle) {
  let c = 0;
  let i = 0;
  while ((i = hay.indexOf(needle, i)) !== -1) {
    c++;
    i += needle.length;
  }
  return c;
}

// 打分（v0.13）：
//   - 门槛用**相对匹配率** ratio = 字段分 / (5 × 命中 token 的权重和)。字段权重或分词
//     权重再怎么调，ratio 的含义都不变——绝对分阈值（旧 minScore=3）本质上无法维护：
//     「2 字词只命中标题」= 4×0.45 = 1.8 < 3 直接必漏，英文命中正文 = 3.00 刚好卡线。
//   - 排序分额外乘 IDF（唯一词最多 2×）、body 长度归一、温和时效加成，只影响名次。
export function pick(query, items, topK, opts = {}) {
  const minScore = Number(opts.minScore) || 0;
  const minRatio = Number.isFinite(Number(opts.minRatio)) ? Number(opts.minRatio) : 0.5;
  const tokens = tokenize(query);
  if (!tokens.length) return [];
  const N = items.length;
  const docs = items.map((it) => ({
    it,
    t: (it.title || "").toLowerCase(),
    n: String(it.name || "").toLowerCase(),
    d: String(it.description || "").toLowerCase(),
    b: String(it.body || "").toLowerCase(),
    len: String(it.body || "").length,
  }));
  const avgLen = Math.max(200, docs.reduce((a, d) => a + d.len, 0) / Math.max(1, docs.length));
  // df：含该 token 的记忆条数。collect() 已经把整个候选集读进内存，顺手就能算。
  const df = new Map();
  for (const { t } of tokens) {
    let c = 0;
    for (const d of docs) if (d.t.includes(t) || d.n.includes(t) || d.d.includes(t) || d.b.includes(t)) c++;
    df.set(t, c);
  }
  const idfOf = (t) => {
    const c = df.get(t) || 0;
    if (c <= 0) return 1;
    // 唯一词最多 2×（不压过字段权重差 4 vs 5，但足以压过「同一词刷 8 次」的加成）。
    return Math.min(2, 1 + Math.log(N / c) / Math.log(Math.max(N, 2)));
  };
  const now = Date.now();
  // 长查询才要求至少两个 token 命中；短查询单词命中即可（更严的门槛实测会误杀口语）。
  // 只数**原词**：同义词扩展会把 token 数推过 6，若一起数，「断网」这种两字查询会被
  // 抬到 2-hit 门槛，而真正含「断网」的记忆只命中 1 个原词 → 被一刀切掉。
  const needHits = tokens.filter((x) => x.o).length >= 6 ? 2 : 1;
  return docs
    .map((d) => {
      let s = 0; // 排序分
      let fieldScore = 0; // 门槛分：只含字段权重
      let base = 0; // 命中 token 的理论上限（都按 name 权重算）
      let hits = 0;
      let origHit = false;
      for (const { t, w, o } of tokens) {
        const bodyCount = countOcc(d.b, t);
        const titleHit = d.t.includes(t);
        const nameHit = d.n.includes(t);
        const descHit = d.d.includes(t);
        if (!titleHit && !nameHit && !descHit && !bodyCount) continue;
        hits++;
        const idf = idfOf(t);
        let field = 0;
        if (titleHit) field += 4 * w;
        if (nameHit) field += 5 * w;
        if (descHit) field += 3 * w;
        // 正文命中固定 3 分，**不给重复次数加分**：刷 8 次的噪声条目正是要压掉的目标。
        // 只有「仅正文命中」才按长度归一（长正文里的同一个词信息量更低）；标题/描述
        // 已经点明主题时，正文多长都不该影响它的地位。
        let scored = field;
        if (bodyCount) {
          const lenFactor = Math.min(1.2, Math.max(0.7, Math.sqrt(avgLen / Math.max(1, d.len))));
          scored += 3 * w * (field > 0 ? 1 : lenFactor);
          field += 3 * w;
        }
        s += scored * idf;
        fieldScore += field;
        base += 5 * w;
        if (o) origHit = true;
      }
      if (!hits) return { it: d.it, s: 0, hits: 0, ratio: 0 };
      // 只靠同义词扩展命中的条目（用户没写这个词）在**排序**上打折：
      // 扩展词只该补召回，不该把真正含该词的记忆挤下去（实测「断网」的精确标题会被
      // 「掉线/timeout/fastboot」的扩展命中挤到第 4）。门槛分不打折，召回数量不变。
      if (!origHit) s *= 0.6;
      // 时效：半年内最多 +15%，两年以上接近 1。只在同分附近起决定作用，不做硬过期。
      const ageDays = Math.max(0, (now - (Number(d.it.mtimeMs) || now)) / 86400000);
      s *= 1 + 0.15 * Math.exp(-ageDays / 180);
      return { it: d.it, s, hits, ratio: base > 0 ? fieldScore / base : 0 };
    })
    .filter((x) => x.hits >= needHits && x.ratio >= minRatio && (minScore <= 0 || x.s >= minScore))
    .sort((a, b) => b.s - a.s || String(b.it.updated).localeCompare(String(a.it.updated)))
    .slice(0, topK)
    .map((x) => ({ it: x.it, tokens, score: x.s }));
}

// 按命中位置取窗口：在候选起点里选「窗口内命中 token 数最多」的那个，
// 避免多 token 查询时 focus 落在开头、把正文尾部的答案切掉。
export function clipBody(s, n, tokens) {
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
  // 命中在开头（start=0）而正文超预算：单窗只能给前缀，而结论常写在结尾 → 改成
  // 头 + 尾两段（总长仍受 n 约束，中段标注省略）。命中在别处时单窗已经包含命中词，
  // 保持原行为（避免把命中本身切掉）。
  if (start === 0 && s.length > n) {
    const half = Math.max(40, Math.floor((n - 24) / 2));
    let head = s.slice(0, half);
    const hnl = head.lastIndexOf("\n");
    if (hnl >= half / 2) head = head.slice(0, hnl);
    let tailStart = s.length - half;
    const tnl = s.indexOf("\n", tailStart);
    if (tnl >= 0 && tnl - tailStart <= half / 2) tailStart = tnl + 1;
    if (tailStart > head.length) {
      const omitted = tailStart - head.length;
      return { body: `${head}\n…（略去中段 ${omitted} 字符）…\n${s.slice(tailStart)}`, truncated: true };
    }
  }
  const prefix = start > 0 ? "…（前略）\n" : "";
  const suffix = "\n…（已截断）";
  const avail = Math.max(0, n - prefix.length - suffix.length);
  return { body: prefix + s.slice(start, start + avail) + suffix, truncated: true };
}

export function renderMatches(v) {
  if (!v?.ok) return v?.message || "memory_recall failed";
  if (!v.matches?.length) {
    return (
      (v.message ? `${v.message}\n` : "") +
      "若用户问的是本机/项目历史，可换一个更具体的关键词再试一次；仍无则直接说明「记忆里没有」。"
    );
  }
  const aged = v.matches.filter((m) => !m.stale && m.ageDays > 1);
  const head =
    `命中 ${v.matches.length} 条。**直接采用下面正文作答，不要再全盘检索或翻会话日志**；` +
    "只有正文明确缺少细节时才再次调用 memory_recall / memory_read。" +
    (v.matches.some((m) => m.stale) ? "\n标注「已 N 天未更新」的记忆是当时的事实，引用前先验证是否仍成立。" : "") +
    (aged.length
      ? "\n记忆是时间点观察，不是实时状态；其中提到的文件/函数/flag 可能在之后被改过，引用前先验证。"
      : "") +
    "\n\n";
  return (
    head +
    v.matches
      .map(
        (m) =>
          `### ${m.title || m.name}${m.type && m.type !== "project" ? ` (${m.type})` : ""}${m.scope === "global" ? " · 全局" : " · 项目"}${m.readOnly ? " · 只读" : ""}` +
          `${m.updated ? ` · ${m.updated}` : ""}${m.stale ? ` · 已 ${m.ageDays} 天未更新` : m.ageDays > 1 ? ` · 记录于 ${m.ageDays} 天前` : ""}` +
          `${m.truncated ? " · 已截断" : ""}${m.score != null ? ` · 匹配 ${m.score}` : ""}\n` +
          // 路径始终给：memory_read 不可用/工具被裁剪的会话可直接用原生 Read 沿此路径读。
          (m.file ? `文件：${m.file}\n` : "") +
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

export const OUTPUT_SCHEMA = {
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
          // 外部只读库（extraReadRoots）的条目：模型据此知道这份正文不能改。
          readOnly: { type: "boolean" },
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

// 只枚举工作区目录（不 walk 文件）：设置页/查看器随后各自 walk 一次，
// 避免「listWorkspaces 先 walk 一遍算 count/updated，addDir 再 walk 一遍」的双走查。
// 目录本身是 symlink/junction 时拒绝（与 isPlainDir 的读侧口径一致）。
export function listWorkspaceDirs(cfg) {
  const root = join(expandHome(cfg.memoriesRoot), "projects");
  // projects 本身是 junction 时整个“工作区树”不可信：统一拒绝，与写侧一致。
  if (!isPlainDir(root)) return [];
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
    if (!isRealDirChain(root, dir)) continue;
    out.push({ id: ent.name, label: ent.name.replace(/-[a-f0-9]{16}$/i, "") || ent.name, dir });
  }
  return out;
}

// 列出 memoriesRoot/projects 下所有工作区（ZCode 记忆查看器的"工作区树"）。
// 只读；拒绝 symlink；按最近更新时间倒序。
export function listWorkspaces(cfg) {
  const out = [];
  for (const ws of listWorkspaceDirs(cfg)) {
    const files = [];
    walkMd(ws.dir, files);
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
    out.push({ ...ws, count: files.length, updated: updated ? localDate(updated) : "" });
  }
  return out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)) || a.id.localeCompare(b.id));
}
