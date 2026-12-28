// tools.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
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
import { DEFAULTS, capDescription, debugLog, detectEol, expandHome, findProjectDirInfo, isSafeMemoryPath, isSubagentSession, pathKey, readText, readUtf8Strict, relInDir, scopes, scopesStrict, sensitiveMemorySegment, toEol } from "./base.mjs";
import { autoRecallStats, notifySandboxGrant, sandboxHooks } from "./state.mjs";
import { indexLine } from "./index-render.mjs";
import { clipBody, collect, indexTitles, listWorkspaces, localStamp, parseMemory, pick, tokenize, walkMd } from "./memory.mjs";
import { appendIndexLineIfAbsent, assertInside, atomicWrite, bodyCapNote, capMemoryBody, dedupeIndexLines, findMemoryFile, findMemoryFilesExact, isIndexPath, readOnlyExactMemory, removeIndexLine, renderMemory, resolveWriteDir, safeArchiveDir, slugify, titleCandidates, updateMemoryText, upsertIndexLine, withLock, writeArchiveFile, writeIndexGuarded } from "./write.mjs";
import { collectForViewer, memoryViewerHtml } from "./viewer.mjs";
import { readExtractState } from "./extract.mjs";
import { agentMemoryRoot } from "./sections.mjs";
import { isPresetExcluded, memoryAccessDenied, presetOfSession } from "./preset-gate.mjs";

