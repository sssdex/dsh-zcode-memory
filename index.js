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
import { capDescription, debugLog, expandHome, explicitBool, isSubagentSession, normCfg, runtimeState, scopes } from "./lib/base.mjs";
import { abortActiveExtractions, abortActiveRecalls, sandboxHooks } from "./lib/state.mjs";
import { OUTPUT_SCHEMA, ageOf, clipBody, collect, foldMirrorCopies, localDate, pick, renderMatches, tokenize } from "./lib/memory.mjs";
import { readSettingsState, settingsStatePath } from "./lib/settings-state.mjs";
import { registerSettingsApi } from "./lib/http.mjs";
import { registerExternalStamping, registerSubagentGuard } from "./lib/guards.mjs";
import { registerAutoRemember, registerMemoryCommand, registerSandboxGrants, registerWriteTools, resolveByName } from "./lib/tools.mjs";
import { extractStatePath, registerAutoExtract } from "./lib/extract.mjs";
import { registerAutoRecall } from "./lib/autorecall.mjs";
import { agentHasWriteTools, agentMemoryRoot, buildAgentMemoryIndex, buildAgentMemoryRules, buildNativeMemoryIndex, buildNativeMemoryRules, buildPluginMemoryIndex, buildPluginMemoryRules } from "./lib/sections.mjs";
import { bindPresetRegistry, isPresetExcluded, memoryAccessDenied } from "./lib/preset-gate.mjs";
export { name, inject } from "./lib/base.mjs";
// 注入文本的 memo key：只取会改变输出的输入（cwd、开关、索引文件 mtime/size）。
// 取不到 stat 或出现异常就回空 key（不命中缓存），避免把「文件刚创建」挡在缓存后面。
// G9 拆两套 key：
//   - 规则段（system）只依赖配置 + cwd + preset + 工具集，**不含**索引 stat——
//     否则索引一变 system 段就重算，前缀缓存每次都被打断；
//   - 索引段（context）用完整 key（含各 MEMORY.md 的 mtime/size）。
export function promptMemoBaseParts(cfg, context) {
  const session = context?.agent?.session;
  if (!cfg.enabled || isSubagentSession(session)) return null;
  const cwd = session?.header?.cwd;
  const preset = String(session?.header?.agentPreset || "");
  // 被排除的预设整段都不注入：不缓存空结果，也不参与其它会话的 memo。
  if (isPresetExcluded(cfg, preset)) return null;
  // agentPreset 必须进 key：agentMemoryName 留空时，段文本取决于每个会话的 preset；
  // 两个同 cwd 会话在 200ms 内先后求值，否则会把 12KB 的 agent memory 段串给对方。
  const parts = [
    String(cwd || ""),
    expandHome(cfg.memoriesRoot),
    preset,
    cfg.promptStyle,
    cfg.injectDate ? "d1" : "d0",
    cfg.injectProject ? "p1" : "p0",
    cfg.injectGlobal ? "g1" : "g0",
    cfg.writeEnabled ? "w1" : "w0",
    // 规则段在 grantScope=dirs 时会多一句沙箱提示：memo key 必须带上它，否则
    // 同 cwd 切换授权范围后 200ms 内可能命中旧文本。
    cfg.grantScope,
    cfg.keepIndexLinks ? "l1" : "l0",
    cfg.indexBudgetChars,
    cfg.indexTotalBudgetChars,
    cfg.externalLabel,
    cfg.indexMaxLines,
    // 截断策略会改变注入文本（newest 时依赖各记忆文件 mtime，但索引段 key 只 stat
    // MEMORY.md，不 stat 被链接文件）。缓存 TTL 只有 200ms，所以直写某个记忆文件后
    // 最坏情况是沿用 200ms 内的旧选行；追加写 MEMORY.md 会立刻刷新 key。
    cfg.indexTruncateOrder,
    cfg.fallbackCwd,
    // 冻结模式决定同一会话内文本是否随文件变化：必须进 key，否则 200ms 内切换配置会串文本。
    cfg.indexRefresh,
    // 外部只读根改变读作用域（注入哪些 MEMORY.md），必须进 key。
    // identity 会改变查找哈希，externalLabel 改变标注文案，一并进 key。
    (cfg.extraReadRoots || []).map((x) => `${x.root}|${x.cwd}|${x.identity || ""}`).join("~"),
    cfg.workspaceIdentity,
    cfg.ancestorLookup === false ? "al0" : "al1",
    cfg.agentMemoryEnabled ? "am1" : "am0",
    cfg.agentMemoryScope,
    cfg.agentMemoryStorageRoot,
    cfg.agentMemoryName,
    // 排除名单会改变注入是否为空：热更新后 200ms 内的 memo 必须失效。
    [...(Array.isArray(cfg.excludedAgentPresets) ? cfg.excludedAgentPresets : [])].sort().join("~"),
  ];
  return { cwd, parts };
}

