// base.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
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
import { homedir, tmpdir, hostname, networkInterfaces } from "node:os";
import { isIP } from "node:net";


export const name = "zcode-memory";

// cordis 依赖注入：未声明就访问 ctx.systemPrompt / ctx.tools / ctx.llm 会直接抛错。
export const inject = ["systemPrompt", "tools", "commands", "llm"];

// 不导出 Config：cordis 用 profile 里的原始 config，默认值在此兜底并做类型归一化。
export const DEFAULTS = {
  enabled: true,
  memoriesRoot: "~/.zcode/cli/memories",
  injectGlobal: false,
  // ZCode 有独立的 Current Date 段（Today's date is YYYY-MM-DD）。
  // DSH standard preset 自带 `dsh-time-context`：每个回合至少注入一条
  // `Time sampled while preparing turn N, step M: <ISO+offset+[ZONE]>` 的 user 快照，
  // 日期隐含其中（10 分钟刷新，跨天最多延迟一条快照）。所以默认关；没有该插件
  // （自组 preset / 老版本）时把它设 true 补回同形状的日期段。
  injectDate: false,
  injectProject: true,
  indexBudgetChars: 25000,
  // native 风格的**总额**预算：各目录索引仍各自受 indexBudgetChars 限制，但合计不超过
  // 这个数。默认 0 = 不限制（保持既有输出）；显式设置后才启用，超限会裁剪并打 WARNING。
  indexTotalBudgetChars: 0,
  // ZCode 的 MEMORY.md 索引上限（条目数）。默认 indexTruncateOrder=newest：超限时按各记忆
  // 文件 mtime 保留最新，不再「只加载前 200 行」（那会让最新条目永远掉出注入）。
  indexMaxLines: 200,
  // 索引超限时保留哪一段：newest = 按记忆文件 mtime 从新到旧保留（默认；索引是追加写的，
  // 「保留前 N 行」会让最新存的记忆永远掉出注入）；native = 保留前 N 行（zcode.cjs 的行为，
  // 与原生逐字符对齐，但会丢掉最新追加的条目）。
  indexTruncateOrder: "newest",
  // 外部只读根的来源名（设置页/查看器/注入标注用）。默认 "ZCode" 保持既有文案；
  // 不是 ZCode 的只读库（WorkBuddy、旧备份等）可改成对应名字。
  externalLabel: "ZCode",
  recallTopK: 3,
  recallBodyChars: 2500,
  recallTotalChars: 6000,
  // 新写入/自动抽取的记忆摘要（frontmatter description / 索引 hook）硬上限。默认 500 保持兼容；
  // 想控索引体积可设 80（中文约 60–80 字），写侧截断，读侧仍按 DESCRIPTION_MAX_CHARS 兜底。
  descriptionMaxChars: 500,
  // 召回门槛：默认按**相对匹配率**判定（字段分 / 命中 token 的理论上限），不再用绝对分。
  // minScore 保留为可选的绝对分下限（0 = 不启用），给需要硬过滤的场景用。
  minMatchRatio: 0.5,
  minScore: 0,
  // 当前 cwd 找不到项目记忆时，退回这个路径再找一次（DSH 主 workspace 与 ZCode 项目不同名时用）。
  // 解析只按精确哈希；找到后作为**只读次级 project scope** 常驻注入（本会话建出自己的
  // 项目目录后也不消失），写入永远只认 cwd。
  fallbackCwd: "",
  // 额外只读根：DSH 自己的记忆写 memoriesRoot；这里列出的根只读（如 ZCode 的
  // ~/.zcode/cli/memories）。每项可为字符串（跟随当前 cwd 精确哈希）或
  // { root, cwd }（额外读指定工作区的项目库）。写入永远不落进这些根。
  extraReadRoots: [],
  // 写入开关：默认开（对齐 ZCode 的主动记忆）；关掉即退回纯只读。
  writeEnabled: true,
  // 主动记忆提示：工具执行后若可能发现非显然事实，给模型追加一次记忆检查上下文。
  // v0.5 起默认关闭：它会在对话里留下 context 行；默认改由 autoExtract 在回合结束后
  // 用后台小模型直接整理记忆，行为与 ZCode 的 memoryExtractionScheduler 一致。
  autoRemember: false,
  // 自动抽取（对齐 ZCode memoryExtractionScheduler）：回合结束后用一次模型调用，
  // 只看本回合对话，把可长期复用的事实写入记忆。没有可存内容时返回空。
  autoExtract: true,
  // v0.11：24 → 48。原生按游标把 durable messages 全给抽取器，prompt 再让它看最近 ~N 条；
  // 24 条在工具密集的长回合里常常只覆盖到一半。窗口仍然连续，超出预算的部分由
  // buildTranscript 从尾部优先裁剪（不会跳项推进游标）。
  autoExtractMaxMessages: 48,
  autoExtractMaxChars: 24000,
  // 真 tool-calling 抽取里，工具结果回灌的累计预算（所有轮次共享）。
  // autoExtractMaxChars 管清单+对话；工具结果另算，否则 5 轮 × 6 次 read × 2500 字符
  // 会把请求撑到 60k（实测）。
  autoExtractToolChars: 6000,
  autoExtractMinUserWords: 3,
  autoExtractTimeoutMs: 60000,
  // 抽取不必用主模型：填了 provider+model 就用这条便宜路由；留空则沿用会话当前模型。
  autoExtractProvider: "",
  autoExtractModel: "",
  // 0 = 每个合格回合都抽（对齐 ZCode）；>0 则两次抽取之间至少间隔这么多毫秒，
  // 间隔期内的消息留到下一次一起抽（游标不动，不丢消息）。
  // 默认 5 分钟：原生是每回合都抽，但后台抽取在长会话里是笔持续支出；把「可存事实」
  // 攒到一个间隔里一次抽，token 明显下降。设 0 可回到原生行为。
  autoExtractMinIntervalMs: 300000,
  // 索引是否保留 `[标题](slug.md)` 链接。原生保留链接；插件早期默认去掉省约 23% 索引
  // token。promptStyle=native 时默认保留（逐字符对齐），仍可用本项显式关掉。
  keepIndexLinks: true,
  // 注入段风格：native = 复刻 ZCode 原生的 `# Memory` 文本 + `Contents of <MEMORY.md>` 索引块
  // （含原生裁剪与 WARNING 措辞）；plugin = 插件自己的中文提示（含 memory_read/recall 指引、
  // 各 scope 绝对目录、当天日期）。
  promptStyle: "native",
  // 注入通道：context = systemPrompt.context（动态 user 快照，MEMORY.md 变化只换尾部一条
  // 消息，system 前缀缓存不失效）；system = 旧行为（systemPrompt.section）。
  // 只在 DSH 提供 systemPrompt.context 时生效，缺失自动回退 section。
  promptChannel: "context",
  // 索引刷新时机：session = 按会话冻结（新会话 / compaction（surface.contentGeneration 变号）/
  // 本会话 memory_save|update|delete 成功后才重读）；change = 每次 MEMORY.md 变化就重读
  // （v1.2.1 及以前的行为）。冻结的收益来自「快照不再因索引微变重发」：实测 6 个会话里
  // 索引驱动的快照 28 次 → 每会话一次；autoExtract 回合末尾写库不再打断注入段。
  // 代价：会话内新抽取的记忆不进索引（正文仍可 memory_read/recall 到），下个会话/压缩后可见。
  indexRefresh: "session",
  // ZCode 的 workspaceIdentity：设置后用它（trim 后原文）代替 cwd 做项目目录哈希源，
  // 目录 slug 固定为 project（与 zcode.cjs 的 resolveProjectMemoryRoot 一致）。
  workspaceIdentity: "",
  // 抽取是否用「工具型记忆代理」：最多 N 轮，可 read/search/list/forget 后再给最终 writes。
  autoExtractToolAgent: true,
  // 抽取代理用「真 tool-calling」（ctx.llm.stream 带 tools + ctx.tools.execute 回灌结果），
  // 与 ZCode 一致：模型可在一轮里并行读多条记忆。不可用时自动退回旧的「单 JSON 动作」多轮。
  autoExtractNativeTools: true,
  autoExtractAgentRounds: 5,
  autoExtractMaxWrites: 5,
  // 自动召回（对齐 ZCode 的 semantic recall）：每次真人输入后，用一次轻量模型调用
  // 从索引清单里挑最多 5 条明确相关的记忆，把正文作为 `runtime-context/form=recall`
  // 消息推进下一步（next-step inbox）。这样模型不必自己想起来调 memory_recall。
  // 默认关：它是每回合一次额外的模型调用（+ 最多 totalChars 的正文），属于可选成本；
  // 想开启时在 profile 写 autoRecall: true，或直接在设置页打开。
  autoRecall: false,
  // 召回选择器用哪条模型路由；留空依次回退到 autoExtractProvider/Model、会话当前模型。
  autoRecallProvider: "",
  autoRecallModel: "",
  // 选择器模式：auto = 模型选择器（失败/超时回退关键词）；keyword = 只做本地关键词打分，
  // 不调模型、毫秒级返回。关键词模式牺牲精度换「赶得上下一步」——选择器要 1–3 秒，
  // 单步回答的回合常常等不到；想提高注入率（而不是召回精度）时用它。
  autoRecallSelector: "auto",
  // 单次最多注入几条正文（ZCode: 5）。
  autoRecallMaxFiles: 5,
  // 交给选择器的清单字符预算（0 = 不限）。清单每行含 type/scope 键/文件名/时间/description，
  // 107 条实测约 20k 字符；不设上限时 200 条最坏可达 60k，等于每轮一次十几 k token 的调用。
  autoRecallManifestChars: 16000,
  // 单条正文上限（ZCode: 4096 字节 / 200 行；这里按字符裁整行）。
  autoRecallPerFileChars: 4096,
  // 每个会话累计注入的召回正文字符预算（ZCode: 61,440）。
  autoRecallTotalChars: 61440,
  // 选择器调用超时；失败/超时按「本轮不召回」处理，不影响主回合。
  autoRecallTimeoutMs: 20000,
  // 太短的输入（“好”“继续”“yes”）不召回，省一次模型调用。
  autoRecallMinChars: 2,
  // 自定义 agent 的 persistent agent memory（ZCode: # Persistent Agent Memory，
  // user/project/local 三 scope）。默认关：它属于另一套记忆子系统，按 agent 开启。
  agentMemoryEnabled: false,
  agentMemoryScope: "", // user | project | local
  agentMemoryName: "", // 留空则用 session.header.agentPreset，再退回 unknown
  agentMemoryStorageRoot: "", // user scope 的根；留空 = ~/.zcode
  // 模型用 write/edit/apply_patch 直接写进记忆目录的 .md：执行成功后补
  // metadata.node_type 与 originSessionId（对齐 ZCode 的写入戳）。只补缺失字段。
  stampExternalWrites: true,
  // G7：cwd 自己还没有记忆目录时，是否向上回溯复用祖先工作区的记忆。默认关（对齐原生：
  // 只按 workspaceRoot 精确哈希）。开启后命中祖先目录时注入文本会标注来源。
  // fallbackCwd 始终按精确哈希解析（它是显式配置的工作区，不再向上回溯）。
  ancestorLookup: false,
  // 沙箱写授权范围：dirs = 只授当前会话真正会用到的 memory 目录（默认，对齐原生 cCt 只放行
  // 当前 memoryRoot）；root = 整个 memoriesRoot（v0.11 行为，方便模型直接编辑跨项目记忆）。
  // 收窄模式不建空项目目录，避免早期建目录破坏 fallbackCwd 解析。
  grantScope: "dirs",
};

