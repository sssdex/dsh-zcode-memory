// guards.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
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
import { canonicalPath, canonicalWritePath, debugLog, expandHome, isSubagentSession, isUncAdminSharePath, pathIsUnder, pathKey, readUtf8Strict, relInDir, sensitiveMemorySegment } from "./base.mjs";
import { SHELL_TOOLS, STAMP_TOOLS, atomicWrite, collectCandidatePaths, memoryWritePaths, splitFlowPairs, withLock, yamlScalar } from "./write.mjs";
import { settingsStatePath } from "./settings-state.mjs";
import { agentMemoryRoot } from "./sections.mjs";
import { memoryAccessDenied, presetOfSession } from "./preset-gate.mjs";

// 模型侧原生文件读取工具（DSH 工具名小写）：被排除的预设不能借它们读记忆目录。
const MEMORY_READ_TOOLS = new Set(["read", "grep", "glob", "file_read", "search_files"]);
const RECURSIVE_READ_TOOLS = new Set(["grep", "glob", "search_files"]);

// 只补缺失字段。返回新文本；无需改动、或 frontmatter 不是「顶层 key + 裸 metadata: +
// 同一缩进的 key: 子项」这种我们敢动的形状时返回 null——写坏合法 YAML 的代价远大于少补一个戳。
export function stampFrontmatter(text, sessionId) {
  const src = String(text || "");
  const fm = /^---[ \t]*(\r?\n)([\s\S]*?)(\r?\n)---[ \t]*(\r?\n|$)/.exec(src);
  if (!fm) return null;
  const eol = fm[1] === "\r\n" ? "\r\n" : "\n";
  const head = fm[2].split(/\r?\n/);
  // 顶层必须是映射：首个非空非注释行必须是 `key:`；其后的缩进行只能算续行。
  // 这样「正文以 --- 开头 + 首行缩进代码」不会被误判成 frontmatter。
  let sawKey = false;
  for (const line of head) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    if (/^[A-Za-z_][\w.-]*[ \t]*:/.test(line)) {
      sawKey = true;
      continue;
    }
    if (/^[ \t]+\S/.test(line) && sawKey) continue;
    return null;
  }
  if (!sawKey) return null;
  // 带引号的 key 不编辑：无法安全判断是否已有同义 key。
  if (head.some((l) => /^["'][^"']+["'][ \t]*:/.test(l))) return null;

  const out = src.slice(fm[0].length);
  const inserted = [];
  let changed = false;
  const metaIdx = head.findIndex((l) => /^metadata[ \t]*:/.test(l));
  // `metadata:#x`：冒号后没有空白就不算 YAML 映射（整行是标量）。若仍当 metadata 处理，
  // "#x" 会被当成注释、子项被插进去，输出非法/语义漂移 → 整文件跳过（返回原文本）。
  if (metaIdx >= 0 && !/^metadata[ \t]*:(?=[ \t]|$)/.test(head[metaIdx])) return null;
  if (metaIdx < 0) {
    head.push("metadata:", "  node_type: memory");
    if (sessionId) head.push(`  originSessionId: ${yamlScalar(sessionId)}`);
    changed = true;
  } else {
    let rest = head[metaIdx].replace(/^metadata[ \t]*:/, "").trim();
    // flow 映射 / 行内标量 / block scalar 指示符：不猜结构。
    if (rest && !rest.startsWith("#")) {
      // G5：窄支持「单行 flow map + 值全是标量」——展开成块式后继续补戳。
      // 嵌套（[]/{}）、空值、YAML 指示符（| > & * !）、注释、多行 flow、重复键仍整文件跳过。
      // 行尾注释（`{a: b} # note`）允许：注释不进入展开结果。
      const flow = /^\{([\s\S]*)\}(?:[ \t]+#.*)?$/.exec(rest);
      if (!flow) return null;
      const pairs = splitFlowPairs(flow[1])
        .map((p) => p.trim())
        .filter(Boolean);
      if (!pairs.length) return null;
      const rePair = /^([A-Za-z_][\w.-]*)[ \t]*:(?=[ \t]|$)/;
      const seenKeys = new Set();
      for (const p of pairs) {
        const m = rePair.exec(p);
        if (!m) return null;
        // 重复键本来就是非法 YAML：不猜“保留哪一个”，整文件跳过。
        if (seenKeys.has(m[1])) return null;
        seenKeys.add(m[1]);
        const v = p.slice(m[0].length).trim();
        if (!v || /^[[{|>&*!]/.test(v)) return null;
      }
      head.splice(metaIdx, 1, "metadata:", ...pairs.map((p) => `  ${p}`));
      rest = "";
    }
    // metadata 块的范围：直到下一个非空、非注释、非缩进行（列 0 注释算块内，不结束块）。
    let end = head.length;
    for (let i = metaIdx + 1; i < head.length; i++) {
      const l = head[i];
      if (!l.trim() || l.trim().startsWith("#")) continue;
      if (!/^[ \t]+\S/.test(l)) {
        end = i;
        break;
      }
    }
    // 子项必须全是「同一缩进的 key:」（注释/空行允许）；序列、block scalar、非 key 行一律放弃。
    let indent = null;
    for (let i = metaIdx + 1; i < end; i++) {
      const l = head[i];
      if (!l.trim() || l.trim().startsWith("#")) continue;
      const m = /^([ \t]+)([A-Za-z_][\w.-]*)[ \t]*:(?=[ \t]|$)/.exec(l);
      if (!m) return null;
      if (indent == null) indent = m[1];
      else if (m[1] !== indent) return null;
    }
    indent ??= "  ";
    const valueMissing = (line) => {
      const v = String(line).replace(/^[ \t]+[A-Za-z_][\w.-]*[ \t]*:(?=[ \t]|$)/, "").trim();
      return v === "" || v === "null" || v === "~" || v === '""' || v === "''";
    };
    // 只在 metadata 块内找；其它嵌套段的同名 key 不能改写。
    const applyKey = (key, value) => {
      const re = new RegExp(`^[ \\t]+${key}[ \\t]*:(?=[ \\t]|$)`);
      let hit = -1;
      for (let i = metaIdx + 1; i < end; i++) {
        if (re.test(head[i])) {
          hit = i;
          break;
        }
      }
      if (hit >= 0) {
        if (!valueMissing(head[hit])) return;
        const ind = (head[hit].match(/^[ \t]+/) || [indent])[0];
        head[hit] = `${ind}${key}: ${value}`;
        changed = true;
        return;
      }
      inserted.push(`${indent}${key}: ${value}`);
    };
    applyKey("node_type", "memory");
    if (sessionId) applyKey("originSessionId", yamlScalar(sessionId));
    if (inserted.length) {
      head.splice(metaIdx + 1, 0, ...inserted);
      changed = true;
    }
  }
  if (!changed) return null;
  return `---${eol}${head.join(eol)}${eol}---${fm[4]}${out}`;
}

// 锁域与 memory_update/抽取一致：用含 MEMORY.md 的那层 memory 目录，而不是文件所在子目录，
// 否则子目录里的记忆会和 scope 级写入互相覆盖。
export function memoryScopeDir(file) {
  let dir = dirname(file);
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "MEMORY.md"))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return dirname(file);
}