export function rulesMemoKey(cfg, context) {
  const base = promptMemoBaseParts(cfg, context);
  return base ? base.parts.join("|") : "";
}

export function promptMemoKey(cfg, context) {
  const base = promptMemoBaseParts(cfg, context);
  if (!base) return "";
  const { cwd, parts } = base;
  try {
    for (const { dir, scope } of scopes(cfg.memoriesRoot, cwd, cfg)) {
      const st = statSync(join(dir, "MEMORY.md"), { throwIfNoEntry: false });
      parts.push(`${scope}:${st ? `${st.mtimeMs}:${st.size}` : "-"}`);
    }
    if (cfg.agentMemoryEnabled && cfg.agentMemoryScope && cfg.writeEnabled && (cwd || cfg.agentMemoryScope === "user")) {
      const preset = String(context?.agent?.session?.header?.agentPreset || "");
      const name = cfg.agentMemoryName || (preset && preset !== "standard" ? preset : "");
      if (name) {
        const st = statSync(join(agentMemoryRoot(cfg, cwd, name), "MEMORY.md"), { throwIfNoEntry: false });
        parts.push(`agent:${name}:${st ? `${st.mtimeMs}:${st.size}` : "-"}`);
      }
    }
  } catch {
    return "";
  }
  return parts.join("|");
}