export const WIN = process.platform === "win32";

// 路径比较键：Windows 大小写不敏感（沿用 toLowerCase），POSIX 保留大小写——
// 否则 /tmp/a 与 /tmp/A 这两个兄弟目录会被判成同一个，守卫误拒、补戳误写。
export const pathKey = (p) =>
  process.platform === "win32" || process.platform === "darwin" ? String(p).toLowerCase() : String(p);

// 目录包含判断：父键已带尾分隔符（盘根 D:\、POSIX /）时不能再拼 sep，否则永远判不中。
export const pathIsUnder = (child, parent) => {
  const c = String(child);
  const p = String(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
};

// 行尾：改写已有文件时沿用原 EOL。混合行尾按多数决定（纯 CRLF 归 CRLF，纯 LF 归 LF），
// 不能因为出现一个 \r\n 就把整篇归一成 CRLF。
export function detectEol(text) {
  const s = String(text || "");
  if (!s.includes("\r\n")) return "\n";
  const crlf = (s.match(/\r\n/g) || []).length;
  const lf = (s.match(/\n/g) || []).length - crlf;
  return crlf > lf ? "\r\n" : "\n";
}

export function toEol(text, eol) {
  const s = String(text == null ? "" : text);
  return eol === "\n" ? s : s.replace(/\r?\n/g, eol);
}

// 英文停用词：避免 how/is/on/my 之类的词参与打分。
export const STOP = new Set(
  (
    "the a an is are was were be been being of to in on at for with and or but not " +
    "how why what when where which who whom whose my your his her its our their " +
    "i you he she it we they do does did can could should would will shall may might must " +
    "have has had this that these those there here about into over under again then once " +
    "from by as if so than too very just also"
  ).split(/\s+/),
);

export const SEG = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter("zh", { granularity: "word" }) : null;

// 轻量同义词/别名扩展：只覆盖记忆里高频的本机领域词，权重低于原词，避免过度泛化。
export const SYNONYMS = {
  手机: ["安卓", "android", "adb", "usb"],
  安卓: ["android", "adb", "usb"],
  断: ["掉线", "超时", "timeout", "disconnect"],
  // 双字键：单字键在「判断/断网」这类复合词里会误扩，双字键只在该词真的出现时扩展。
  断网: ["掉线", "超时", "timeout", "disconnect"],
  // 单字键只在独立成词时扩展，所以「变慢/很卡/太慢」这些口语里单字被夹在汉字中间
  // 时扩不出来 —— 用双字键把它们补回来（v0.12 靠 includes 全命中，别在这里退化）。
  变慢: ["卡顿", "慢", "lag", "slow"],
  很慢: ["卡顿", "lag", "slow"],
  太慢: ["卡顿", "lag", "slow"],
  有点慢: ["卡顿", "lag"],
  很卡: ["卡顿", "lag"],
  太卡: ["卡顿", "lag"],
  有点卡: ["卡顿", "lag"],
  // 单字作为**扩展值**也会被子串匹配放大（「断」会命中「判断/诊断」）——不放单字值。
  掉线: ["超时", "timeout", "fastboot"],
  // 「卡」只作单字键（独立成词时扩展），不放单字扩展值：会命中「卡片/卡贴」。
  卡: ["卡顿", "lag", "性能"],
  卡顿: ["lag"],
  网络: ["代理", "proxy", "连不上"],
  代理: ["proxy", "网络", "2080"],
  慢: ["卡顿", "lag"],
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
  滚动: ["卡顿", "lag", "掉帧"],
  squares: ["方块", "乱码", "ascii", "方框"],
  laptop: ["笔记本", "笔电", "电脑"],
};

export function toPosInt(v, fallback) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// 本机主机名/地址判定：完整主机名或本机接口地址（含 LAN IP/IPv6）。
// 不能取 host 的第一段判断（`\\127.evil.com`、`\\localhost.evil.com` 会被误当本机）。
function isLocalHostName(h) {
  const raw = String(h || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/%.*$/, "");
  if (!raw) return false;
  let self = "";
  try {
    self = hostname().toLowerCase();
  } catch {
    self = "";
  }
  if (raw === "localhost" || (self && (raw === self || raw === self.split(".")[0]))) return true;
  if (!isIP(raw)) return false;
  const mapped = raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  if (raw === "::1" || mapped.startsWith("127.")) return true;
  try {
    // LAN IP/IPv6 也是本机身份的别名（SMB \loopback 到 admin share）。
    for (const list of Object.values(networkInterfaces())) {
      for (const it of list || []) {
        const a = String(it?.address || "")
          .toLowerCase()
          .replace(/%.*$/, "");
        if (a && (a === raw || a === mapped)) return true;
      }
    }
  } catch {
    /* 枚举失败：只按 loopback 判定 */
  }
  return false;
}

// UNC 管理共享（\\host\C$\...）：写守卫的兜底识别。即使 host 是未识别的别名
// （LAN IP/hostname 变体），关闭态/只读/子代理也必须拒绝，不能依赖 localHost 映射。
export function isUncAdminSharePath(p) {
  const s = String(p || "");
  return /^\\\\[^\\/]+\\[A-Za-z]\$([\\/]|$)/.test(s) || /^\\\\\?\\UNC\\[^\\/]+\\[A-Za-z]\$([\\/]|$)/i.test(s);
}

// Windows 本机 UNC 别名 → 盘符路径。写守卫按 realpath 归一，但 `\\localhost\C$\mem\x.md`
// 这类 UNC 不会被 realpath 变成 `C:\mem\x.md`，pathIsUnder 判不中 → 曾被当成"根外"放行。
// 只映射「本机名/loopback/LAN IP + 盘符共享（C$）」；其它 UNC 原样返回（网络共享本就不是本机记忆根）。
export function normalizeLocalUncPath(p) {
  let s = String(p || "");
  if (!WIN) return s;
  // \\?\UNC\host\share\... → \\host\share\...
  s = s.replace(/^\\\\\?\\UNC\\/i, "\\\\");
  // \\?\C:\... 只在后接盘符时剥离；\\?\Volume{...}/\\.\GLOBALROOT 是设备路径，
  // 剥掉前缀会被 resolve 误解析到 cwd 下。
  s = s.replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/i, "");
  // \\.\C:\... → C:\...
  s = s.replace(/^\\\\\.\\(?=[A-Za-z]:[\\/])/i, "");
  // \\localhost\C$\rest 或 \\localhost\C$/rest → C:\rest
  const m = /^\\\\([^\\/]+)\\([A-Za-z])\$(?:[\\/](.*))?$/i.exec(s);
  if (m && isLocalHostName(m[1])) return `${m[2].toUpperCase()}:\\${(m[3] || "").replace(/\//g, "\\")}`;
  return s;
}