// apply_patch 部分失败时 isError 仍是 false；只收 status 明确的 completed 路径。
export function resultMemoryPaths(result) {
  const out = new Set();
  const visit = (v, depth) => {
    if (!v || depth > 4) return;
    if (Array.isArray(v)) {
      for (const x of v) visit(x, depth + 1);
      return;
    }
    if (typeof v !== "object") return;
    if (typeof v.status === "string" && v.status !== "completed") return;
    for (const k of ["path", "destination", "file_path", "filePath"]) {
      if (typeof v[k] === "string") out.add(v[k]);
    }
    for (const x of Object.values(v)) if (x && typeof x === "object") visit(x, depth + 1);
  };
  visit(result?.value, 0);
  return { arguments: [...out] };
}

export async function stampExternalWrites(exec, result, cfg) {
  if (result?.isError) return [];
  if (!STAMP_TOOLS.has(String(exec?.name || "").toLowerCase())) return [];
  const session = exec?.agent?.session;
  // 子代理本来就不该写项目记忆；给它补戳等于给绕过路径盖上「合法记忆」的章。
  if (isSubagentSession(session)) return [];
  const root = expandHome(cfg.memoriesRoot);
  const cwd = session?.header?.cwd;
  const sessionId = session?.header?.id ?? session?.header?.sessionId;
  const signal = exec?.signal;
  const candidates = new Set([
    ...memoryWritePaths(exec, root, cwd),
    // 工具返回的规范路径优先：参数里的相对路径/链接可能与实际落点不同。
    ...memoryWritePaths(resultMemoryPaths(result), root, cwd),
  ]);
  const stamped = [];
  for (const file of candidates) {
    if (signal?.aborted) break;
    // 敏感段里的写不是「记忆写」：不补戳（否则等于给它盖合法记忆的章）。
    const stampSeg = sensitiveMemorySegment(relInDir(root, file));
    if (stampSeg) {
      debugLog("stamp skip sensitive", relInDir(root, file));
      continue;
    }
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const text = readUtf8Strict(file);
    if (text == null) continue;
    if (!stampFrontmatter(text, sessionId)) continue;
    const lockDir = memoryScopeDir(file);
    try {
      // 锁内重读：模型可能刚写完又被别的写者改过，不能拿旧快照覆盖。
      await withLock(lockDir, async () => {
        if (signal?.aborted) return;
        const fresh = readUtf8Strict(file);
        if (fresh == null) return;
        const patch = stampFrontmatter(fresh, sessionId);
        if (patch) atomicWrite(file, patch);
      });
      stamped.push(file);
    } catch (e) {
      debugLog("stamp failed", file, String(e?.message || e));
    }
  }
  if (stamped.length) debugLog("stamped external memory writes", stamped);
  return stamped;
}

