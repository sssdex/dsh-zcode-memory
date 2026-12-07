// write.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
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
import { WIN, canonicalPath, canonicalWritePath, detectEol, expandHome, findProjectDirInfo, isPlainDir, pathIsUnder, pathKey, projectHash, readScopes, readText, readUtf8Strict, relInDir, sensitiveMemorySegment } from "./base.mjs";
import { dropTrailingHighSurrogate } from "./index-render.mjs";
import { indexTitles, parseMemory, walkMd } from "./memory.mjs";

// ===================== 写入（对齐 ZCode 文件协议） =====================
// 真源仍是 Markdown：一个事实一个文件 + MEMORY.md 索引一行。
// 安全：memory root 内路径校验、目录锁、temp+rename 原子写、删除只归档。

export function slugify(s) {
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
export function yamlScalar(v) {
  const s = String(v ?? "").replace(/[\u0000-\u001f]+/g, " ").trim();
  return JSON.stringify(s);
}

// 一条记忆正文的上限。抽取路径一直在 6000 字符处截断，但工具直写（memory_save/update）
// 原先没有上限：一条巨型正文会把索引行/上下文撑坏，也让 recall 的窗口失去意义。
export const MEMORY_BODY_MAX_CHARS = 6000;
// replace 精修时给模型看的旧正文窗口（比新正文上限宽：要能看见整段旧事实再决定是否替换）。
export const REPLACE_BODY_MAX_CHARS = 12000;

// 超长正文按前缀截断（不静默丢尾部：调用方要把 truncated 提示给模型）。
// 6000 是 UTF-16 单元数；截断点若落在代理对中间，回退一个单元避免写出孤立代理。
export function capMemoryBody(body) {
  const s = String(body ?? "");
  if (s.length <= MEMORY_BODY_MAX_CHARS) return { body: s, truncated: false };
  return { body: dropTrailingHighSurrogate(s.slice(0, MEMORY_BODY_MAX_CHARS)), truncated: true };
}

export function bodyCapNote(truncated) {
  return truncated
    ? `（正文超过 ${MEMORY_BODY_MAX_CHARS} 字符，已截断保留前 ${MEMORY_BODY_MAX_CHARS} 字符；细节请拆到独立记忆）`
    : "";
}

export function renderMemory({ name, description, type, body, sessionId }) {
  const lines = [
    "---",
    `name: ${yamlScalar(name)}`,
    `description: ${yamlScalar(description)}`,
    "metadata:",
    "  node_type: memory",
    `  type: ${yamlScalar(type || "project")}`,
  ];
  if (sessionId) lines.push(`  originSessionId: ${yamlScalar(sessionId)}`);
  lines.push("---", "");
  return lines.join("\n") + String(body || "").trim() + "\n";
}

// flow map 的顶层逗号切分：尊重引号与 []/{} 嵌套。
// 直接 split(",") 会把 `{type: user, tags: [a, b]}` 切成半截列表，产出非法 YAML。
// 引号只在「值的起始位置」（行首 / `:` / `,` 之后）才算开引号：plain scalar 里的撇号
// （`O'Neil`、`it's`）不是引号，否则后续逗号不再切分，键被合并成一行、YAML 变非法（复查 P1）。
export function splitFlowPairs(s) {
  const out = [];
  let depth = 0;
  let quote = "";
  let escapeNext = false;
  let cur = "";
  let lastSig = "";
  for (const ch of String(s || "")) {
    if (quote) {
      // 双引号串里的反斜杠转义：`\"` 不闭合（复查 P2）。
      if (quote === '"' && ch === "\\") {
        cur += ch;
        escapeNext = true;
        continue;
      }
      if (escapeNext) {
        cur += ch;
        escapeNext = false;
        lastSig = ch;
        continue;
      }
      cur += ch;
      if (ch === quote) {
        quote = "";
        lastSig = ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      // 只在值开头（前一有效字符是 : 或 , 或还没出现）当引号。
      if (lastSig === "" || lastSig === ":" || lastSig === ",") {
        quote = ch;
        cur += ch;
        continue;
      }
      cur += ch;
      lastSig = ch;
      continue;
    }
    if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
      lastSig = ",";
      continue;
    }
    cur += ch;
    if (ch.trim()) lastSig = ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

// 更新已有记忆：只替换明确给出的字段，保留原 frontmatter 的未知键（tags/created/自定义）、
// 顺序与引号风格。原生只用 Write/Edit 改局部，从不整份重写；直接 renderMemory 会丢字段、
// 还会把 name 改成文件名，导致 [[name]] 交叉链接失效。
export function updateMemoryText(raw, { slug, description, type, body, sessionId }) {
  const text = String(raw || "");
  const m = /^(---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(text);
  if (!m) return renderMemory({ name: slug, description, type, body, sessionId });
  const eol = m[0].includes("\r\n") ? "\r\n" : "\n";
  const lines = m[2].split(/\r?\n/);

  // 1) 定位 metadata 块；flow 写法先就地展开成块式，避免追加第二个 metadata 键。
  let metaStart = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^metadata:[ \t]*$/.test(lines[i])) {
      metaStart = i;
      break;
    }
    const flow = /^metadata:[ \t]*\{(.*)\}[ \t]*$/.exec(lines[i]);
    if (flow) {
      const pairs = splitFlowPairs(flow[1])
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => `  ${p}`);
      lines.splice(i, 1, "metadata:", ...pairs);
      metaStart = i;
      break;
    }
  }
  // 块范围：从 metadata 行后第一条非缩进非空行为止。
  let metaEnd = metaStart >= 0 ? metaStart + 1 : -1;
  if (metaStart >= 0) {
    while (metaEnd < lines.length && (/^[ \t]/.test(lines[metaEnd]) || lines[metaEnd].trim() === "")) metaEnd++;
  }

  // 2) 先处理 metadata 块（插入/替换），再动顶层行：插入会让下标整体平移，
  //    必须在这一步算完，不能留到后面用旧的 metaStart。
  if (metaStart >= 0) {
    let hasNodeType = false;
    let hasType = false;
    let hasOrigin = false;
    for (let i = metaStart + 1; i < metaEnd; i++) {
      const l = lines[i];
      if (/^[ \t]+node_type:/.test(l)) {
        hasNodeType = true;
        lines[i] = l.replace(/^([ \t]+)node_type:.*$/, "$1node_type: memory");
      } else if (/^[ \t]+type:/.test(l)) {
        hasType = true;
        if (type !== undefined) lines[i] = l.replace(/^([ \t]+)type:.*$/, `$1type: ${yamlScalar(type)}`);
      } else if (/^[ \t]+originSessionId:/.test(l)) {
        hasOrigin = true;
      }
    }
    const add = [];
    if (!hasNodeType) add.push("  node_type: memory");
    if (!hasType) add.push(`  type: ${yamlScalar(type || "project")}`);
    if (!hasOrigin && sessionId) add.push(`  originSessionId: ${yamlScalar(sessionId)}`);
    if (add.length) {
      lines.splice(metaEnd, 0, ...add);
      metaEnd += add.length;
    }
  } else {
    lines.push("metadata:", "  node_type: memory", `  type: ${yamlScalar(type || "project")}`);
    if (sessionId) lines.push(`  originSessionId: ${yamlScalar(sessionId)}`);
  }

  // 3) 顶层 name/description（metadata 块内的行不参与）。
  //    description 可能是块标量（> / |）或多行 plain：替换时必须吞掉后续缩进续行，
  //    否则残留的续行会让整个 frontmatter 变成非法 YAML。
  let hasName = false;
  let hasDesc = false;
  const edits = [];
  for (let i = 0; i < lines.length; i++) {
    if (metaStart >= 0 && i >= metaStart && i < metaEnd) continue;
    if (/^name:/.test(lines[i])) {
      hasName = true;
    } else if (/^description:/.test(lines[i])) {
      hasDesc = true;
      if (description !== undefined) {
        let j = i + 1;
        while (j < lines.length && (/^[ \t]/.test(lines[j]) || lines[j].trim() === "")) j++;
        edits.push({ start: i, end: j, text: `description: ${yamlScalar(description)}` });
      }
    }
  }
  // 倒序替换，避免前面的 splice 让后面的下标错位。
  edits.sort((a, b) => b.start - a.start);
  for (const e of edits) lines.splice(e.start, e.end - e.start, e.text);
  if (!hasName) lines.unshift(`name: ${yamlScalar(slug)}`);
  if (!hasDesc) lines.unshift(`description: ${yamlScalar(description)}`);
  return `---${eol}${lines.join(eol)}${eol}---${eol}${eol}${String(body || "").trim()}${eol}`;
}

export function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 索引写入的乐观并发：外部写者（ZCode 直写 / 模型 Write）不参与目录锁。
// 写前确认索引与构建时一致；被改过就拿最新内容重新应用 mutate（最多 3 次），
// 避免整文件覆盖掉别人刚追加的索引行。
export function writeIndexGuarded(file, mutate) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = existsSync(file) ? readUtf8Strict(file) : "";
    if (before == null) {
      throw new Error("MEMORY.md 不是 UTF-8 无 BOM 文本；为避免整文件重编码已拒绝改写，请先转码。");
    }
    const next = mutate(before);
    const confirm = existsSync(file) ? readUtf8Strict(file) : "";
    if (confirm !== before) continue; // 期间被外部改过：基于新内容重来
    atomicWrite(file, next);
    return;
  }
  // 3 次都冲突：宁可失败也不能无校验覆盖外部刚追加的行（旧版这里的兜底写会静默丢数据）。
  throw new Error("MEMORY.md 正被外部频繁改写，已放弃本次索引写入；请重试。");
}