// 安全截断：不能把 UTF-16 代理对切成孤立高位（写进 UTF-8 文件会变 U+FFFD）。
export function safeSliceChars(value, max) {
  let out = String(value ?? "").slice(0, Math.max(0, Math.floor(max)));
  if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
  return out;
}

// description 是索引行/召回结果的一行钩子，不是正文：写侧和读侧共用同一个上限，
// 否则模型存一条 20 万字符的 description 后，每次 read/recall 都会整段回灌上下文。
export const DESCRIPTION_MAX_CHARS = 500;
export function capDescription(value, max = DESCRIPTION_MAX_CHARS) {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  const limit = Number(max) > 0 ? Math.floor(Number(max)) : DESCRIPTION_MAX_CHARS;
  if (s.length <= limit) return { text: s, truncated: false };
  return { text: safeSliceChars(s, limit), truncated: true };
}

// 路径归一：resolve + 已存在时 realpath。Windows 8.3 短名（PROGRA~1）、junction 别名
// 与长名指向同一物理目录时，realpath 后字符串一致，normExtraReadRoots 的字符串去重
// 才能生效（否则同一库会被扫描两次、counts 翻倍）。不存在/无权限时退回 resolve。
export function canonicalPath(p) {
  let abs;
  try {
    abs = resolve(expandHome(normalizeLocalUncPath(String(p || "").trim())));
  } catch {
    return expandHome(String(p || "").trim());
  }
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

// 写守卫用的路径归一：已存在就 realpath；新建文件用 realpath(父目录)+basename。
// 候选路径与 roots 两边都走这个函数再比较，别名/junction/8.3 短名才不会绕过判定。
export function canonicalWritePath(p, cwd) {
  let full;
  try {
    full = resolve(cwd || process.cwd(), expandHome(normalizeLocalUncPath(String(p || ""))));
  } catch {
    return String(p || "");
  }
  try {
    return realpathSync.native(full);
  } catch {
    try {
      return join(realpathSync.native(dirname(full)), basename(full));
    } catch {
      return full;
    }
  }
}

// 额外只读根归一化：数组元素可以是字符串（跟随当前 cwd）或 { root, cwd, identity }。
// 单字符串只按分号/换行拆（Windows 合法路径可含逗号）；非法项静默丢弃。
// root 用 canonicalPath（读/扫同一物理库）；**cwd 保留 resolve 后的字面路径**——
// ZCode 按字面路径算项目哈希，realpath 别名会改变哈希源、让外部库静默失联。
// 去重 key 用 canonical cwd（别名同库仍判重）；与主根相等/互相包含的根直接丢弃：
// 它们是可写主根的一部分，保留只会让直写 guard 把主根写入误判成外部只读。
export function normExtraReadRoots(v, mainRoot) {
  const raw = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[;\n]/) : [];
  const out = [];
  const seen = new Set();
  const mainK = pathKey(mainRoot);
  const absRoot = (p) => {
    const s = String(p || "").trim();
    return s ? canonicalPath(s) : "";
  };
  const literal = (p) => {
    const s = String(p || "").trim();
    if (!s) return "";
    try {
      return resolve(expandHome(s));
    } catch {
      return expandHome(s);
    }
  };
  const addItem = (rootRaw, cwdRaw, identityRaw) => {
    const root = absRoot(rootRaw);
    if (!root) return;
    const rootK = pathKey(root);
    // 等于 / 位于主根内 / 包住主根：都不是“外部只读库”。
    if (pathIsUnder(rootK, mainK) || pathIsUnder(mainK, rootK)) return;
    const cwd = literal(cwdRaw);
    const identity = String(identityRaw || "").trim();
    const cwdK = cwd ? pathKey(normalizeCwd(canonicalPath(cwd))) : "";
    const key = `${rootK}\u0000${cwdK}\u0000${identity}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ root, cwd, identity });
  };
  for (const item of raw) {
    if (typeof item === "string") {
      addItem(item, "", "");
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      addItem(item.root, item.cwd, item.identity);
    }
  }
  return out;
}

// 配置归一化：YAML 里写 memoriesRoot: 会得到 null；写错类型不能每 step 抛 TypeError。
// 从**原始** config（未叠加 DEFAULTS）取显式布尔：null = profile 没写这一项。
// 不能拿 normCfg 之后的值判断「显式关闭」——DEFAULTS 里 autoRecall 本来就是 false。
export function explicitBool(value) {
  if (value === "false" || value === "0" || value === 0) return false;
  if (value === "true" || value === "1" || value === 1) return true;
  return typeof value === "boolean" ? value : null;
}

export function normCfg(config) {
  const c = { ...DEFAULTS, ...(config || {}) };
  if (typeof c.memoriesRoot !== "string" || !c.memoriesRoot.trim()) c.memoriesRoot = DEFAULTS.memoriesRoot;
  // YAML 里 enabled: "false" / 0 也要真的关闭，不能只认布尔 false。
  const toBool = (v, d) =>
    v === "false" || v === "0" || v === 0 ? false : v === "true" || v === "1" || v === 1 ? true : typeof v === "boolean" ? v : d;
  c.enabled = toBool(c.enabled, true);
  c.injectGlobal = toBool(c.injectGlobal, false);
  c.injectDate = toBool(c.injectDate, false);
  c.injectProject = toBool(c.injectProject, true);
  // 只有显式 0 / "0" 表示「不限制」；null / "" / 非数字回退默认，
  // 避免 YAML 写 `indexBudgetChars:` 空值把整份索引灌进 system prompt。
  const zeroish = (v) => v === 0 || v === "0";
  c.indexBudgetChars = zeroish(c.indexBudgetChars)
    ? 0
    : Number.isFinite(Number(c.indexBudgetChars)) && Number(c.indexBudgetChars) > 0
      ? Math.floor(Number(c.indexBudgetChars))
      : DEFAULTS.indexBudgetChars;
  // native 总额预算：0 = 不限制；空值/非数字回退默认（50k），避免 YAML 空值把上限关掉。
  c.indexTotalBudgetChars = zeroish(c.indexTotalBudgetChars)
    ? 0
    : Number.isFinite(Number(c.indexTotalBudgetChars)) && Number(c.indexTotalBudgetChars) > 0
      ? Math.floor(Number(c.indexTotalBudgetChars))
      : DEFAULTS.indexTotalBudgetChars;
  c.recallTopK = toPosInt(c.recallTopK, DEFAULTS.recallTopK);
  // 0 = 不按行数截断（与 indexBudgetChars 的 0 语义一致）；""/非数字回退默认
  // （`indexMaxLines:` 空值曾经等价于「不限」，会把整份索引灌进 prompt）。
  c.indexMaxLines = zeroish(c.indexMaxLines) ? 0 : toPosInt(c.indexMaxLines, DEFAULTS.indexMaxLines);
  c.indexTruncateOrder = String(c.indexTruncateOrder || "").trim().toLowerCase() === "native" ? "native" : "newest";
  c.externalLabel = String(c.externalLabel ?? "").trim() || DEFAULTS.externalLabel;
  c.recallBodyChars = toPosInt(c.recallBodyChars, DEFAULTS.recallBodyChars);
  c.recallTotalChars = toPosInt(c.recallTotalChars, DEFAULTS.recallTotalChars);
  c.descriptionMaxChars =
    Number.isFinite(Number(c.descriptionMaxChars)) && Number(c.descriptionMaxChars) > 0
      ? Math.floor(Number(c.descriptionMaxChars))
      : DEFAULTS.descriptionMaxChars;
  c.minScore = Number.isFinite(Number(c.minScore)) ? Number(c.minScore) : DEFAULTS.minScore;
  // 相对匹配率：0 关闭（只看绝对分），>1 允许（多字段命中时 ratio 会超过 1）。
  c.minMatchRatio = Number.isFinite(Number(c.minMatchRatio))
    ? Math.min(3, Math.max(0, Number(c.minMatchRatio)))
    : DEFAULTS.minMatchRatio;
  if (typeof c.fallbackCwd !== "string") c.fallbackCwd = DEFAULTS.fallbackCwd;
  // 主根先确定（normalizeRoot 与 extraReadRoots 的去重都依赖它）。
  // 同样走 canonicalPath：主根写成 8.3/junction 别名时，才能和 extraReadRoots 里的
  // 长名项判成同一目录。
  const mainRoot = canonicalPath(c.memoriesRoot);
  c.memoriesRoot = mainRoot;
  c.extraReadRoots = normExtraReadRoots(c.extraReadRoots, mainRoot);
  c.writeEnabled = toBool(c.writeEnabled, true);
  c.autoRemember = toBool(c.autoRemember, false);
  c.autoExtract = toBool(c.autoExtract, true);
  c.autoExtractMaxMessages = toPosInt(c.autoExtractMaxMessages, DEFAULTS.autoExtractMaxMessages);
  c.autoExtractMaxChars = toPosInt(c.autoExtractMaxChars, DEFAULTS.autoExtractMaxChars);
  c.autoExtractToolChars = toPosInt(c.autoExtractToolChars, DEFAULTS.autoExtractToolChars);
  c.autoExtractMinUserWords =
    Number(c.autoExtractMinUserWords) === 0 ? 0 : toPosInt(c.autoExtractMinUserWords, DEFAULTS.autoExtractMinUserWords);
  c.autoExtractTimeoutMs = toPosInt(c.autoExtractTimeoutMs, DEFAULTS.autoExtractTimeoutMs);
  c.autoExtractProvider = typeof c.autoExtractProvider === "string" ? c.autoExtractProvider.trim() : "";
  c.autoExtractModel = typeof c.autoExtractModel === "string" ? c.autoExtractModel.trim() : "";
  c.autoRecall = toBool(c.autoRecall, false);
  c.autoRecallProvider = typeof c.autoRecallProvider === "string" ? c.autoRecallProvider.trim() : "";
  c.autoRecallModel = typeof c.autoRecallModel === "string" ? c.autoRecallModel.trim() : "";
  // 只认 "keyword"；其余（含空值、大小写、"llm"）都回 "auto"（模型选择器 + 关键词兜底）。
  c.autoRecallSelector = String(c.autoRecallSelector ?? "").trim().toLowerCase() === "keyword" ? "keyword" : "auto";
  c.autoRecallMaxFiles = toPosInt(c.autoRecallMaxFiles, DEFAULTS.autoRecallMaxFiles);
  c.autoRecallManifestChars = zeroish(c.autoRecallManifestChars)
    ? 0
    : Number.isFinite(Number(c.autoRecallManifestChars)) && Number(c.autoRecallManifestChars) > 0
      ? Math.floor(Number(c.autoRecallManifestChars))
      : DEFAULTS.autoRecallManifestChars;
  // 0 = 不限制（与 indexBudgetChars 的 0 语义一致）；空值/非数字回退默认，
  // 避免 YAML 写 `autoRecallPerFileChars:` 空值把整条记忆灌进消息。
  c.autoRecallPerFileChars = zeroish(c.autoRecallPerFileChars)
    ? 0
    : Number.isFinite(Number(c.autoRecallPerFileChars)) && Number(c.autoRecallPerFileChars) > 0
      ? Math.floor(Number(c.autoRecallPerFileChars))
      : DEFAULTS.autoRecallPerFileChars;
  c.autoRecallTotalChars = zeroish(c.autoRecallTotalChars)
    ? 0
    : Number.isFinite(Number(c.autoRecallTotalChars)) && Number(c.autoRecallTotalChars) > 0
      ? Math.floor(Number(c.autoRecallTotalChars))
      : DEFAULTS.autoRecallTotalChars;
  c.autoRecallTimeoutMs = toPosInt(c.autoRecallTimeoutMs, DEFAULTS.autoRecallTimeoutMs);
  c.autoRecallMinChars = toPosInt(c.autoRecallMinChars, DEFAULTS.autoRecallMinChars);
  const interval = Number(c.autoExtractMinIntervalMs);
  c.autoExtractMinIntervalMs = Number.isFinite(interval) && interval >= 0 ? Math.floor(interval) : 0;
  c.keepIndexLinks = toBool(c.keepIndexLinks, true);
  c.promptStyle = String(c.promptStyle || "").toLowerCase() === "plugin" ? "plugin" : "native";
  c.promptChannel = String(c.promptChannel || "").toLowerCase() === "system" ? "system" : "context";
  // 冻结是默认：只有显式写 change 才回到「每次变化都重读」。空值/写错不静默改变默认。
  c.indexRefresh = String(c.indexRefresh || "").toLowerCase() === "change" ? "change" : "session";
  c.workspaceIdentity = typeof c.workspaceIdentity === "string" ? c.workspaceIdentity.trim() : "";
  c.autoExtractToolAgent = toBool(c.autoExtractToolAgent, true);
  c.autoExtractNativeTools = toBool(c.autoExtractNativeTools, true);
  c.autoExtractAgentRounds = toPosInt(c.autoExtractAgentRounds, DEFAULTS.autoExtractAgentRounds);
  c.autoExtractMaxWrites = toPosInt(c.autoExtractMaxWrites, DEFAULTS.autoExtractMaxWrites);
  c.agentMemoryEnabled = toBool(c.agentMemoryEnabled, false);
  const amScope = String(c.agentMemoryScope || "").toLowerCase();
  c.agentMemoryScope = ["user", "project", "local"].includes(amScope) ? amScope : "";
  c.agentMemoryName = typeof c.agentMemoryName === "string" ? c.agentMemoryName.trim() : "";
  c.agentMemoryStorageRoot = typeof c.agentMemoryStorageRoot === "string" ? c.agentMemoryStorageRoot.trim() : "";
  c.stampExternalWrites = toBool(c.stampExternalWrites, true);
  c.ancestorLookup = toBool(c.ancestorLookup, false);
  c.grantScope = String(c.grantScope || "").toLowerCase() === "root" ? "root" : "dirs";
  return c;
}

export function expandHome(p) {
  if (!p) return p;
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

// 与 ZCode 一致：sha256(cwd, utf8) 前 16 位。Windows 下路径小写 + 反斜杠；
// POSIX 保留原大小写（zcode.cjs 只在 win32 小写）。
// 根路径保留分隔符：C:\ 不能变成 c:，/ 不能变成空串。
export function normalizeCwd(cwd) {
  let p = String(cwd).trim();
  if (!p) return "";
  // 与原生一致：先 resolve（去掉 . / .. / 重复分隔符，相对路径转绝对）。
  try {
    p = resolve(p);
  } catch {
    /* 非法路径保留原样，交给 hash 处理 */
  }
  if (WIN) {
    p = p.replace(/\//g, "\\").toLowerCase();
    if (/^[a-z]:\\+$/.test(p)) return p.replace(/\\+$/, "\\");
    // UNC 根（\\srv\share / \\srv\share\）：win32.resolve 返回带尾反斜杠，原生直接哈希不去尾，
    // 这里必须原样返回，否则 sha256 与原生不一致（旧正则没容忍尾 \，是死分支）。
    if (/^\\\\[^\\]+\\[^\\]+\\*$/.test(p)) return p;
    return p.replace(/\\+$/, "");
  }
  p = p.replace(/\/+$/, "");
  return p || "/";
}

// 与 zcode.cjs 的 resolveProjectMemoryRoot 一致：哈希源是 workspaceIdentity.trim()，
// 没设置时才是（win32 小写后的）路径。identity 存在时目录 slug 固定为 project。
export function projectHash(cwd, identity) {
  const id = String(identity || "").trim();
  return createHash("sha256").update(id || normalizeCwd(cwd), "utf8").digest("hex").slice(0, 16);
}

// 读文本：UTF-8 严格解码失败时退回 GBK（ZCode/WorkBuddy 可能写 GBK），并剥 BOM。
// 读取上限兜底异常大文件（误放的日志/二进制）：记忆正文本身有 6000 字上限、索引 25k，
// 8MB 只会命中真正的异常文件；截断时尽量切在 UTF-8 字符边界并标注。
export const READ_TEXT_MAX_BYTES = 8 * 1024 * 1024;

export function readText(file) {
  let buf;
  let truncated = false;
  try {
    // lstat：拒绝 symlink 本身，别顺着链接读出记忆根外的内容（与 walkMd/写侧口径一致）。
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return "";
    const len = Math.min(st.size, READ_TEXT_MAX_BYTES);
    truncated = st.size > READ_TEXT_MAX_BYTES;
    if (!len) return "";
    const fd = openSync(file, "r");
    try {
      buf = Buffer.allocUnsafe(len);
      // readSync 不保证一次读满（大文件/慢盘）；循环到 len 或 EOF。
      let off = 0;
      while (off < len) {
        const n = readSync(fd, buf, off, len - off, off);
        if (!n) break;
        off += n;
      }
      buf = buf.subarray(0, off);
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
  if (!buf.length) return "";
  // UTF-16（带 BOM 或无 BOM 的 BE）不是记忆文本：按 GBK 回退会解成乱码塞进 system prompt。
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) return "";
  if (buf.length >= 2 && buf[0] === 0x00) return "";
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3);
  // NUL 字节说明是二进制（或漏了 BOM 的 UTF-16）：不当记忆处理。
  if (buf.includes(0)) return "";
  const strictUtf8 = (b) => new TextDecoder("utf-8", { fatal: true }).decode(b);
  let text = null;
  try {
    text = strictUtf8(buf);
  } catch {
    if (truncated) {
      // 截断可能切在多字节字符中间：最多回退 4 字节再试严格解码。
      for (let cut = 1; cut <= 4 && cut < buf.length; cut++) {
        try {
          text = strictUtf8(buf.subarray(0, buf.length - cut));
          break;
        } catch {
          /* 继续回退 */
        }
      }
    }
    if (text == null) {
      try {
        text = new TextDecoder("gbk").decode(buf);
      } catch {
        text = Buffer.from(buf).toString("utf8");
      }
    }
  }
  return truncated ? `${text}\n…（文件超过 ${READ_TEXT_MAX_BYTES} 字节，已截断）` : text;
}

// 目录存在且本身不是 symlink/junction：与设置页的口径一致。
// walkMd 只跳过遍历到的 symlink 项，根目录是链接时它仍会跟随——注入/读取必须先拒绝，
// 否则模型能读到设置页/查看器完全不展示的内容（审计不对称）。
export function isPlainDir(p) {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

// 目录链（base 到 dir 的每一级）都必须是真实目录：任一级是 symlink/junction 都拒绝。
// 读侧（注入/read/list/status/设置页/查看器）共用同一判定，避免“工具能读、页面不显示”。
export function isRealDirChain(base, dir) {
  const b = resolve(base);
  const d = resolve(dir);
  if (!pathIsUnder(d, b)) return false;
  let cur = b;
  if (!isPlainDir(cur)) return false;
  for (const seg of d.slice(b.length).split(sep).filter(Boolean)) {
    cur = join(cur, seg);
    if (!isPlainDir(cur)) return false;
  }
  return true;
}

// ZCode 目录名 = <项目名 slug>-<hash16>；hash 唯一，按后缀匹配，不依赖前缀
// （D:\myproj 会是 myproj-<hash>，不是 zcode-<hash>）。
export function findDirByHash(projectsRoot, hash) {
  let names = [];
  try {
    names = readdirSync(projectsRoot);
  } catch {
    return null;
  }
  // 遍历**所有** -hash 候选：首个候选是链接/缺 memory 时不能直接放弃，
  // 否则 memory_save 分叉出的新目录会让工具侧永远读不到。
  for (const n of names) {
    if (!n.endsWith("-" + hash)) continue;
    const dir = join(projectsRoot, n, "memory");
    if (isRealDirChain(projectsRoot, dir)) return dir;
  }
  return null;
}

// 从 cwd 向上找最近的、磁盘上存在的项目记忆目录。identity 只作用于当前 cwd 这一层：
// 祖先目录不是同一个 workspace identity，仍按路径哈希找。
// G7：返回命中来源（exact=当前 cwd 自己的目录；否则是祖先 anchor），注入时据此标注，
// 避免把别的项目的记忆当成本项目事实。ancestorLookup=false 时只认精确哈希（对齐原生）。
export function findProjectDirInfo(base, cwd, identity, ancestorLookup = true) {
  const origin = String(cwd || "").trim();
  let cur = origin;
  let id = String(identity || "").trim();
  const seen = new Set();
  const projectsRoot = join(base, "projects");
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const dir = findDirByHash(projectsRoot, projectHash(cur, id));
    if (dir) return { dir, anchor: cur, exact: cur === origin };
    if (!ancestorLookup) return null;
    id = "";
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

export function findProjectDir(base, cwd, identity) {
  // 默认与全局默认一致（精确哈希）：这个包装只给「明确要旧行为」的调用点用。
  return findProjectDirInfo(base, cwd, identity, false)?.dir || null;
}

// 读作用域：主根（memoriesRoot）原有注入规则 + extraReadRoots 的只读来源。
// 外部根只按精确哈希取项目库（不做祖先回溯），可选用配置里的 cwd 再取一个；
// 写入路径不经这里（见 scopesStrict）——外部根永远是只读。
export function readScopes(cfg, cwd) {
  const base = expandHome(cfg.memoriesRoot);
  const out = [];
  const seen = new Set();
  const push = (entry) => {
    const k = pathKey(entry.dir);
    if (seen.has(k)) return;
    seen.add(k);
    out.push(entry);
  };
  if (cfg.injectGlobal) {
    const g = join(base, "global", "memory");
    if (isRealDirChain(base, g)) push({ scope: "global", dir: g });
  }
  if (cfg.injectProject) {
    const lookup = cfg.ancestorLookup === true;
    const info = cwd ? findProjectDirInfo(base, cwd, cfg.workspaceIdentity, lookup) : null;
    if (info) push({ scope: "project", dir: info.dir, anchor: info.anchor, exact: info.exact, fallback: false });
    if (cfg.fallbackCwd) {
      // fallbackCwd 是显式配置的回退工作区：只按精确哈希，不再向上回溯。
      // P2-2：它作为**只读次级 project scope** 常驻，而不是「精确目录不存在时才用」——
      // 否则子会话 memory_save 建出自己的目录后，父工作区的记忆会从注入/read/recall 里
      // 整段消失（数据没丢，但用户会以为丢了）。写入仍只认 cwd（见 scopesStrict /
      // projectWriteDirPath），fallback 永远不会成为写目标。
      const fb = findProjectDirInfo(base, cfg.fallbackCwd, cfg.workspaceIdentity, false);
      if (fb && (!info || pathKey(fb.dir) !== pathKey(info.dir))) {
        push({ scope: "project", dir: fb.dir, anchor: fb.anchor, exact: false, fallback: true });
      }
    }
  }
  // 额外只读根：不建目录、不参与写；只按精确哈希解析，避免把别的项目记忆当本项目事实。
  for (const ex of cfg.extraReadRoots || []) {
    const exBase = expandHome(ex.root);
    if (!exBase) continue;
    if (cfg.injectProject) {
      const lookups = [];
      if (cwd) lookups.push(cwd);
      if (ex.cwd && pathKey(ex.cwd) !== pathKey(cwd || "")) lookups.push(ex.cwd);
      for (const c of lookups) {
        // 外部根默认按路径哈希（identity 为空），不继承主根的 workspaceIdentity——
        // 否则主根配了 identity 后，ZCode 侧按路径建的库会整段静默失效。
        const info = findProjectDirInfo(exBase, c, ex.identity || "", false);
        if (info) {
          push({
            scope: "project",
            dir: info.dir,
            anchor: info.anchor,
            exact: info.exact,
            fallback: false,
            external: true,
            root: exBase,
          });
        }
      }
    }
    if (cfg.injectGlobal) {
      const g = join(exBase, "global", "memory");
      if (isRealDirChain(exBase, g)) push({ scope: "global", dir: g, external: true, root: exBase });
    }
  }
  return out;
}

export function scopes(_root, cwd, cfg) {
  return readScopes(cfg, cwd);
}

// 写操作用的目录解析：项目目录只认当前 cwd，绝不用 fallbackCwd。
// fallback 只用于"读得到"，写进去等于把记忆塞进别的项目。
export function scopesStrict(root, cwd, cfg) {
  const base = expandHome(cfg.memoriesRoot);
  const out = [];
  if (cfg.injectGlobal) {
    const g = join(base, "global", "memory");
    if (isRealDirChain(base, g)) out.push({ scope: "global", dir: g });
  }
  if (cfg.injectProject) {
    // 与写路径一致：回溯默认关；开启时才允许把祖先目录当可写项目根。
    const p = cwd ? findProjectDirInfo(base, cwd, cfg.workspaceIdentity, cfg.ancestorLookup === true) : null;
    if (p) out.push({ scope: "project", dir: p.dir, anchor: p.anchor, exact: p.exact });
  }
  return out;
}

// ===================== 敏感路径守卫（对齐 zcode.cjs） =====================
// 原生只允许「Write/Edit 到记忆根内、且路径不含敏感段」的写入走记忆专用放行规则；
// 命中 .git/hooks/node_modules/.zcode/skills 等目录的写入会退回普通权限判定。
// 复刻：T5a 归一化（小写 → 去 bidi/零宽/ufeff → 取冒号前 → 去尾部 [. ]+）、
// x5a 按 [\\/]+ 分段、k5a 集合。比原生的字符类多收一个 U+200B（ZWSP）：
// 原生漏掉它，而 `skills\u200b` 与 `skills` 在多数文件系统里是不同目录名，属于同一类绕过。
export const SENSITIVE_MEMORY_SEGMENTS = new Set([
  ".git",
  "hooks",
  ".husky",
  ".githooks",
  "node_modules",
  ".vscode",
  ".idea",
  "head",
  "config",
  "objects",
  "refs",
  ".claude",
  ".zcode",
  "skills",
  "commands",
  "agents",
  ".cargo",
  ".devcontainer",
  ".yarn",
  ".mvn",
]);

// zcode.cjs normalizeSensitiveSegment（T5a）。
export function normalizeSensitiveSegment(segment) {
  return String(segment)
    .toLowerCase()
    .replace(/[\u200b-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu, "")
    .split(":", 1)[0]
    .replace(/[. ]+$/u, "");
}

// 命中的归一化敏感段；未命中返回 ""。
export function sensitiveMemorySegment(rel) {
  for (const seg of String(rel ?? "").split(/[\\/]+/u)) {
    const n = normalizeSensitiveSegment(seg);
    if (SENSITIVE_MEMORY_SEGMENTS.has(n)) return n;
  }
  return "";
}

// zcode.cjs isContainedRelativePath（V6o）+ x5a：非空、不出根、非绝对路径、无敏感段。
export function isSafeMemoryPath(rel) {
  const r = String(rel ?? "");
  if (!r || r === "..") return false;
  if (r.startsWith("../") || r.startsWith("..\\")) return false;
  if (isAbsolute(r)) return false;
  return !sensitiveMemorySegment(r);
}

// 目录内相对路径（统一 /，与索引行一致）。
export function relInDir(dir, file) {
  return relative(dir, file).replace(/\\/g, "/");
}

// 中文没有空格分词：用「英文词数」与「CJK 字数/2」取较大值，近似 ZCode 的 3 词门槛。
export function proseScore(text) {
  const s = String(text || "").trim();
  if (!s) return 0;
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const words = s
    .replace(/[\u4e00-\u9fff]/g, " ")
    .split(/\s+/)
    .filter(Boolean).length;
  return Math.max(words, Math.ceil(cjk / 2));
}

// 子代理不碰项目记忆：ZCode 原生给 subagent 的 context 不带项目记忆，写入也只由主代理做。
// 抽取已按此跳过；注入段与 memory_save/update/delete 也必须拦住，否则委派过程会被写成本项目的事实。
export function isSubagentSession(session) {
  const h = session?.header;
  if (!h) return false;
  return h.origin === "subagent" || (Number(h.delegationDepth) || 0) > 0;
}

// 补戳只做 UTF-8 无 BOM 的文件：readText 会把 GBK/BOM 转成 UTF-8，原子写回等于整文件重编码，
// 可能破坏 ZCode/WorkBuddy 写下的原始字节。读不出来就跳过。
export function readUtf8Strict(file) {
  let buf;
  try {
    buf = readFileSync(file);
  } catch {
    return null;
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return null;
  // 无 BOM 的 UTF-16LE 里 ASCII 字节（含 NUL）也是合法 UTF-8：按 NUL 直接拒绝，
  // 否则重写成语义损坏的乱码。
  if (buf.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

export const sessionLogs = new WeakMap();
// apply() 时缓存当前 profile 的状态文件路径：sessionLog 建状态时要用它读持久化游标，
// 而 session 对象本身不带 memoriesRoot 配置。
// runtimeState.fileHint：apply() 时缓存当前 profile 的状态文件路径。用容器而非常量，
// 是因为拆分模块后 apply（index.js）不能再给导入绑定赋值。
export const runtimeState = { fileHint: "" };

export function debugLog(...args) {
  if (!process.env.ZCODE_MEMORY_DEBUG) return;
  try {
    console.error("[zcode-memory]", ...args);
  } catch {
    /* noop */
  }
}

// createdAt 可能是毫秒数（DSH header 原生）或 ISO 字符串（会话恢复/测试）；统一成 ms。
export function sessionCreatedMs(raw) {
  const v = typeof raw === "string" ? Date.parse(raw) : Number(raw);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

export function readPersistedCursor(session) {
  const sid = String(session?.header?.id ?? session?.header?.sessionId ?? "");
  // createdAt 是会话身份的一部分：同一 id 被重用（测试/极端重建）而 seq 从头开始时，
  // 旧的游标会整段跳过新消息。只有 createdAt 对得上才采用。
  const createdAt = sessionCreatedMs(session?.header?.createdAt);
  if (!sid || !createdAt || !runtimeState.fileHint) return 0;
  try {
    const j = JSON.parse(readFileSync(runtimeState.fileHint, "utf8"));
    const rec = j?.cursorBySession?.[sid];
    const v = Number(rec && typeof rec === "object" ? rec.seq : 0);
    return rec?.createdAt === createdAt && v > 0 ? v : 0;
  } catch {
    return 0;
  }
}