// 与 autoRemember 解耦：即使 autoRemember 关着也要补戳，所以单独注册一条 post-execute。
// hooks.bumpIndexEpoch：模型绕过 memory_save 直写记忆文件时，冻结的索引必须重读（见 apply
// 里的「索引快照冻结」）。与 stampExternalWrites 开关无关——那是补戳，这是可见性。
export function registerExternalStamping(ctx, readCfg, hooks = {}) {
  const bumpIndexEpoch = typeof hooks.bumpIndexEpoch === "function" ? hooks.bumpIndexEpoch : () => {};
  if (typeof ctx.on !== "function") return;
  ctx.on("tools/post-execute", async (exec, result, next) => {
    const decision = await next();
    try {
      const c = readCfg();
      if (!c.enabled || !c.writeEnabled) return decision;
      // 被排除的 Agent 预设不补戳、不刷新索引：它对该库的读写都已被隔离。
      if (memoryAccessDenied(c, ctx, exec?.agent)) return decision;
      if (decision?.kind !== "accept") return decision;
      const root = expandHome(c.memoriesRoot);
      const session = exec?.agent?.session;
      // 直写检测只认「落点确实在记忆根内的 .md」，按参数与工具返回的规范路径两边取并集；
      // includeIndex 才算 MEMORY.md（补戳要跳过索引，可见性不能跳）。
      // 只对文件写工具做这层解析：bash/检索类工具的参数可能很大，没必要走 collectCandidatePaths。
      if (STAMP_TOOLS.has(String(exec?.name || "").toLowerCase()) && !isSubagentSession(session)) {
        // agent memory 的唯一正规写入方式就是 Write/Edit 直写，但它不在主 memoriesRoot 下：
        // 不把它的根一并检查，会话内冻结的 `## MEMORY.md` 写完也不会刷新。
        const bumpRoots = [root];
        if (c.agentMemoryEnabled && c.agentMemoryScope) {
          const preset = presetOfSession(ctx, session);
          bumpRoots.push(agentMemoryRoot(c, session?.header?.cwd, c.agentMemoryName || preset || "unknown"));
        }
        const touched = new Set(
          bumpRoots.flatMap((r) => [
            ...memoryWritePaths(exec, r, session?.header?.cwd, { includeIndex: true }),
            ...memoryWritePaths(resultMemoryPaths(result), r, session?.header?.cwd, { includeIndex: true }),
          ]),
        );
        if (touched.size) bumpIndexEpoch(session);
      }
      if (!c.stampExternalWrites) return decision;
      await stampExternalWrites(exec, result, c);
    } catch (e) {
      // 补戳/重读标记失败绝不能改变工具结果。
      debugLog("stamp hook failed", String(e?.message || e));
    }
    return decision;
  });
}