// memory_save 的新条目是一条从未出现过的索引行：用 O_APPEND 追加，不整文件重写。
// 这样「确认与 rename 之间」的窗口对外部追加者（ZCode 直写 MEMORY.md）是安全的——
// 追加只会接在文件末尾，不会覆盖别人刚写的行。已存在同名条目时返回 false，
// 由调用方退回 writeIndexGuarded 做 upsert（替换/去重）。
export function appendIndexLineIfAbsent(mem, rel, line) {
  const before = existsSync(mem) ? readUtf8Strict(mem) : "";
  if (before == null) {
    throw new Error("MEMORY.md 不是 UTF-8 无 BOM 文本；为避免整文件重编码已拒绝改写，请先转码。");
  }
  const present = new RegExp(`^[ \\t]*[-*][ \\t]*\\[.*?\\]\\(${indexRelRe(rel)}\\)`, indexMatchFlags("m")).test(before);
  if (present) return false;
  // append 会跟随符号链接，拦在 atomicWrite 外面的同一条规矩这里也要守。
  try {
    if (lstatSync(mem).isSymbolicLink()) throw new Error(`拒绝写入 symlink：${mem}`);
  } catch (e) {
    if (e && e.code !== "ENOENT") throw e;
    if (e && !e.code) throw e;
  }
  const eol = detectEol(before);
  // 末尾没有换行时先补一个，否则追加行会并进最后一条。
  const prefix = before.length && !before.endsWith("\n") ? eol : "";
  const buf = Buffer.from(`${prefix}${line}${eol}`, "utf8");
  // 用 fd 而不是 appendFileSync：需要 fsync（崩溃后索引行别丢）和 O_NOFOLLOW
  // （lstat 与 open 之间被换成 symlink 的 TOCTOU 窗口，POSIX 上由内核拒绝）。
  // Windows 没有 O_NOFOLLOW（0），只能靠上面的 lstat；`a` 语义由 O_APPEND 提供。
  const noFollow = constants.O_NOFOLLOW || 0;
  const fd = openSync(
    mem,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | noFollow,
    0o666,
  );
  try {
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return true;
}

// 索引里的相对路径可能写成 a.md / .\a.md / sub\a.md / sub/a.md：匹配时统一容忍两种分隔符。
export function indexRelRe(rel) {
  const norm = String(rel).replace(/\\/g, "/").replace(/^\.\//, "");
  // 只容忍一个 ./ 或 .\ 前缀：不能宽到 ../ 或裸 /（那会把别的条目当同一条删掉）。
  return `(?:\\.{1}[\\\\/])?` + norm.split("/").map(escapeRe).join("[\\\\/]");
}

// Windows 是大小写不敏感 FS：Foo.md 与 foo.md 是同一个文件，索引匹配也要跟着忽略大小写，
// 否则会同时留下两条指向同一文件的索引行（dedupeIndexLines 用 pathKey 小写，口径不统一）。
export function indexMatchFlags(flags) {
  return WIN ? `${flags}i` : flags;
}

export function upsertIndexLine(md, rel, line) {
  const src = String(md || "");
  const eol = detectEol(src);
  const text = src;
  // 允许行首缩进；g + 只保留第一条：重复行收敛成一行（不是每行都替换成同一行）。
  // [^\r\n]* 与 \r?\n：CRLF 索引不能把上一行的 \r 留在文件里。
  const re = new RegExp(
    `^[ \\t]*[-*][ \\t]*\\[.*?\\]\\(${indexRelRe(rel)}\\)[^\\r\\n]*(?:\\r?\\n|$)`,
    indexMatchFlags("gm"),
  );
  let first = true;
  // 函数替换：line 里的 $& / $' 不能被当成替换模式。
  if (re.test(text)) {
    re.lastIndex = 0;
    return text.replace(re, () => {
      if (first) {
        first = false;
        return `${line}${eol}`;
      }
      return "";
    });
  }
  // 原生 MEMORY.md 是纯列表，没有 "# Memory Index" 标题（标题会被注入并占索引额度）。
  if (!text.trim()) return `${line}${eol}`;
  return text.replace(/\s*$/, "") + eol + line + eol;
}

export function removeIndexLine(md, rel) {
  // g：同一条记忆的重复索引行要全部删掉，否则自愈永远修不干净；缩进行同样要删。
  const re = new RegExp(
    `^[ \\t]*[-*][ \\t]*\\[.*?\\]\\(${indexRelRe(rel)}\\)[^\\r\\n]*\\r?\\n?`,
    indexMatchFlags("gm"),
  );
  return String(md || "").replace(re, "");
}

// 同一目标（a.md 与 ./a.md、重复追加的行）只保留第一条；非 md / 外链不动。
export function dedupeIndexLines(md, dir) {
  const src = String(md || "");
  const eol = detectEol(src);
  const seen = new Set();
  const kept = [];
  let removed = 0;
  for (const line of src.split(/\r?\n/)) {
    const m = /^\s*[-*]\s*\[[^\]]*\]\(([^)]+)\)/.exec(line);
    const rel = m ? m[1].trim() : "";
    if (rel && /\.md$/i.test(rel) && !/^https?:/i.test(rel) && !/^[a-zA-Z]:[\\/]|^[\\/]/.test(rel)) {
      const key = pathKey(resolve(join(dir, rel)));
      if (seen.has(key)) {
        removed++;
        continue;
      }
      seen.add(key);
    }
    kept.push(line);
  }
  return { text: kept.join(eol), removed };
}