// 按名字/标题解析记忆：精确 > 包含。ZCode 的用法是「看索引 → 打开那条」，
// 名字匹配比关键词打分更贴近这种用法，避免口语查询把对的那条排掉。
// 返回 [{ it, tier }]，tier 4=精确 3=名字包含 2=标题包含 1=描述包含。
export function resolveByName(items, want) {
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

export function registerSandboxGrants(ctx, readCfg) {
  if (typeof ctx.on !== "function") return;
  // 不能在这里判空：插件 apply 时 sandbox-policy 可能还没挂载（实测 headless 启动顺序）。
  // 服务只在真正授予时按需取，取不到就等下一个 agent 事件再试。
  const policyOf = () => {
    try {
      return typeof ctx.get === "function" ? ctx.get("sandboxPolicy") : ctx.sandboxPolicy;
    } catch {
      return undefined;
    }
  };
  const grants = new Map(); // session -> { key, dirs, dispose: [fn...] }
  const disposeGrant = (session) => {
    const g = grants.get(session);
    if (!g) return;
    grants.delete(session);
    for (const fn of g.dispose || []) {
      try {
        fn();
      } catch {
        /* noop */
      }
    }
  };
  // 需要授权的目录：Memories 根（MEMORY.md 子系统）+ persistent agent memory 的 scope 根。
  // 原生 jgc 用 workspaceRoot；DSH 的 workspaceRoot 就是 calling session 的 immutable cwd
  // （app.asar 原文：derive workspaceRoot from the calling session's immutable cwd），
  // 所以这里与 agentMemoryRoot 一样用 session.header.cwd。
  const grantDirs = (c, session) => {
    const dirs = [];
    const preset = presetOfSession(ctx, session);
    if (c.grantScope === "dirs") {
      // G7/收窄：只授本会话真正会用到的 memory 目录（对齐原生 cCt 只放行当前 memoryRoot）。
      // 用 scopesStrict：项目只认当前 cwd，绝不把 fallback/祖先目录当写目标；不建空目录
      // （先建目录会让 fallbackCwd 在下一轮失效）。目录还不存在时先不授，memory_save
      // 建好后下一个 agent 事件按新 key 补授。
      for (const { dir } of scopesStrict(c.memoriesRoot, session?.header?.cwd, c)) dirs.push(resolve(dir));
    } else {
      dirs.push(resolve(expandHome(c.memoriesRoot)));
    }
    if (c.agentMemoryEnabled && c.agentMemoryScope) {
      const cwd = session?.header?.cwd;
      // 与 buildAgentMemoryRules/Index 的注入条件保持一致：standard preset（或未配置 name 的
      // 普通会话）永远不会注入 persistent memory，也不该给它建目录/扩权。
      const mismatch = c.agentMemoryName && preset && preset !== c.agentMemoryName;
      const presetName = preset && preset !== "standard" ? preset : "";
      const name = c.agentMemoryName || presetName;
      // user scope 不依赖 cwd；project/local 没有 cwd 就不授（agentMemoryRoot 会回落到
      // process.cwd()，那会把进程目录误授权）。
      if (!mismatch && name && (c.agentMemoryScope === "user" || cwd)) {
        dirs.push(resolve(agentMemoryRoot(c, cwd, name)));
      }
    }
    // Windows 大小写不敏感：按 pathKey 去重，避免同一目录被注册两次。
    const seen = new Set();
    return dirs.filter((d) => {
      const k = pathKey(d);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  const grant = (session) => {
    if (!session) return;
    const c = readCfg();
    // 关掉插件或 writeEnabled 时不该扩大沙箱边界：守卫此时不拦直写，grant 却仍然有效，
    // 等于「纯只读」配置下模型可以 Write 记忆根。
    // 被排除的 Agent 预设同样不授予记忆目录写权限；已有授权立即撤销。
    if (!c.enabled || !c.writeEnabled || isPresetExcluded(c, presetOfSession(ctx, session))) {
      disposeGrant(session);
      return;
    }
    const dirs = grantDirs(c, session);
    // key 含根/scope/name：运行时改 memoriesRoot 或开关 agent memory / 换 scope 都会重授。
    const key = dirs.join("\n");
    const policy = policyOf();
    if (!policy || typeof policy.registerWritableRoot !== "function") return;
    const missingOf = (entry) =>
      dirs.filter((d) => !entry.dirs.some((g) => pathKey(g) === pathKey(d)));
    const tryGrant = (entry, dir) => {
      try {
        // registerWritableRoot 拒绝不存在的目录/符号链接；这些是我们自己的目录，建出来。
        mkdirSync(dir, { recursive: true });
        entry.dispose.push(policy.registerWritableRoot(session, dir));
        entry.dirs.push(dir);
        debugLog("sandbox grant", session?.header?.id || session?.id || "?", dir);
        return true;
      } catch (e) {
        // 一个目录失败不影响其它目录：agent memory 目录被 ACL 拒绝时，Memories 根仍要可用。
        debugLog("sandbox grant skipped", dir, String(e?.message || e));
        return false;
      }
    };
    const existing = grants.get(session);
    if (existing && existing.key === key) {
      // 同配置下重试上次失败的目录（ACL/瞬时错误恢复后下次 agent 事件补授）。
      const missing = missingOf(existing);
      if (!missing.length) return;
      for (const dir of missing) tryGrant(existing, dir);
      return;
    }
    disposeGrant(session);
    const entry = { key, dirs: [], dispose: [] };
    for (const dir of dirs) tryGrant(entry, dir);
    // 一个都没授成功就不记状态：下次 agent 事件整体重试（sandboxPolicy 可能晚挂载）。
    if (entry.dispose.length) grants.set(session, entry);
  };
  // 写工具成功后的即时补授入口（P2-3）。模块级变量：插件单实例，重载时覆盖。
  sandboxHooks.grant = grant;
  // 设置页开关变化后的即时撤/补授：不等下一个 agent 事件，否则「关闭即撤权」不成立。
  sandboxHooks.refresh = (enabled) => {
    try {
      const agents = typeof ctx.get === "function" ? ctx.get("agents") : ctx.agents;
      for (const agent of agents?.list?.() || []) {
        if (!agent?.session || isSubagentSession(agent.session)) continue;
        if (enabled) grant(agent.session);
        else disposeGrant(agent.session);
      }
    } catch {
      /* noop */
    }
  };
  // 子代理不写记忆，不给它们扩写权限。
  ctx.on("agent/created", ({ agent }) => {
    if (!isSubagentSession(agent?.session)) grant(agent?.session);
  });
  // 服务晚于 agent/created 挂载时，状态切换会补上（grant 已存在且配置未变时是空操作）；
  // 也用来在 enabled/writeEnabled 被热更关掉时撤权。
  ctx.on("agent/status", ({ agent }) => {
    if (!isSubagentSession(agent?.session)) grant(agent?.session);
  });
  ctx.on("agent/disposed", ({ agent }) => {
    disposeGrant(agent?.session);
  });
  // 插件重载/配置热更前已存在的会话：补一次。
  try {
    const agents = typeof ctx.get === "function" ? ctx.get("agents") : ctx.agents;
    for (const agent of agents?.list?.() || []) if (!isSubagentSession(agent?.session)) grant(agent?.session);
  } catch {
    /* noop */
  }
  // 插件卸载/reload：撤销本插件持有的全部授权。grant 的 disposer 由 sandboxPolicy
  // 自己的 fiber 持有，不会随这个 Map 丢掉；不显式撤销会在重载后留下仍可写的旧根。
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      for (const session of [...grants.keys()]) disposeGrant(session);
      if (sandboxHooks.grant === grant) sandboxHooks.grant = null;
      sandboxHooks.refresh = null;
    }, "zcode-memory: writable root grants");
  }
}

// hooks.bumpIndexEpoch(session)：索引按会话冻结时，写成功后要让下次求值重读（见 apply 里的
// 「索引快照冻结」）。写成注入而不是模块级状态：同一进程 apply 多次（测试/多 profile）时
// 各实例的冻结缓存必须互不影响。
export function registerWriteTools(ctx, readCfg, hooks = {}) {
  const bumpIndexEpoch = typeof hooks.bumpIndexEpoch === "function" ? hooks.bumpIndexEpoch : () => {};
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
        description: { type: "string", description: "One-line hook used to judge relevance; keep it to 60–80 characters." },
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
      if (!c.enabled) return { ok: false, message: "zcode-memory is disabled in settings." };
      const presetDenied = memoryAccessDenied(c, ctx, exec?.agent);
      if (presetDenied) return { ok: false, message: presetDenied };
      if (!c.writeEnabled) return { ok: false, message: "writeEnabled=false" };
      if (isSubagentSession(exec?.agent?.session)) {
        return { ok: false, message: "子代理不写项目记忆（origin=subagent）；需要记的事实请交回主代理。" };
      }
      const cwd = exec?.agent?.session?.header?.cwd;
      const scope = String(args?.scope ?? "project").toLowerCase() === "global" ? "global" : "project";
      const title = String(args?.title ?? "").trim();
      // description 只进索引行/召回钩子：与 read/recall 的读侧上限一致，避免一条超长钩子
      // 每次被整段回灌（正文另有 6000 字上限）。
      const desc = capDescription(args?.description, c.descriptionMaxChars);
      const description = desc.text;
      const capped = capMemoryBody(String(args?.body ?? "").trim());
      const body = capped.body;
      if (!title || !body) return { ok: false, message: "title 和 body 不能为空" };
      const name = slugify(args?.name || title);
      if (name === "memory") return { ok: false, message: "name 不能为 memory（与 MEMORY.md 冲突）" };
      // 真正的保证来自 slugify（只保留 [a-z0-9CJK] 与 `-`，不产生分隔符），下面的检查
      // 在当前 slugify 下实际恒为通过；保留它是为了让「未来放宽 slugify」时不会静默失守。
      if (!isSafeMemoryPath(`${name}.md`)) {
        return { ok: false, message: `名称 "${name}" 落在敏感路径上，拒绝保存。` };
      }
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
          const mem = join(dir, "MEMORY.md");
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
          // 两文件不是事务：索引写失败就回滚新文件，避免「文件存在但索引没有」。
          // 新条目走 O_APPEND 纯追加：外部进程（ZCode 直写）恰好在这时追加的行不会被整文件
          // 重写覆盖；只有同名行已存在（并发 save/reindex 残留）才退回 guarded upsert。
          try {
            const rel = `${name}.md`;
            const line = indexLine({ title, slug: name, description });
            if (!appendIndexLineIfAbsent(mem, rel, line)) {
              writeIndexGuarded(mem, (cur) => toEol(upsertIndexLine(cur, rel, line), detectEol(cur)));
            }
          } catch (e) {
            // 永久性拒绝（索引编码不可改写 / MEMORY.md 是 symlink）才回滚正文：
            // 这两种情况 reindex 也补不上行，留着就是永远无索引的孤儿。
            // 索引被瞬时占用（EBUSY/EACCES）时保留正文，下次 reindex 补行——
            // 删除用户刚保存的记忆比留一条无索引文件更糟。
            if (/UTF-8|symlink|ENOENT/i.test(String(e?.message || ""))) {
              try {
                unlinkSync(file);
              } catch {
                /* noop */
              }
            }
            throw e;
          }
        });
        // 目录已建好：立即补授沙箱写权限（grantScope=dirs 时这是「save 后即可直写」的关键）。
        notifySandboxGrant(exec?.agent?.session);
        // 索引冻结（indexRefresh:"session"）下必须让下一次求值重读，否则模型看不到刚存的条目。
        bumpIndexEpoch(exec?.agent?.session);
        return {
          ok: true,
          message: `已保存 ${name}.md 并更新索引${bodyCapNote(capped.truncated)}${desc.truncated ? `（description 已截断到 ${c.descriptionMaxChars} 字符）` : ""}`,
          file,
        };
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
        rel: { type: "string", description: "Relative path inside the memory dir (e.g. sub/a.md); disambiguates duplicate names. Overrides name." },
        body: { type: "string", description: "New full body (omit to keep current)." },
        description: { type: "string", description: "New one-line hook (omit to keep current); keep it to 60–80 characters." },
        title: { type: "string", description: "New index title (omit to keep current)." },
        type: { type: "string", description: "New type (omit to keep current)." },
        scope: { type: "string", description: "project (default) | global." },
      },
      required: ["name"],
    },
    output: {
      schema: { ...common, properties: { ok: { type: "boolean" }, message: { type: "string" }, file: { type: "string" } }, required: ["ok"] },
      render: (_a, v) => [{ type: "text", text: v?.message || "updated" }],
    },    async execute(args, exec) {
      const c = readCfg();
      if (!c.enabled) return { ok: false, message: "zcode-memory is disabled in settings." };
      const presetDenied = memoryAccessDenied(c, ctx, exec?.agent);
      if (presetDenied) return { ok: false, message: presetDenied };
      if (!c.writeEnabled) return { ok: false, message: "writeEnabled=false" };
      if (isSubagentSession(exec?.agent?.session)) {
        return { ok: false, message: "子代理不写项目记忆（origin=subagent）；需要记的事实请交回主代理。" };
      }
      const name = String(args?.name ?? "").trim();
      if (!name) return { ok: false, message: "name 不能为空" };
      const cwd = exec?.agent?.session?.header?.cwd;
      const scope = String(args?.scope ?? "project").toLowerCase() === "global" ? "global" : "project";
      try {
        const dir = resolveWriteDir(c, cwd, scope);
        // 多条同名（不同子目录同名文件/标题）时不要静默取第一条：改错/删错记忆不可恢复。
        // 传 rel 可以精确指定其中一条（同名条目从此不再"永远不可操作"）。
        const relArg = String(args?.rel ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
        let found = "";
        if (relArg) {
          if (relArg.split("/").includes("..") || isAbsolute(relArg)) {
            return { ok: false, message: "rel 不能包含 .. 或是绝对路径（越出记忆目录）。" };
          }
          const badSeg = sensitiveMemorySegment(relArg);
          if (badSeg) {
            return { ok: false, message: `rel 命中敏感段 "${badSeg}"（.git/hooks/node_modules/.zcode/skills 等），拒绝操作。` };
          }
          const cand = join(dir, relArg);
          if (!existsSync(cand) || isIndexPath(dir, cand)) {
            return { ok: false, message: `rel 指向的记忆不存在：${relArg}` };
          }
          found = cand;
        } else {
          const exact = findMemoryFilesExact(dir, name);
          if (exact.length > 1) {
            const rels = exact.map((f) => f.slice(dir.length + 1).replace(/\\/g, "/"));
            return {
              ok: false,
              message: `"${name}" 匹配到 ${exact.length} 条记忆：${rels.join("、")}；请用 rel 参数指定其中一条（或更精确的 name）。`,
            };
          }
          // 主根没有精确同名、但只读来源（外部库/fallbackCwd）精确命中：拒绝，
          // 别 fallback 到主根的部分标题匹配。
          if (!exact.length) {
            const ext = readOnlyExactMemory(c, cwd, name);
            if (ext) {
              const where = ext.fallback ? `fallbackCwd 只读库（${ext.dir}）` : `外部只读记忆库（${ext.dir}）`;
              return {
                ok: false,
                message: `"${name}" 位于${where}，不能通过 memory_update/memory_delete 修改或删除；主根里没有同名记忆，已拒绝标题模糊匹配。`,
              };
            }
          }
          found = exact[0] || findMemoryFile(dir, name);
        }
        if (!found) {
          const near = titleCandidates(dir, name);
          return { ok: false, message: `找不到记忆 "${name}"${near.length ? `；接近的：${near.join("、")}` : ""}` };
        }
        // 部分匹配（findMemoryFile）也可能落进敏感子目录：在这里统一拒绝，别改错文件。
        const foundSeg = sensitiveMemorySegment(relInDir(dir, found));
        if (foundSeg) {
          return { ok: false, message: `记忆落在敏感段 "${foundSeg}" 中，拒绝改写：${relInDir(dir, found)}` };
        }
        const file = assertInside(expandHome(c.memoriesRoot), found);
        const rel = found.slice(dir.length + 1).replace(/\\/g, "/");
        const slug = basename(file, ".md");
        let bodyTruncated = false;
        let descriptionTruncated = false;
        await withLock(dir, async () => {
          // 零依赖无法输出 GBK：整文件 readText(GBK)→atomicWrite(UTF-8) 会静默重编码。
          // 写前守门，失败就拒绝改写（数据完整性优先于「这次更新成功」）。
          const rawTarget = readUtf8Strict(file);
          if (rawTarget == null) {
            throw new Error("目标记忆不是 UTF-8 无 BOM 文本（可能 GBK/带 BOM）；为避免整文件重编码已拒绝改写，请先转码。");
          }
          const mem = join(dir, "MEMORY.md");
          const rawIndex = existsSync(mem) ? readUtf8Strict(mem) : "";
          if (rawIndex == null) {
            throw new Error("MEMORY.md 不是 UTF-8 无 BOM 文本；为避免整文件重编码已拒绝改写，请先转码。");
          }
          const rec = parseMemory(rawTarget, file);
          if (args?.type !== undefined && !["user", "feedback", "project", "reference"].includes(String(args.type))) {
            throw new Error(`非法 type: ${args.type}（可选 user|feedback|project|reference）`);
          }
          // 只在显式传 body 时截断：只改 description/type 时不能借机削掉既有正文。
          const cappedBody =
            args?.body !== undefined ? capMemoryBody(String(args.body)) : { body: rec.body, truncated: false };
          const body = cappedBody.body;
          bodyTruncated = cappedBody.truncated;
          // 省略 description 时也过一遍 cap：旧文件可能已有超长值，不能借 update 原样保留。
          const descCapped =
            args?.description !== undefined
              ? capDescription(args.description, c.descriptionMaxChars)
              : capDescription(rec.description, c.descriptionMaxChars);
          const description = descCapped.text;
          descriptionTruncated = descCapped.truncated;
          const type = args?.type !== undefined ? String(args.type) : rec.type || "project";
          const titles = indexTitles(rawIndex);
          const title =
            args?.title !== undefined ? String(args.title) : titles.get(slug.toLowerCase()) ?? rec.name ?? slug;
          // ZCode 语义：缺失才补当前会话，已有则保留。
          const sessionId =
            rec.originSessionId || exec?.agent?.session?.header?.id || exec?.agent?.session?.header?.sessionId;
          // 原文件 EOL 沿用：CRLF 记忆更新后仍是 CRLF，不产生整文件 diff。
          const eol = detectEol(rawTarget);
          // 锁只约束插件/DShell 进程；ZCode 不参与这把锁（原生没有记忆锁），
          // 所以写前再做一次乐观并发检查，被外部改过就放弃本次更新。
          if (readUtf8Strict(file) !== rawTarget) {
            throw new Error("目标记忆在读取后被外部修改（可能是 ZCode），已放弃本次更新；请重试。");
          }
          atomicWrite(file, toEol(updateMemoryText(rawTarget, { slug, description, type, body, sessionId }), eol));
          try {
            writeIndexGuarded(mem, (cur) =>
              toEol(upsertIndexLine(cur, rel, indexLine({ title, slug: rel.replace(/\.md$/, ""), description })), detectEol(cur)),
            );
          } catch (e) {
            try {
              atomicWrite(file, rawTarget);
            } catch {
              /* noop */
            }
            throw e;
          }
        });
        notifySandboxGrant(exec?.agent?.session);
        bumpIndexEpoch(exec?.agent?.session);
        return {
          ok: true,
          message: `已更新 ${slug}.md${bodyCapNote(bodyTruncated)}${descriptionTruncated ? `（description 已截断到 ${c.descriptionMaxChars} 字符）` : ""}`,
          file,
        };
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
        rel: { type: "string", description: "Relative path inside the memory dir (e.g. sub/a.md); disambiguates duplicate names. Overrides name." },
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
      if (!c.enabled) return { ok: false, message: "zcode-memory is disabled in settings." };
      const presetDenied = memoryAccessDenied(c, ctx, exec?.agent);
      if (presetDenied) return { ok: false, message: presetDenied };
      if (!c.writeEnabled) return { ok: false, message: "writeEnabled=false" };
      if (isSubagentSession(exec?.agent?.session)) {
        return { ok: false, message: "子代理不写项目记忆（origin=subagent）；需要记的事实请交回主代理。" };
      }
      const name = String(args?.name ?? "").trim();
      if (!name) return { ok: false, message: "name 不能为空" };
      const cwd = exec?.agent?.session?.header?.cwd;
      const scope = String(args?.scope ?? "project").toLowerCase() === "global" ? "global" : "project";
      try {
        const dir = resolveWriteDir(c, cwd, scope);
        // 多条同名（不同子目录同名文件/标题）时不要静默取第一条：改错/删错记忆不可恢复。
        // 传 rel 可以精确指定其中一条（同名条目从此不再"永远不可操作"）。
        const relArg = String(args?.rel ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
        let found = "";
        if (relArg) {
          if (relArg.split("/").includes("..") || isAbsolute(relArg)) {
            return { ok: false, message: "rel 不能包含 .. 或是绝对路径（越出记忆目录）。" };
          }
          const badSeg = sensitiveMemorySegment(relArg);
          if (badSeg) {
            return { ok: false, message: `rel 命中敏感段 "${badSeg}"（.git/hooks/node_modules/.zcode/skills 等），拒绝操作。` };
          }
          const cand = join(dir, relArg);
          if (!existsSync(cand) || isIndexPath(dir, cand)) {
            return { ok: false, message: `rel 指向的记忆不存在：${relArg}` };
          }
          found = cand;
        } else {
          const exact = findMemoryFilesExact(dir, name);
          if (exact.length > 1) {
            const rels = exact.map((f) => f.slice(dir.length + 1).replace(/\\/g, "/"));
            return {
              ok: false,
              message: `"${name}" 匹配到 ${exact.length} 条记忆：${rels.join("、")}；请用 rel 参数指定其中一条（或更精确的 name）。`,
            };
          }
          // 主根没有精确同名、但只读来源（外部库/fallbackCwd）精确命中：拒绝，
          // 别 fallback 到主根的部分标题匹配。
          if (!exact.length) {
            const ext = readOnlyExactMemory(c, cwd, name);
            if (ext) {
              const where = ext.fallback ? `fallbackCwd 只读库（${ext.dir}）` : `外部只读记忆库（${ext.dir}）`;
              return {
                ok: false,
                message: `"${name}" 位于${where}，不能通过 memory_update/memory_delete 修改或删除；主根里没有同名记忆，已拒绝标题模糊匹配。`,
              };
            }
          }
          found = exact[0] || findMemoryFile(dir, name);
        }
        if (!found) {
          const near = titleCandidates(dir, name);
          return { ok: false, message: `找不到记忆 "${name}"${near.length ? `；接近的：${near.join("、")}` : ""}` };
        }
        const foundSeg = sensitiveMemorySegment(relInDir(dir, found));
        if (foundSeg) {
          return { ok: false, message: `记忆落在敏感段 "${foundSeg}" 中，拒绝归档：${relInDir(dir, found)}` };
        }
        // 与 memory_update 一致：delete 也必须拒绝穿链接的路径（树内 junction 指到根外时，
        // readFileSync/unlinkSync 会把根外文件归档并删掉）。
        const file = assertInside(expandHome(c.memoriesRoot), found);
        let st = null;
        try {
          st = lstatSync(file);
        } catch {
          st = null;
        }
        if (!st || st.isSymbolicLink() || !st.isFile()) {
          return { ok: false, message: "目标不是普通文件（可能是 symlink/junction 或已删除），拒绝归档。" };
        }
        const rel = found.slice(dir.length + 1).replace(/\\/g, "/");
        const slug = basename(found, ".md");
        let dest = "";
        await withLock(dir, async () => {
          // _archive 若是 symlink/文件，rename 会把记忆送出记忆根外：宁可拒绝删除。
          const archiveDir = safeArchiveDir(dir);
          if (!archiveDir) throw new Error("_archive 不是真实目录（可能是 symlink 或文件），已拒绝归档以免写到记忆根外。");
          const mem = join(dir, "MEMORY.md");
          const rawIndex = existsSync(mem) ? readUtf8Strict(mem) : "";
          if (rawIndex == null) throw new Error("MEMORY.md 非 UTF-8 无 BOM 文本；为避免重编码已拒绝改写，请先转码。");
          // 归档用 wx 创建（不跟随同毫秒同名文件/链接），再删原文件；索引失败可原样写回。
          const oldBuf = readFileSync(file);
          dest = writeArchiveFile(archiveDir, `${slug}-${Date.now()}.md`, oldBuf);
          unlinkSync(file);
          try {
            writeIndexGuarded(mem, (cur) => toEol(removeIndexLine(cur, rel), detectEol(cur)));
          } catch (e) {
            try {
              writeFileSync(file, oldBuf);
            } catch {
              /* noop */
            }
            throw e;
          }
        });
        notifySandboxGrant(exec?.agent?.session);
        bumpIndexEpoch(exec?.agent?.session);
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
                // 外部只读库（extraReadRoots）的条目。
                readOnly: { type: "boolean" },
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
          text: (v?.items || [])
            .map((x) => `- ${x.name} (${x.type}) ${x.updated} [${x.scope}${x.readOnly ? ", read-only" : ""}]`)
            .join("\n") || v?.message || "empty",
        },
      ],
    },
    // 只读：不碰父级状态，可与兄弟调用并行。
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const c = readCfg();
      if (!c.enabled) return { ok: false, message: "zcode-memory is disabled in settings.", items: [] };
      const presetDenied = memoryAccessDenied(c, ctx, exec?.agent);
      if (presetDenied) return { ok: false, message: presetDenied, items: [] };
      const cwd = exec?.agent?.session?.header?.cwd;
      const raw = String(args?.scope ?? "all").toLowerCase();
      const scope = ["all", "project", "global"].includes(raw) ? raw : "all";
      const items = collect(c.memoriesRoot, cwd, c, scope === "all" ? null : scope).map((x) => ({
        name: x.name,
        title: x.title,
        type: x.type,
        scope: x.scope,
        updated: x.updated,
        readOnly: x.readOnly === true,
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
          // 结构化目录：readOnly/external 是布尔，不再靠 "[read-only]" 字符串后缀猜。
          dirs: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                dir: { type: "string" },
                scope: { type: "string" },
                readOnly: { type: "boolean" },
                external: { type: "boolean" },
                fallback: { type: "boolean" },
                anchor: { type: "string" },
              },
            },
          },
          files: { type: "number" },
          indexLines: { type: "number" },
          brokenLinks: { type: "array", items: { type: "string" } },
          extract: {
            type: "object",
            additionalProperties: false,
            properties: {
              lastRunAt: { type: "string" },
              lastOutcome: { type: "string" },
              writes: { type: "number" },
              written: { type: "number" },
              consecutiveFailures: { type: "number" },
              lastError: { type: "string" },
              lastSkipReason: { type: "string" },
              lastSkipAt: { type: "string" },
              lastLimit: { type: "string" },
              lastCwd: { type: "string" },
              droppedUnextracted: { type: "number" },
              droppedThroughSeq: { type: "number" },
              backlogCount: { type: "number" },
              backlogThroughSeq: { type: "number" },
              lastWrites: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: { op: { type: "string" }, title: { type: "string" }, skip: { type: "string" } },
                },
              },
              lastPoison: {
                type: "object",
                additionalProperties: false,
                properties: {
                  throughSeq: { type: "number" },
                  error: { type: "string" },
                  at: { type: "string" },
                },
              },
            },
          },
        },
        required: ["ok"],
      },
      render: (_a, v) => [{ type: "text", text: v?.message || "status" }],
    },
    // 只读：状态文件与索引仅读取。
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const c = readCfg();
      if (!c.enabled) return { ok: false, message: "zcode-memory is disabled in settings.", dirs: [], files: 0, indexLines: 0, brokenLinks: [] };
      const presetDenied = memoryAccessDenied(c, ctx, exec?.agent);
      if (presetDenied) return { ok: false, message: presetDenied, dirs: [], files: 0, indexLines: 0, brokenLinks: [] };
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
      const ex = readExtractState(c);
      const lastWrites = (Array.isArray(ex.lastWrites) ? ex.lastWrites : [])
        .slice(0, 4)
        .map((w) => ({ op: String(w?.op || ""), title: String(w?.title || ""), skip: String(w?.skip || "") }));
      const poison = ex.lastPoison && typeof ex.lastPoison === "object" ? ex.lastPoison : null;
      const extract = {
        lastRunAt: String(ex.lastRunAt || ""),
        lastOutcome: String(ex.lastOutcome || ""),
        writes: Number(ex.writes) || 0,
        written: Number(ex.written) || 0,
        consecutiveFailures: Number(ex.consecutiveFailures) || 0,
        lastError: String(ex.lastError || ""),
        lastSkipReason: String(ex.lastSkipReason || ""),
        lastSkipAt: String(ex.lastSkipAt || ""),
        lastLimit: String(ex.lastLimit || ""),
        lastCwd: String(ex.lastCwd || ""),
        droppedUnextracted: Number(ex.droppedUnextracted) || 0,
        droppedThroughSeq: Number(ex.droppedThroughSeq) || 0,
        backlogCount: Number(ex.backlogCount) || 0,
        backlogThroughSeq: Number(ex.backlogThroughSeq) || 0,
        lastWrites,
        lastPoison: {
          throughSeq: Number(poison?.throughSeq) || 0,
          error: String(poison?.error || ""),
          at: String(poison?.at || ""),
        },
      };
      // 只显示一项会掩盖真实状态：成功过之后又被跳过、连续失败、最近错误都要能看见。
      const bits2 = [];
      if (extract.lastOutcome) {
        bits2.push(
          `抽取 ${extract.lastOutcome}${extract.writes ? ` ${extract.written}/${extract.writes} 条` : ""} @ ${localStamp(extract.lastRunAt)}`,
        );
      }
      if (extract.lastSkipReason) {
        bits2.push(`跳过（${extract.lastSkipReason}）@ ${localStamp(extract.lastSkipAt)}`);
      }
      // 续抽触顶/时限：与「跳过」区分开——这一段是「还没抽」，不是「这轮不该抽」。
      if (extract.lastLimit) bits2.push(`续抽触顶（${extract.lastLimit}）`);
      if (extract.consecutiveFailures > 0) bits2.push(`连续失败 ${extract.consecutiveFailures} 次`);
      if (extract.lastError) bits2.push(`错误：${extract.lastError}`);
      // 逐条 skip 原因只在 debug 里会丢：状态摘要里点名被跳过的写入。
      const skipped = lastWrites.filter((w) => w.skip);
      if (skipped.length) {
        bits2.push(`未写入：${skipped.map((w) => `${w.op}「${w.title}」(${w.skip})`).join("、")}`);
      }
      if (extract.lastPoison.throughSeq > 0) {
        bits2.push(`毒丸区间 seq≤${extract.lastPoison.throughSeq} @ ${localStamp(extract.lastPoison.at)}`);
      }
      if (extract.droppedUnextracted > 0) bits2.push(`已丢弃 ${extract.droppedUnextracted} 条未抽取`);
      // G1 复查：触到续抽上限/时限后剩下的区间是「还没抽」而不是「已抽」——必须能看见。
      if (extract.backlogCount > 0) bits2.push(`还有 ${extract.backlogCount} 条积压待续抽（seq≤${extract.backlogThroughSeq}，下回合/重启后继续）`);
      if (extract.lastCwd) bits2.push(`cwd=${extract.lastCwd}`);
      const last = bits2.join("；") || "尚无抽取记录";
      return {
        ok: true,
        message: `${items.length} 条记忆 / ${indexLines} 行索引 / ${broken.size} 个断链 · ${last}`,
        dirs: dirs.map((d) => ({
          dir: d.dir,
          scope: d.scope,
          // fallbackCwd 同样是只读来源：不能只给 external 打标。
          readOnly: d.external === true || d.fallback === true,
          external: d.external === true,
          fallback: d.fallback === true,
          anchor: String(d.anchor || ""),
        })),
        files: items.length,
        indexLines,
        brokenLinks: [...broken],
        extract,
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
          skipped: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: { dir: { type: "string" }, reason: { type: "string" } },
            },
          },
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
      if (!c.enabled) {
        return { ok: false, message: "zcode-memory is disabled in settings.", dryRun: true, written: false, skipped: [] };
      }
      const presetDenied = memoryAccessDenied(c, ctx, exec?.agent);
      if (presetDenied) return { ok: false, message: presetDenied, dryRun: true, written: false, skipped: [] };
      // 子代理连索引自愈也不能做：dryRun:false 会直接改 MEMORY.md。
      if (isSubagentSession(exec?.agent?.session)) {
        return { ok: false, message: "子代理不改项目记忆索引（origin=subagent）。", dryRun: true, written: false };
      }
      const cwd = exec?.agent?.session?.header?.cwd;
      const rawScope = String(args?.scope ?? "all").toLowerCase();
      const scope = ["all", "project", "global"].includes(rawScope) ? rawScope : "all";
      // 有效 dryRun：参数未显式要求写入、只读配置、或总开关关闭时都必须是 true。
      const dryRun = args?.dryRun !== false || !c.writeEnabled || !c.enabled;
      // 写操作只认 cwd 解析出的项目目录：fallbackCwd 仅供读取，不能写进别的项目。
      const dirs = scopesStrict(c.memoriesRoot, cwd, c).filter((d) => scope === "all" || d.scope === scope);
      if (!dirs.length) return { ok: false, message: `未找到记忆目录（cwd=${cwd ?? "?"}）。`, dryRun, written: false, skipped: [] };

      const added = [];
      const missing = [];
      const duplicates = [];
      const skipped = [];
      let written = 0;

      const lowerPath = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
      for (const { dir } of dirs) {
        const indexPath = join(dir, "MEMORY.md");
        // 非 UTF-8/BOM 的索引不能 readText→atomicWrite 重写：跳过整个目录并标注原因。
        if (existsSync(indexPath) && readUtf8Strict(indexPath) == null) {
          skipped.push({ dir, reason: "MEMORY.md 非 UTF-8 无 BOM，未改写" });
          continue;
        }
        // 分析必须在锁内做：锁外读快照再写回，会覆盖并发 memory_save 刚加的索引行。
        const analyze = () => {
          // 锁内再验一次编码：ZCode/WorkBuddy 不参与这把锁，检查后仍可能被改成 GBK/BOM。
          if (existsSync(indexPath) && readUtf8Strict(indexPath) == null) return { skipped: true };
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
            // 敏感段里的 .md 不是记忆：不补索引行（否则会把 .git/node_modules 下的文件
            // 变成常驻注入的死条目）。
            if (sensitiveMemorySegment(relInDir(dir, f))) continue;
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
            // _archive / 敏感段里的文件存在但不再是活记忆：索引行仍要清掉，否则注入段留死条目。
            const archived = lowerPath(target).includes(archiveSeg) || Boolean(sensitiveMemorySegment(rel));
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
            const r = analyze();
            if (r.skipped) skipped.push({ dir, reason: "MEMORY.md 非 UTF-8 无 BOM，未改写" });
            else apply(r);
          } catch (e) {
            return { ok: false, message: `memory_reindex 失败（${dir}）：${e.message}`, dryRun, written: written > 0, dirs: dirs.map((d) => d.dir), added, missing, duplicates, skipped };
          }
        } else {
          let r;
          try {
            await withLock(dir, async () => {
              r = analyze();
              if (r.skipped) return;
              if (r.changed) {
                atomicWrite(indexPath, r.out);
                written++;
              }
            });
          } catch (e) {
            // 锁争用/写盘失败：返回结构化错误，不把整个工具调用炸掉（与 save/update 一致）。
            return { ok: false, message: `memory_reindex 失败（${dir}）：${e.message}`, dryRun, written: written > 0, dirs: dirs.map((d) => d.dir), added, missing, duplicates, skipped };
          }
          if (r?.skipped) skipped.push({ dir, reason: "MEMORY.md 非 UTF-8 无 BOM，未改写" });
          else apply(r);
        }
      }

      const base = expandHome(c.memoriesRoot);
      const hasCwdProject = !!(cwd && findProjectDirInfo(base, cwd, c.workspaceIdentity, c.ancestorLookup === true));
      const hasFallbackProject = !!(c.fallbackCwd && findProjectDirInfo(base, c.fallbackCwd, c.workspaceIdentity, false));
      const parts = [`${dirs.length} 个目录：+${added.length} 行 / -${missing.length} 行 / ${duplicates.length} 组疑似重复`];
      if (skipped.length) parts.push(`跳过 ${skipped.length} 个目录（非 UTF-8 索引，未改写）。`);
      if (dryRun) parts.push("dry-run，未改文件；确认后传 dryRun:false 写入。");
      else if (!c.enabled || !c.writeEnabled) parts.push("插件或写入已关闭，未写入。");
      else parts.push(written ? `已写入 ${written} 个 MEMORY.md。` : "索引无需变更。");
      if (scope !== "global" && !hasCwdProject && hasFallbackProject) {
        parts.push("fallbackCwd 的项目记忆仅可读，未纳入 reindex。");
      }
      // 自愈改写了索引：冻结模式下同样要让下次求值重读。
      if (!dryRun && written > 0) bumpIndexEpoch(exec?.agent?.session);
      return { ok: true, message: parts.join(" "), dryRun, written: written > 0, dirs: dirs.map((d) => d.dir), added, missing, duplicates, skipped };
    },
  });
}