// 子代理直写记忆文件的兜底拦截：memory_* 在自己的 execute 里拒绝，
// write/edit/apply_patch 没有插件层入口，只能在 pre-execute 直接 deny。
// 只拦「落到 memoriesRoot 内的 .md」；子代理写别的文件不受影响。
export function registerSubagentGuard(ctx, readCfg) {
  if (typeof ctx.on !== "function") return;
  ctx.on("tools/pre-execute", async (exec, next) => {
    const decision = await next();
    const c = readCfg();
    const name = String(exec?.name || "").toLowerCase();
    if (!STAMP_TOOLS.has(name)) {
      // shell 工具不能改控制面文件（best-effort：只看命令/参数文本）。
      if (SHELL_TOOLS.has(name)) {
        let raw = "";
        try {
          raw = typeof exec?.arguments === "string" ? exec.arguments : JSON.stringify(exec?.arguments || {});
        } catch {
          raw = String(exec?.arguments || "");
        }
        if (/_settings\.json|_extract-state\.json/.test(raw)) {
          debugLog("deny shell write to control file", raw.slice(0, 300));
          return { kind: "deny", reason: "开关/抽取状态文件由插件管理，拒绝通过 shell 改写。" };
        }
      }
      // 原生 read/grep/glob 落到记忆根/只读根/agent-memory 目录时，被排除的预设同样拒绝。
      // 只按显式路径参数判定；不带路径的普通 grep/glob（搜索当前工作区）不受影响。
      if (MEMORY_READ_TOOLS.has(name)) {
        const denied = memoryAccessDenied(c, ctx, exec?.agent);
        if (denied) {
          const cwd = exec?.agent?.session?.header?.cwd;
          const readRoots = [canonicalPath(expandHome(c.memoriesRoot))];
          for (const ex of c.extraReadRoots || []) readRoots.push(canonicalPath(expandHome(ex.root)));
          if (c.agentMemoryEnabled && c.agentMemoryScope) {
            const preset = presetOfSession(ctx, exec?.agent?.session);
            if (c.agentMemoryScope === "user" || cwd) {
              const name = c.agentMemoryName || preset || "unknown";
              readRoots.push(canonicalPath(agentMemoryRoot(c, cwd, name)));
            }
          }
          let rawArgs = exec?.arguments;
          if (typeof rawArgs === "string") {
            try {
              rawArgs = JSON.parse(rawArgs);
            } catch {
              /* 交回空候选集 */
            }
          }
          for (const p of collectCandidatePaths(rawArgs, new Set(), 0, false)) {
            const fullK = pathKey(canonicalWritePath(p, cwd));
            if (readRoots.some((root) => {
              const rootK = pathKey(root);
              // 递归检索指向记忆根的父目录也会扫到记忆，按「任一方包含另一方」拒绝；
              // 单文件 read 只拒绝落在记忆根/其子目录里的目标。
              return pathIsUnder(fullK, rootK) || (RECURSIVE_READ_TOOLS.has(name) && pathIsUnder(rootK, fullK));
            })) {
              debugLog("deny native read of memory directory for excluded preset", denied, p);
              return { kind: "deny", reason: denied + "原生文件工具不能读取记忆目录。" };
            }
          }
        }
      }
      return decision;
    }
    const presetDenied = memoryAccessDenied(c, ctx, exec?.agent);
    const cwd = exec?.agent?.session?.header?.cwd;
    try {
      const roots = [canonicalPath(expandHome(c.memoriesRoot))];
      // 外部只读根也进 roots：memoryWritePaths 只按 roots 过滤，不进就完全看不到直写目标。
      for (const ex of c.extraReadRoots || []) roots.push(canonicalPath(expandHome(ex.root)));
      // 开关状态文件不是记忆，但它在（grantScope=root 时的）可写根里；模型不能改它。
      // memoryWritePaths 只看 .md，这里单独按落点路径检查。
      try {
        // 必须 resolve：memoriesRoot 可以是相对路径/含 ..，不解析会与候选绝对路径判不中。
        const settingsFile = pathKey(canonicalPath(settingsStatePath(c)));
        // _extract-state.json 也是控制面：前推/重置抽取游标会造成漏抽/重复抽。
        const extractFile = pathKey(canonicalPath(join(expandHome(c.memoriesRoot), "_extract-state.json")));
        let rawArgs = exec?.arguments;
        if (typeof rawArgs === "string") rawArgs = JSON.parse(rawArgs);
        for (const p of collectCandidatePaths(rawArgs, new Set(), 0, name === "apply_patch")) {
          const full = canonicalWritePath(p, cwd);
          const rawPath = String(p || "");
          // UNC 管理共享：host 可能是未被 localHost 识别的别名（LAN IP/NetBIOS）。
          // 关闭/只读/子代理一律 fail-closed；控制面文件任何状态都拒绝。
          if (isUncAdminSharePath(rawPath)) {
            const control = /(^|[\\/])(?:_settings|_extract-state)\.json$/i.test(rawPath);
            const blocked = control || !c.enabled || !c.writeEnabled || Boolean(presetDenied) || isSubagentSession(exec?.agent?.session);
            if (blocked) {
              debugLog("deny UNC admin-share write", rawPath.slice(0, 200));
              return { kind: "deny", reason: "不允许通过 UNC 管理共享写入记忆/控制面文件（请用本机盘符路径）。" };
            }
          }
          const fk = pathKey(full);
          if (fk === settingsFile || fk === extractFile) {
            debugLog("deny write to control file", full);
            return { kind: "deny", reason: "开关/抽取状态文件由插件管理，拒绝直接写入。" };
          }
        }
      } catch {
        /* 解析失败交给下面的路径守卫 */
      }
      // agent memory 可能落在仓库 .zcode 或 storageRoot：writeEnabled=false 同样要拦。
      if (c.agentMemoryEnabled && c.agentMemoryScope) {
        const preset = presetOfSession(ctx, exec?.agent?.session);
        roots.push(canonicalPath(agentMemoryRoot(c, cwd, c.agentMemoryName || preset || "unknown")));
      }
      const paths = roots.flatMap((root) =>
        memoryWritePaths(exec, root, cwd, { includeIndex: true, patchLines: name === "apply_patch" }),
      );
      if (!paths.length) return decision;
      // 被排除的 Agent 预设：拒绝 Write/Edit/apply_patch 直写任何记忆根（主根、只读根、
      // agent memory）。无关路径不在 paths 里，仍正常放行。
      if (presetDenied) {
        debugLog("deny write because agent preset is excluded", presetDenied, paths);
        return { kind: "deny", reason: presetDenied };
      }
      // 额外只读根（ZCode 记忆）：memory_* 工具不会写，但 Write/Edit/apply_patch 可以绕过——
      // 即使 writeEnabled 正常、即使是主代理，也一律拒绝直写外部根。
      // 主根优先：归一化已剔除与主根重叠的外部根，这里再兜一层，避免残余配置误伤主根写入。
      const mainK = pathKey(canonicalPath(expandHome(c.memoriesRoot)));
      const externalRoots = (c.extraReadRoots || []).map((x) => pathKey(canonicalPath(expandHome(x.root))));
      for (const p of paths) {
        const pk = pathKey(canonicalWritePath(p, cwd));
        if (pathIsUnder(pk, mainK)) continue;
        if (externalRoots.some((r) => pathIsUnder(pk, r))) {
          debugLog("deny write to external read-only root", p);
          return { kind: "deny", reason: "该记忆位于外部只读库（extraReadRoots），不能直接写入。" };
        }
      }
      // 总开关关闭：即使仍有残留授权，也不允许主代理/子代理用 Write/Edit 绕过工具写记忆。
      if (!c.enabled) {
        debugLog("deny write because zcode-memory disabled", paths);
        return { kind: "deny", reason: "zcode-memory 已禁用：记忆写入已关闭。" };
      }
      // 敏感段（.git/hooks/node_modules/.zcode/skills 等）里的 .md 不是记忆：
      // 主代理/子代理、只读/可写一律拒绝直写（原生对这些路径同样不走记忆放行规则）。
      for (const p of paths) {
        for (const root of roots) {
          const rel = relInDir(root, p);
          if (rel.startsWith("..") || isAbsolute(rel)) continue;
          const seg = sensitiveMemorySegment(rel);
          if (seg) {
            debugLog("deny sensitive memory path", rel);
            return { kind: "deny", reason: `记忆写入命中敏感段 "${seg}"（${rel}），已拒绝。` };
          }
        }
      }
      // writeEnabled=false 是只读承诺：主代理/子代理直写记忆文件一律拒绝
      // （memory_* 工具内部已自行拒绝，这里补的是 Write/Edit/apply_patch 绕过路径）。
      if (!c.writeEnabled) {
        debugLog("deny write because writeEnabled=false", paths);
        return { kind: "deny", reason: "writeEnabled=false：记忆写入已关闭（只读模式）。" };
      }
      if (!isSubagentSession(exec?.agent?.session)) return decision;
      debugLog("deny subagent memory write", paths);
      // allow 与 ask 都拒绝：ask 只是走一次审批，批准后照样写进记忆。
      return { kind: "deny", reason: "子代理不能写项目记忆（origin=subagent）；把事实交回主代理保存。" };
    } catch (e) {
      debugLog("memory write guard failed", String(e?.message || e));
      // 隔离是安全边界：解析失败时宁可拒绝（只影响子代理/只读模式的写工具）。
      if (!c.writeEnabled || isSubagentSession(exec?.agent?.session) || presetDenied) {
        return { kind: "deny", reason: "记忆守卫无法校验目标路径，已拒绝写入。" };
      }
      return decision;
    }
  });
}