export function atomicWrite(file, text) {
  // 目标被预置成 symlink 时拒绝：rename 会跟随链接把内容写到记忆根外（原生也拒绝 symlink）。
  try {
    if (lstatSync(file).isSymbolicLink()) {
      throw new Error(`拒绝写入 symlink：${file}`);
    }
  } catch (e) {
    if (e && e.code && e.code !== "ENOENT") throw e;
    if (e && !e.code) throw e;
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let fd = null;
  try {
    // wx：临时名被预置（或预置成链接）时直接失败，不跟随。
    fd = openSync(tmp, "wx");
    // 可能短写（ENOSPC/网络盘/信号）：循环直到写满，否则临时文件被截断后 rename 仍会成功。
    const buf = Buffer.from(String(text), "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, file);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* noop */
      }
    }
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* noop */
    }
  }
}

export async function withLock(dir, fn) {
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

export function assertInside(base, file) {
  const b = resolve(base);
  const f = resolve(file);
  if (!pathIsUnder(f, b)) throw new Error("path escapes memory root");
  // 已存在路径 / 父目录经 realpath 后仍必须在根内：防止根内 junction 把写入带出去。
  const realOf = (p) => {
    try {
      return realpathSync.native(p);
    } catch {
      return "";
    }
  };
  const realBase = realOf(b) || b;
  const realFile = realOf(f);
  if (realFile) {
    if (!pathIsUnder(realFile, realBase)) throw new Error("path escapes memory root (symlink)");
  } else {
    const realParent = realOf(dirname(f));
    if (realParent && !pathIsUnder(realParent, realBase)) throw new Error("path escapes memory root (symlink)");
  }
  return f;
}

// _archive 必须是真实目录：symlink / 普通文件都可能让归档写到记忆根外（或覆盖文件）。
// 返回可用目录；不安全或无法创建时返回 null，调用方必须放弃归档（而不是硬写）。
// 位置在 <project>/_archive（与 memory/ 平级）：ZCode 只递归扫描 memory/，
// 归档留在 memory/_archive 里会被它的抽取当成"Existing memory files"读回来。
export function safeArchiveDir(memoryDir) {
  const archiveDir = join(dirname(memoryDir), "_archive");
  const unsafe = (st) => !st || st.isSymbolicLink() || !st.isDirectory();
  let st = null;
  try {
    st = lstatSync(archiveDir);
  } catch {
    /* 不存在，下面创建 */
  }
  if (st) return unsafe(st) ? null : archiveDir;
  try {
    mkdirSync(archiveDir, { recursive: true });
  } catch {
    return null;
  }
  // mkdir 后复查：检查与创建之间可能被换成 symlink（外部写者不参与这把锁）。
  try {
    st = lstatSync(archiveDir);
  } catch {
    return null;
  }
  return unsafe(st) ? null : archiveDir;
}

// 归档文件用 wx 创建：目标已存在（或预置了 symlink）时失败，绝不跟随链接写到根外。
export function writeArchiveFile(archiveDir, name, buf) {
  const dest = join(archiveDir, name);
  const fd = openSync(dest, "wx");
  try {
    writeSync(fd, buf);
  } finally {
    closeSync(fd);
  }
  return dest;
}

// 复刻 ZCode 的目录 slug 规则：
// toLowerCase → 非 [a-z0-9._-] 变 '-' → 去首尾 '-' → 截 48。
// （中文会被丢弃；D:\zcode文件 → "zcode"，CJK 目录名 → 空 → 回落 "project"。）
export function fpcName(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

// 写路径（含将要创建的目录）的每一级已存在部分都必须是真实目录：
// 防止 projects/<name> 或 global 是 junction 时，mkdir/写入穿到记忆根外。
// 不存在的那一段交给 mkdir 创建成真实目录。
export function assertWritePathReal(base, dir) {
  const b = resolve(base);
  const d = resolve(dir);
  if (!pathIsUnder(d, b)) throw new Error("path escapes memory root");
  let cur = b;
  for (const seg of d.slice(b.length).split(sep).filter(Boolean)) {
    cur = join(cur, seg);
    if (!existsSync(cur)) break;
    if (!isPlainDir(cur)) throw new Error(`记忆目录链路含符号链接/junction，拒绝写入：${cur}`);
  }
}

export function resolveWriteDir(cfg, cwd, scope) {
  const base = expandHome(cfg.memoriesRoot);
  if (scope === "global") {
    // injectGlobal=false（默认）时读侧完全不含 global：再允许写入就是「写进去但永远读不到」的黑洞。
    if (!cfg.injectGlobal) {
      throw new Error("global scope 已关闭（injectGlobal=false）；请改用 project scope，或在配置里开启 injectGlobal。");
    }
    const dir = join(base, "global", "memory");
    assertWritePathReal(base, dir);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  const dir = projectWriteDirPath(cfg, cwd);
  assertWritePathReal(base, dir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// 只算路径、不建目录：systemPrompt 里不能用它（会提前给新工作区建空项目目录，
// 从而让 fallbackCwd 在下一轮失效），只给真正的写入路径用。
export function projectWriteDirPath(cfg, cwd) {
  const base = expandHome(cfg.memoriesRoot);
  // 写入只用当前 cwd：fallbackCwd 仅用于读取，不能把记忆写进别的项目。
  // G7：回溯默认关——子目录会话不该把事实写进祖先项目；开启 ancestorLookup 时才复用祖先目录。
  const hit = cwd ? findProjectDirInfo(base, cwd, cfg.workspaceIdentity, cfg.ancestorLookup === true)?.dir || null : null;
  if (hit) return hit;
  const anchor = cwd || process.cwd();
  const hash = projectHash(anchor, cfg.workspaceIdentity);
  // identity 存在时原生 slug 固定 "project"；否则用目录名（中文被丢弃后回落 project）。
  const slug = String(cfg.workspaceIdentity || "").trim() ? "project" : fpcName(basename(anchor)) || "project";
  return join(base, "projects", `${slug}-${hash}`, "memory");
}

export function isIndexPath(dir, file) {
  return pathKey(resolve(file)) === pathKey(resolve(join(dir, "MEMORY.md")));
}

export function findMemoryFile(dir, name) {
  const want = String(name || "").trim().toLowerCase().replace(/\.md$/, "");
  // 保留名：Windows 大小写不敏感，memory.md 就是 MEMORY.md，绝不能当记忆命中。
  if (want === "memory") return null;
  const direct = join(dir, `${slugify(name)}.md`);
  if (existsSync(direct) && !isIndexPath(dir, direct)) {
    try {
      if (!lstatSync(direct).isSymbolicLink()) return direct;
    } catch {
      /* 继续走 walk */
    }
  }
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

// 自动抽取专用：只接受精确命中（slug / frontmatter name / 索引标题），绝不做部分标题匹配。
// 无人值守时部分匹配会把新事实追加进一条不相干的旧记忆。
// 自动抽取专用：只接受精确命中（slug / frontmatter name / 索引标题），绝不做部分标题匹配。
// 无人值守时部分匹配会把新事实追加进一条不相干的旧记忆。
// 返回**全部**命中（标题不唯一），由调用方决定「唯一才动手」。slugOnly 只认文件名，
// 用于 replace 这种破坏性操作：标题相同不能证明是同一个事实。
export function findMemoryFilesExact(dir, name, opts = {}) {
  const want = String(name || "").trim().toLowerCase().replace(/\.md$/, "");
  if (!want || want === "memory") return [];
  // 按 pathKey 去重：大小写不敏感的文件系统上 direct(小写) 与 walk 到的大写是同一个文件，
  // 用字符串 Set 会把它算成两条，导致 update/delete 误报"匹配到 2 条"。
  const found = new Map();
  const add = (f) => {
    // 敏感段（.git/hooks/node_modules/.zcode/skills…）里的 .md 不是记忆：
    // 更新/删除/抽取绝不能把它当目标（原生同样不把这些路径算作记忆写）。
    if (sensitiveMemorySegment(relInDir(dir, f))) return;
    const k = pathKey(resolve(f));
    if (!found.has(k)) found.set(k, f);
  };
  const direct = join(dir, `${slugify(name)}.md`);
  if (existsSync(direct) && !isIndexPath(dir, direct)) {
    try {
      if (!lstatSync(direct).isSymbolicLink()) add(direct);
    } catch {
      /* 继续走 walk */
    }
  }
  const files = [];
  walkMd(dir, files);
  const titles = indexTitles(readText(join(dir, "MEMORY.md")));
  for (const f of files) {
    if (isIndexPath(dir, f)) continue;
    const slug = basename(f, ".md").toLowerCase();
    if (slug === want) {
      add(f);
      continue;
    }
    if (opts.slugOnly) continue;
    const rec = parseMemory(readText(f), f);
    if (rec.name.toLowerCase() === want) add(f);
    else if ((titles.get(slug) || "").toLowerCase() === want) add(f);
  }
  return [...found.values()];
}

// 写工具防误伤（审查 P1）：**只读来源**（外部根或 fallbackCwd）精确命中该名字时，
// 禁止 fallback 到主根的"标题部分匹配"——否则模型按只读索引的标题调用
// memory_update/delete，会静默改掉主根里名字恰好包含该字符串的另一条记忆。
// 只认精确命中（slug / frontmatter name / 索引标题），不做部分匹配。
export function readOnlyExactMemory(cfg, cwd, name) {
  for (const entry of readScopes(cfg, cwd)) {
    if (entry.external !== true && entry.fallback !== true) continue;
    const hits = findMemoryFilesExact(entry.dir, name);
    if (hits.length) {
      return { dir: entry.dir, file: hits[0], root: entry.root || "", external: entry.external === true, fallback: entry.fallback === true };
    }
  }
  return null;
}

// 唯一命中才返回（Set 去重后 slug 与 name 指向同一文件只算一条）。
export function findMemoryFileExact(dir, name, opts = {}) {
  const hits = findMemoryFilesExact(dir, name, opts);
  return hits.length === 1 ? hits[0] : null;
}

// 找不到时给模型/用户报几个接近的标题，避免只能看到一句"找不到"。
export function titleCandidates(dir, name) {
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

// 生成静态 HTML 查看器所需的数据：所有工作区 + 全局，只读。
// 外部根短标识：两个外部库或主根/外部同名工作区时，客户端 key 需要能区分来源。
export function rootTag(p) {
  const s = String(p || "");
  try {
    return createHash("sha256").update(pathKey(resolve(s)), "utf8").digest("hex").slice(0, 8);
  } catch {
    return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 8);
  }
}

export const MEMORY_TOOL_WRITE = new Set(["memory_save", "memory_update", "memory_delete"]);

export function isMemoryWriteCall(name, args, root, cwd) {
  const n = String(name || "").toLowerCase();
  if (MEMORY_TOOL_WRITE.has(n)) return true;
  // 只认会落盘的写工具。bash/pwsh 里 `grep MEMORY.md`、`cat` 这类只读命令很常见，
  // 按文本兜底会把它们当成本轮写过记忆，导致整轮静默跳过抽取。
  if (!["write", "edit", "apply_patch"].includes(n)) return false;
  const text = String(args || "");
  const rootAbs = pathKey(canonicalPath(root));
  const inside = (p) => {
    if (!p) return false;
    const full = pathKey(canonicalWritePath(p, cwd));
    return pathIsUnder(full, rootAbs);
  };
  try {
    const a = JSON.parse(text);
    if (inside(a.file_path || a.path || a.filePath || a.target_file || a.filename)) return true;
  } catch {
    /* 不是 JSON：按文本兜底 */
  }
  // apply_patch 的路径在 patch 正文里。
  for (const line of text.split(/\r?\n/)) {
    const m = /^\*\*\* (?:Add|Update|Move|Delete) (?:File|to):\s*(.+)$/.exec(line.trim());
    if (m && inside(m[1].trim())) return true;
  }
  return false;
}

// ===================== 外部写入补戳（对齐 ZCode 的 Write/Edit 自动标注） =====================
// ZCode 在 Write/Edit 落到 memoryRoot 下的 .md 时自动补 metadata.node_type 与 originSessionId。
// 模型绕开 memory_save 直接写文件时，插件在 tools/post-execute 里补这两项：
// 只做最小改动（缺什么补什么），正文与其它 frontmatter 字段原样保留；没有 frontmatter 的文件不猜字段。
export const STAMP_TOOLS = new Set(["write", "edit", "apply_patch"]);
// 控制面文件（_settings.json / _extract-state.json）的 shell 直写是 best-effort 拦截：
// 解析不了完整 shell 语义，但至少不让命令文本里出现这两个文件名。
export const SHELL_TOOLS = new Set(["bash", "shell", "exec", "pwsh", "powershell", "terminal", "run_command"]);

// 从工具参数里收集候选路径：常见字段名 + apply_patch 的 `*** Add/Update File:` 行。
export function collectCandidatePaths(value, out, depth = 0, allowPatch = true) {
  if (value == null || depth > 3) return out;
  if (typeof value === "string") {
    // patch 行只对 apply_patch 解析：write 的正文里提到 `*** Add File: ...` 不是落点。
    if (!allowPatch) return out;
    // Move to 也是落点：apply_patch 把新文件移到记忆目录时同样要补戳/拦截。
    const re = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to):\s*(.+)$/gm;
    let m;
    while ((m = re.exec(value))) out.add(m[1].trim());
    return out;
  }
  if (typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const v of value) {
      if (typeof v === "string") out.add(v);
      else collectCandidatePaths(v, out, depth + 1, allowPatch);
    }
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string" && /^(file_?path|filepath|path|target_file|filename|file)$/i.test(k)) out.add(v);
    else collectCandidatePaths(v, out, depth + 1, allowPatch);
  }
  return out;
}

// opts.includeIndex=true 时把 MEMORY.md 也算进来（子代理守卫用；补戳不能改索引，默认排除）。
export function memoryWritePaths(exec, root, cwd, opts = {}) {
  const rootAbs = pathKey(canonicalPath(root));
  const inside = (p) => {
    if (!p || !/\.md$/i.test(p)) return null;
    // 工具会展开 ~，插件也要展开，否则 ~/.zcode/... 会被解析到进程 cwd 下而漏判。
    // canonicalWritePath：别名路径与真实落点两边归一后再做包含判断。
    const full = canonicalWritePath(p, cwd);
    const key = pathKey(full);
    if (!pathIsUnder(key, rootAbs)) return null;
    // MEMORY.md 是索引，补戳会把索引行当正文改坏（守卫模式例外）。
    if (!opts.includeIndex && basename(full).toLowerCase() === "memory.md") return null;
    return full;
  };
  let args = exec?.arguments;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      /* 保留原字符串，交给 patch 行扫描 */
    }
  }
  // 只有 apply_patch 的正文里才有 `*** ... File:` 行；write/edit 的内容提到它不算落点。
  const allowPatch = opts.patchLines ?? String(exec?.name || "").toLowerCase() === "apply_patch";
  const out = new Set();
  for (const p of collectCandidatePaths(args, new Set(), 0, allowPatch)) {
    const full = inside(p);
    if (full) out.add(full);
  }
  return [...out];
}