export function apply(ctx, config) {
  // agentPresets 是 DSH 0.3.x 的可选宿主服务，常驻在独立的组隔离域：根 ctx.get 在
  // 真机上可能拿不到注册表（设置页会看不到预设）。用可选注入捕获服务，供预设列表
  // 与实时作用域判定共用；没有该服务的旧宿主自动跳过，header 兜底照常工作。
  let injectedPresetRegistry = null;
  bindPresetRegistry(ctx, () => injectedPresetRegistry);
  try {
    if (typeof ctx.inject === "function") {
      ctx.inject(["agentPresets"], (scoped) => {
        injectedPresetRegistry = scoped?.agentPresets || null;
        try {
          scoped?.effect?.(() => () => {
            if (injectedPresetRegistry === scoped.agentPresets) injectedPresetRegistry = null;
          });
        } catch {
          /* 失败不影响注册表句柄本身 */
        }
      });
    }
  } catch {
    /* 宿主没有可选注入能力：保留回退路径 */
  }
  // 设置页开关：_settings.json 的 enabled 只用来「再关一层」，不能推翻 profile 的 enabled:false。
  // 运行中每秒最多 stat 一次文件：desktop/headless/TUI 可能共用同一个 memoriesRoot，
  // 只在 apply 时读一次会让另一个进程的开关永远不生效。
  // 注意：config 必须在每次 readCfg 时重新 normCfg——DSH 热更/测试会原地改这个对象，
  // 快照成 baseCfg 会让后续改动不可见（sandbox-grants 回归实测）。
  const settingsPathNow = () => settingsStatePath(normCfg(config));
  const initial = readSettingsState(normCfg(config));
  // 文件存在但读不出/非法：启动时按关闭处理（fail-closed，隐私开关不能因坏文件被打开），
  // 页面会显示 stateError；只有 ENOENT（从未设置过）才跟随 profile。
  const toggle = {
    enabled: initial.error ? false : initial.enabled,
    // autoRecall 是独立偏好：创建/坏文件时 null = 跟随 profile；总开关关闭时它无所谓。
    autoRecall: initial.error ? null : initial.autoRecall,
    // 不读写记忆的 Agent 预设 ID 列表（规范化后保存）；坏状态文件启动时仍按总开关关闭处理。
    excludedAgentPresets: initial.error ? [] : [...(initial.excludedAgentPresets || [])],
    error: initial.error,
  };
  const stateSig = () => {
    try {
      const file = settingsPathNow();
      const st = lstatSync(file);
      if (!st.isFile()) return `${st.mtimeMs}:${st.size}`;
      // 内容也进签名：两个字段同时翻转时 size 可能不变，同一 mtime 刻度下会漏检。
      return `${st.mtimeMs}:${st.size}:${readFileSync(file, "utf8")}`;
    } catch {
      return "";
    }
  };
  // 先置空：apply 里「读状态」与「取 sig」之间若被另一进程写入，不能把新 sig 配上旧值。
  let lastSig = "";
  let lastCheck = 0;
  // 开关变化后的即时副作用：撤/补 sandbox 授权、abort 在途抽取。函数声明会被提升，
  // refreshToggle（跨进程看到变化时）与 POST 路径共用。
  function afterToggle(enabled) {
    try {
      sandboxHooks.refresh?.(enabled);
    } catch {
      /* noop */
    }
    if (!enabled) {
      abortActiveExtractions();
      abortActiveRecalls();
    }
  }
  // 排除名单变化（本进程 POST 或另一进程改文件）：立即重算 sandbox 授权，
  // 并中止在途抽取/召回。真正的落盘与注入处还会重读状态再做一次兜底检查。
  function afterExclusionsChanged() {
    try {
      sandboxHooks.refresh?.(toggle.enabled !== false);
    } catch {
      /* noop */
    }
    abortActiveExtractions();
    abortActiveRecalls();
  }
  const refreshToggle = (force) => {
    const now = Date.now();
    if (!force && now - lastCheck < 1000) return;
    lastCheck = now;
    const sig = stateSig();
    if (sig === lastSig) return;
    const next = readSettingsState(normCfg(config));
    const wasOff = toggle.enabled === false;
    const wasRecallOff = toggle.autoRecall === false;
    const wasExcluded = (toggle.excludedAgentPresets || []).join("\u0000");
    if (next.missing) {
      // 从没设置过 → 跟随 profile；外部删除了已有文件 → 保持上一次的选择，
      // 不能让「删文件」变成悄悄打开记忆。
      if (lastSig === "") {
        toggle.enabled = null;
        toggle.autoRecall = null;
        toggle.excludedAgentPresets = [];
        toggle.error = "";
      }
    } else if (next.error) {
      // 文件损坏/超限/不可读：保留上一次的有效值，只更新错误提示。
      toggle.error = next.error;
    } else {
      toggle.enabled = next.enabled;
      toggle.autoRecall = next.autoRecall;
      toggle.excludedAgentPresets = [...(next.excludedAgentPresets || [])];
      toggle.error = "";
    }
    lastSig = sig;
    const isOff = toggle.enabled === false;
    // 另一个进程改了开关：本进程也要立刻撤/补授权并 abort 在途抽取。
    if (isOff !== wasOff) afterToggle(!isOff);
    if ((toggle.excludedAgentPresets || []).join("\u0000") !== wasExcluded) afterExclusionsChanged();
    // 另一个进程关掉自动召回：abort 在途选择器，避免关闭后仍注入。
    if (!wasRecallOff && toggle.autoRecall === false) abortActiveRecalls();
  };
  const readCfg = () => {
    refreshToggle(false);
    const c = normCfg(config);
    c.configEnabled = c.enabled;
    if (toggle.enabled === false) c.enabled = false;
    // profile **显式**写 autoRecall:false 才是硬关闭。没写时 configAutoRecall 为 null
    //（快照里按「未被 profile 压着」展示），设置页的偏好才能把默认 false 打开。
    const profileRecall = explicitBool(config?.autoRecall);
    c.configAutoRecall = profileRecall;
    if (profileRecall === false) c.autoRecall = false;
    else if (typeof toggle.autoRecall === "boolean") c.autoRecall = toggle.autoRecall;
    c.excludedAgentPresets = [...(toggle.excludedAgentPresets || [])];
    return c;
  };
  // sessionLog 创建时要读持久化游标：这里记下本 profile 的状态文件路径。
  runtimeState.fileHint = extractStatePath(normCfg(config));

  // ---------- 注入通道 ----------
  // ZCode 把 MEMORY.md 当 instruction file 注入 user 侧；DSH 的等价正规通道是
  // systemPrompt.context —— 渲染成 durable user 快照（每次 attempt 前 refreshContext），
  // 索引变化只替换尾部一条消息，不打断 system prompt 的前缀缓存。
  // 老版本 DSH 没有 context()：按 promptChannel="system" 回退到 section。
  const registerPrompt = (spec) => {
    const sp = ctx.systemPrompt;
    const useContext =
      spec.contextOrder !== undefined && readCfg().promptChannel !== "system" && typeof sp?.context === "function";
    const base = {
      name: spec.name,
      // 两个通道都必须是 false：MEMORY.md 是用户数据，含 {{ }} 时插值会让整段组装抛错。
      interpolate: false,
      text: spec.text,
    };
    if (useContext) sp.context({ ...base, order: spec.contextOrder, required: true });
    else sp.section({ ...base, order: spec.sectionOrder });
    debugLog("prompt channel", useContext ? "context" : "section", spec.name);
  };

  // 同一 step 里 context 会被求值两次（assemble + refreshContext）：
  // 用 cwd + 各 MEMORY.md 的 mtime/size 做 key，200ms 内复用同一次结果。
  // G9：规则段（system）传 rulesMemoKey——不带索引 stat，否则索引一变规则段就重算。
  const memoizePromptText = (fn, keyFn = promptMemoKey) => {
    let last = { key: "", text: "", at: 0 };
    return (context) => {
      // native Memory 段与 agent memory 段是否含「用 Write 直接写」取决于本会话工具集；
      // 同 cwd/preset 的两个会话（不同权限模式）在 200ms 内先后求值时不能互相串文本。
      const c = readCfg();
      const toolDependent = c.writeEnabled && (c.promptStyle === "native" || c.agentMemoryEnabled);
      const baseKey = keyFn(c, context);
      // 预设排除（含注册表才能解析出的情形）不缓存：每次都直接求值，空结果不会串给别的会话。
      if (memoryAccessDenied(c, ctx, context?.agent)) return fn(context);
      const key = baseKey && toolDependent
        ? `${baseKey}|wt${agentHasWriteTools(ctx, context?.agent) ? 1 : 0}`
        : baseKey;
      // 空 key（禁用/子代理/stat 失败）不缓存：否则两次不同会话的求值会串文本。
      if (!key) return fn(context);
      const now = Date.now();
      if (last.key === key && now - last.at < 200) return last.text;
      const text = fn(context);
      last = { key, text, at: now };
      return text;
    };
  };

  // ---------- 索引快照冻结（v1.3.0） ----------
  // 实测（HANDOFF-research-2026-12-06 §2.3）：索引每变一次就重发一条快照，6 个会话共 28 次；
  // 而快照间隙中位数 0.24 分钟、80% 小于 5 分钟——大量重发是同一回合内的突发，驱动源不是记忆，
  // 但记忆段每次都被重发一遍（整条 user 快照含全部 section，join 后重新计费）。
  // 按会话冻结后只剩「新会话一次 + 压缩后一次」。
  // 冻结键 = sessionId + surface.contentGeneration + 配置/作用域签名，另叠「本会话写记忆次数」：
  //   - contentGeneration 在 compaction（replace / 图片省略）时变号 → 自动 reseed；
  //   - 配置热更（writeEnabled / 预算 / 外部根…）改变签名 → reseed（否则冻结会把旧配置焊死）；
  //   - memory_save/update/delete 成功后 bump → 模型刚存的条目下次求值即可见，
  //     冻结不能让规则里「保存前先查索引去重」失效；
  //   - autoExtract（回合末尾后台写库）与外部进程写文件**不** bump，这才是省下来的大头。
  // 取不到 sessionId（老宿主 / 测试 / 异常）时不冻结，退回每次重读——不能用一个空 key 让
  // 两个会话互相串文本。
  const indexFreeze = new Map(); // `${sid}\u0000${gen}\u0000${sig}` -> { epoch, text }
  // sid -> 全局单调序号（不是每会话计数）。32 槽淘汰后若从 0 重新计数，旧 freeze 里的
  // {epoch:1} 会与新的 1 相等 → 写记忆后仍命中旧文本；单调序号不复用，淘汰只会多 reseed。
  const indexEpoch = new Map();
  let indexEpochSeq = 0;
  const sessionIdOf = (session) => {
    const h = session?.header;
    return String(h?.id ?? h?.sessionId ?? "");
  };
  // 本会话的写记忆次数（冻结有效期的一部分）。也用于 memo key：写成功后即使
  // MEMORY.md 的 stat 没变（比如刚被自己改写又改回同样大小），也要让 200ms 内的
  // 缓存失效，不能等下一次 stat 变化。
  const indexEpochOf = (c, context) => {
    if (c.indexRefresh !== "session") return 0;
    return indexEpoch.get(sessionIdOf(context?.agent?.session)) || 0;
  };
  const bumpIndexEpoch = (session) => {
    const sid = sessionIdOf(session);
    if (!sid) return;
    indexEpochSeq += 1;
    indexEpoch.set(sid, indexEpochSeq);
    // 进程内长期运行时别无限增长：丢最老的 sid（序号不复用，那一会话最多多 reseed 一次）。
    while (indexEpoch.size > 32) indexEpoch.delete(indexEpoch.keys().next().value);
  };
  const buildIndexText = (c, context) => {
    const cwd = context?.agent?.session?.header?.cwd;
    const parts = [];
    // agent memory 是另一套子系统（ZCode # Persistent Agent Memory）：`## MEMORY.md`
    // 是易变索引，跟项目索引一起留在 context。
    const agentIndex = buildAgentMemoryIndex(c, context, agentHasWriteTools(ctx, context?.agent));
    if (agentIndex) parts.push(agentIndex);
    // 空 cwd 会话：主根项目库无法定位，但 global / fallbackCwd / 外部根的显式 cwd
    // 仍有确定目录。工具（memory_list/status/read）一直能看到它们，注入也必须一致，
    // 否则会出现「工具能读到、模型索引里却没有」的不对称。
    const dirs = scopes(c.memoriesRoot, cwd, c);
    // 原生风格：`Contents of <MEMORY.md>` 索引块（原生裁剪/WARNING 文案）。
    // indexBudgetChars / indexMaxLines 在这里也生效，默认值就是原生值（每文件
    // 200 行 / 25k 字符），所以不配置时与原生逐字符一致；截断策略见 indexTruncateOrder。
    const memIndex = c.promptStyle === "native" ? buildNativeMemoryIndex(c, dirs) : buildPluginMemoryIndex(c, dirs);
    if (memIndex) parts.push(memIndex);
    return parts.join("\n\n");
  };
  const indexText = (c, context) => {
    if (memoryAccessDenied(c, ctx, context?.agent)) return "";
    if (c.indexRefresh !== "session") return buildIndexText(c, context);
    const session = context?.agent?.session;
    const sid = sessionIdOf(session);
    if (!sid) return buildIndexText(c, context);
    const gen = Number(session?.surface?.contentGeneration);
    // 签名取规则段的 key（配置 + cwd + preset + 工具集，**不含** MEMORY.md 的 stat）：
    // 配置热更要 reseed，文件变化不能。
    const sig = rulesMemoKey(c, context);
    const key = `${sid}\u0000${Number.isFinite(gen) ? gen : 0}\u0000${sig}`;
    const epoch = indexEpochOf(c, context);
    const hit = indexFreeze.get(key);
    if (hit && hit.epoch === epoch) return hit.text;
    const text = buildIndexText(c, context);
    indexFreeze.set(key, { epoch, text });
    // 每会话（每个签名）一条；上限 8 条（≈8 × 索引体积，压缩后 indexBudgetChars 上界之内）。
    while (indexFreeze.size > 8) indexFreeze.delete(indexFreeze.keys().next().value);
    return text;
  };

  // ---------- 日期（对齐 ZCode 的 Current Date 段） ----------
  // 原生在 Request User Context 之后注入 `Today's date is YYYY-MM-DD.`。
  // DSH standard preset 的 dsh-time-context 已每回合注入带日期的时间快照（injectDate 默认关）；
  // 自组 preset / 老版本没有它时，把 injectDate 设 true 补回同形状的段。
  registerPrompt({
    name: "current-date",
    sectionOrder: 9000,
    contextOrder: 150,
    text: () => {
      const c = readCfg();
      // plugin 风格的中文提示里已经自带「今天是 …（周X）」，不要再注入第二份日期。
      if (!c.enabled || !c.injectDate || c.promptStyle === "plugin") return "";
      return `Today's date is ${localDate(Date.now())}.`;
    },
  });

  // ---------- 读取：规则进 system（G9） ----------
  // 原生 J8n 把 `# Memory` 放在 system 段（cacheHint dynamic）；v0.10 起插件整段塞进
  // context 的 user 快照，模型对「规则」的遵循弱于 system。拆开后规则段只依赖
  // 配置/cwd/preset/工具集，会话内恒定——索引增删不会改变 system 文本（前缀缓存稳定）。
  const rulesText = memoizePromptText((context) => {
    const c = readCfg();
    if (!c.enabled) return "";
    // 子代理拿不到记忆：ZCode 原生同样不给 subagent 项目记忆，避免委派过程被当成本项目事实。
    if (isSubagentSession(context?.agent?.session)) return "";
    // 被排除的 Agent 预设：不注入规则/提示，连 agent memory 段也一并跳过。
    if (memoryAccessDenied(c, ctx, context?.agent)) return "";
    const cwd = context?.agent?.session?.header?.cwd;
    const hasWrite = agentHasWriteTools(ctx, context?.agent);
    const parts = [];
    // G8：agent memory 不依赖 workspaceRoot（user scope），无 cwd 时也要注入规则。
    const agentRules = buildAgentMemoryRules(c, context, hasWrite);
    if (agentRules) parts.push(agentRules);
    // 项目记忆无 cwd 就没有可确定的根：只跳过 MEMORY.md 相关部分（native 段会把
    // process.cwd() 当项目目录展示，反而把模型引向错误的写入目标）。
    if (!cwd) return parts.join("\n\n");
    parts.push(
      c.promptStyle === "native"
        ? buildNativeMemoryRules(c, cwd, hasWrite)
        : buildPluginMemoryRules(c),
    );
    return parts.join("\n\n");
  }, rulesMemoKey);
  ctx.systemPrompt.section({ name: "zcode-memory-rules", order: 8890, interpolate: false, text: rulesText });
  debugLog("prompt channel", "section", "zcode-memory-rules");

  // ---------- 读取：索引常驻（context） ----------
  // 只放「索引/目录/日期」——随记忆文件与日期变化，不随对话变化；正文走 memory_recall。
  // 走 context 通道时排在 cwd(100)/sandbox(110)/approval(115)/subagent(120) 之后。
  // 老版本 DSH 没有 context()：按 promptChannel="system" 回退到 section（name 不变）。
  // v1.3.0：文本由 indexText() 产出——默认按会话冻结，见上面的「索引快照冻结」。
  registerPrompt({
    name: "zcode-memory",
    sectionOrder: 8900,
    contextOrder: 155,
    text: memoizePromptText(
      (context) => {
        const c = readCfg();
        if (!c.enabled) return "";
        if (isSubagentSession(context?.agent?.session)) return "";
        return indexText(c, context);
      },
      // epoch 进 key：写记忆成功后 200ms 内的求值也要拿到新文本（stat 可能没变）。
      (c, context) => `${promptMemoKey(c, context)}|e${indexEpochOf(c, context)}`,
    ),
  });

  // ---------- 按需召回 ----------
  ctx.tools.register({
    name: "memory_recall",
    description:
      "Recall long-term memories stored by ZCode in ~/.zcode/cli/memories. " +
      "Searches the current project's memory files (located by a hash of cwd; optionally walking up " +
      "to an ancestor workspace when ancestorLookup is enabled) and the global scope, ranking name > " +
      "title > description > body keyword matches. Use when the injected MEMORY.md index mentions " +
      "something relevant and you need the full note, or when the user asks about past decisions, " +
      "preferences, or project history. Read-only.",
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
    // 只读：打分/读取全在本地，可与兄弟调用并行。
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const c = readCfg();
      if (!c.enabled) return { ok: false, message: "zcode-memory is disabled in settings." };
      const presetDenied = memoryAccessDenied(c, ctx, exec?.agent);
      if (presetDenied) return { ok: false, message: presetDenied, matches: [] };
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
          message:
            `当前工作区还没有记忆库（cwd=${cwd ?? "?"}）。` +
            `第一次 memory_save 或自动抽取会自动创建 ${expandHome(c.memoriesRoot)} 下的项目目录。`,
          matches: [],
        };
      }

      const all = collect(c.memoriesRoot, cwd, c, scope === "all" ? null : scope);
      // 同一事实在主根与只读来源（外部/fallback）各存一份时只返回一份，且优先可写主根。
      // 必须在 pick(topK) **之前**折叠：否则 recallTopK=1 时唯一名额可能被只读副本占掉，
      // 后面的按分去重再精细也补不回主根副本。
      const pool = foldMirrorCopies(all);
      const hits = pick(query, pool, topK, { minScore: c.minScore, minRatio: c.minMatchRatio });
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
        const { name, title, type, scope, updated, related, file, rel } = it;
        // description 写侧已有 500 上限，这里再兜老文件；单独封顶，不占正文预算。
        const desc = capDescription(it.description).text;
        const { ageDays, stale } = ageOf(it.mtimeMs);
        matches.push({
          name,
          title,
          description: desc,
          type,
          scope,
          updated,
          ageDays,
          stale,
          readOnly: it.readOnly === true,
          related,
          file,
          rel,
          body,
          truncated,
          score: Math.round(score),
        });
        // description 单独封顶 500，不从正文预算扣：recallTotalChars 的口径是正文，
        // 让一条长钩子挤掉正文反而降低召回价值。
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
    // 只读：打分/读取全在本地，可与兄弟调用并行。
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const c = readCfg();
      if (!c.enabled) return { ok: false, message: "zcode-memory is disabled in settings." };
      const presetDenied = memoryAccessDenied(c, ctx, exec?.agent);
      if (presetDenied) return { ok: false, message: presetDenied, matches: [] };
      const cwd = exec?.agent?.session?.header?.cwd;
      const want = String(args?.name ?? "").trim().slice(0, 300);
      if (!want) return { ok: false, message: "name 不能为空。" };

      const rawScope = String(args?.scope ?? "all").toLowerCase();
      const scope = ["all", "project", "global"].includes(rawScope) ? rawScope : "all";
      const dirs = scopes(c.memoriesRoot, cwd, c);
      if (!dirs.length) {
        return {
          ok: true,
          hit: false,
          message: `当前工作区还没有记忆库（cwd=${cwd ?? "?"}）；首次 memory_save 会自动创建。`,
          matches: [],
        };
      }

      const items = collect(c.memoriesRoot, cwd, c, scope === "all" ? null : scope);
      const ranked = resolveByName(items, want);
      if (!ranked.length) {
        // 没匹配上：给出最接近的几条标题，省得模型再盲猜名字。
        const near = pick(want, items, 5, { minScore: 0, minRatio: 0 })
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
      // 同一事实在主根与只读来源各存一份时只返回一份，且优先可写主根（与 recall 一致）。
      const fpOf = (it) => `${it.name}\u0000${it.body}`;
      const writableFps = new Set(ranked.filter(({ it }) => it.readOnly !== true).map(({ it }) => fpOf(it)));
      const seenBodies = new Set();
      let consumed = 0;
      for (const { it } of ranked.slice(0, topTier === 4 ? 3 : 2)) {
        consumed++;
        if (matches.length > 0 && remaining <= 200) break;
        // 全局/项目各有一份完全相同的同名条目时只返回一份，省 token。
        const fp = fpOf(it);
        if (seenBodies.has(fp)) continue;
        if (it.readOnly === true && writableFps.has(fp)) continue;
        seenBodies.add(fp);
        const cap = Math.min(per, Math.max(500, remaining));
        const { body, truncated } = Number.isFinite(cap) ? clipBody(it.body, cap, tokens) : { body: it.body, truncated: false };
        const { name, title, description, type, scope: sc, updated, related, file, rel } = it;
        const desc = capDescription(description).text;
        const { ageDays, stale } = ageOf(it.mtimeMs);
        matches.push({ name, title, description: desc, type, scope: sc, updated, ageDays, stale, readOnly: it.readOnly === true, related, file, rel, body, truncated });
        // description 单独封顶 500，不占正文预算（与 memory_recall 同口径）。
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

  registerWriteTools(ctx, readCfg, { bumpIndexEpoch });
  // 记忆目录在 workspace-write 根之外：给每个会话申请写授权（缺失 sandbox-policy 时跳过）。
  registerSandboxGrants(ctx, readCfg);
  registerMemoryCommand(ctx, readCfg);
  registerAutoExtract(ctx, readCfg);
  // ZCode semantic-recall：每轮输入后按清单选最多 5 条，把正文推进下一步 inbox。
  registerAutoRecall(ctx, readCfg);
  registerAutoRemember(ctx, readCfg);
  registerExternalStamping(ctx, readCfg, { bumpIndexEpoch });
  registerSubagentGuard(ctx, readCfg);
  // 设置页：展示记忆 + 开关（依赖 webServer，缺失时静默降级）。
  registerSettingsApi(ctx, readCfg, toggle, { refresh: refreshToggle, afterToggle, afterExclusionsChanged });
}