// 索引自愈用：给没有索引行的文件起标题（正文 H1 > frontmatter name）。
export function displayTitle(rec) {
  const h = /^#\s+(.+)$/m.exec(rec.body || "");
  return (h ? h[1] : rec.name || basename(rec.file, ".md")).trim();
}

// 2-gram Dice 相似度：短标题里一个字的差别不会误报，整句改写才报。
export function dice(a, b) {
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

export function renderReindex(v) {
  if (!v?.ok) return v?.message || "memory_reindex failed";
  const lines = [v.message];
  if (v.added?.length) lines.push("", "缺索引行：", ...v.added.map((x) => `+ ${x.title}（${x.name}）`));
  if (v.missing?.length) lines.push("", "索引指向不存在的文件：", ...v.missing.map((x) => `- ${x}`));
  if (v.duplicates?.length) {
    lines.push("", "疑似重复（合并前请先 memory_read 确认）：", ...v.duplicates.map((d) => `~ ${d.a} ↔ ${d.b}（${d.why}）`));
  }
  return lines.join("\n");
}

export const MEMORY_USAGE =
  "用法：/memory list | search <关键词> | read <名字或标题> | read <工作区>/<标题> | projects [工作区] | export | status";

// 这些工具的结果可能带出非显然事实；memory_* 自己排除，避免自我触发。
export const FACT_TOOLS = new Set([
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
export const AUTO_REMEMBER_TEXT =
  "[memory] 这轮工具执行可能发现了值得长期记住的非显然事实（本机路径/版本限制/验证过的命令/环境坑/偏好/决策）。" +
  "结束前检查：索引已有就 memory_update，没有就 memory_save；没有这类事实就忽略本条，不要向用户复述这条提示。";

// 主动记忆：不靠用户说「记住」。工具结果后追加一次模型可见的检查上下文，
// 每会话最多每 60s 一次，避免每步都加 token。
export function registerAutoRemember(ctx, readCfg) {
  if (typeof ctx.on !== "function") return;
  const nudged = new WeakMap();
  ctx.on("tools/post-execute", async (exec, _result, next) => {
    const decision = await next();
    const c = readCfg();
    if (!c.enabled || !c.writeEnabled || !c.autoRemember) return decision;
    if (memoryAccessDenied(c, ctx, exec?.agent)) return decision;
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
      // 关键：source.kind 不能是 "user"，否则 DSH 的聊天 UI 会把它渲染成真人用户气泡。
      // 非 user 的 kind 会投影成 context 注入行（form: notice 让它显示为一条可折叠的通知）。
      source: { kind: "zcode-memory", form: "notice", summary: "记忆检查提示" },
      content: [{ type: "text", text: AUTO_REMEMBER_TEXT }],
    };
    return { ...decision, additionalContexts: [...(decision.additionalContexts || []), msg] };
  });
}

export function registerMemoryCommand(ctx, readCfg) {
  if (typeof ctx.commands?.register !== "function") return;
  ctx.commands.register({
    name: "memory",
    description: "浏览、搜索或打开 ZCode/WorkBuddy 长期记忆（不经过模型）",
    input: { hint: "list | search <关键词> | read <名字或标题> | projects [工作区] | export | status" },
    async handler(inv) {
      const c = readCfg();
      if (!c.enabled) return { kind: "error", text: "zcode-memory 已禁用（enabled=false）。" };
      const presetDenied = memoryAccessDenied(c, ctx, inv?.agent);
      if (presetDenied) return { kind: "error", text: presetDenied };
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
          for (const { scope, dir, fallback, external } of dirs) {
            const idx = readText(join(dir, "MEMORY.md"));
            const n = idx.split(/\r?\n/).filter((l) => /^\s*[-*]\s+/.test(l)).length;
            lines.push(
              `- ${scope === "global" ? "全局" : "项目"}：${dir}` +
                `${external ? `（${String(c.externalLabel || DEFAULTS.externalLabel)} 外部只读库）` : fallback ? "（fallback 回退，只读）" : ""}（索引 ${n} 行）`,
            );
          }
          // 自动召回计数（进程内）：回答「开关开着，为什么感觉没召回」——分母是真正跑过
          // 召回流程的真人输入（短输入/斜杠命令已排除），不是全部消息。
          const rs = autoRecallStats;
          if (c.autoRecall && (rs.turns > 0 || rs.injected > 0)) {
            const rate = rs.turns > 0 ? Math.round((rs.injected / rs.turns) * 100) : 0;
            lines.push(
              `- 自动召回（本次进程，选择器=${c.autoRecallSelector || "auto"}）：${rs.injected}/${rs.turns} 次输入注入（${rate}%），共 ${rs.files} 条正文` +
                `${rs.selectorFailed ? `；选择器失败 ${rs.selectorFailed} 次` : ""}${rs.keywordHits ? `；关键词打分 ${rs.keywordHits} 次` : ""}`,
            );
          }
          const ex = readExtractState(c);
          const bits = [];
          if (ex.lastOutcome) {
            bits.push(`${ex.lastOutcome}${ex.writes ? `（落盘 ${ex.written}/${ex.writes}）` : ""} @ ${localStamp(ex.lastRunAt)}`);
          }
          if (ex.lastSkipReason) bits.push(`上次跳过：${ex.lastSkipReason} @ ${localStamp(ex.lastSkipAt)}`);
          if (ex.lastLimit) bits.push(`续抽触顶（${ex.lastLimit}）`);
          if (Number(ex.consecutiveFailures) > 0) bits.push(`连续失败 ${ex.consecutiveFailures} 次`);
          if (ex.lastError) bits.push(`最近错误：${ex.lastError}`);
          const skippedWrites = (Array.isArray(ex.lastWrites) ? ex.lastWrites : []).filter((w) => w?.skip);
          if (skippedWrites.length) {
            bits.push(`未写入：${skippedWrites.map((w) => `${w.op}「${w.title}」(${w.skip})`).join("、")}`);
          }
          if (Number(ex.lastPoison?.throughSeq) > 0) {
            bits.push(`毒丸区间 seq≤${ex.lastPoison.throughSeq} @ ${localStamp(ex.lastPoison.at)}`);
          }
          if (Number(ex.droppedUnextracted) > 0) bits.push(`已丢弃 ${ex.droppedUnextracted} 条未抽取`);
          if (Number(ex.backlogCount) > 0) {
            bits.push(`还有 ${ex.backlogCount} 条积压待续抽（seq≤${ex.backlogThroughSeq}，下回合/重启后继续）`);
          }
          if (ex.lastCwd) bits.push(`cwd=${ex.lastCwd}`);
          lines.push(`- 自动抽取：${bits.join("；") || "尚无记录"}`);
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
          const hits = pick(arg, pool, 5, { minScore: c.minScore, minRatio: c.minMatchRatio });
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
