# 配置与对齐度

> 本文件由 README 拆分而来；命令/工具/机制的精简说明见 [README](../README.md)。

## 成本与取舍

- **自动抽取**：默认 `autoExtractMinIntervalMs: 300000`（5 分钟合并），通常一次模型调用；真工具路径最多 5 轮，`replace` 另追一次精修。更省：`autoExtractToolAgent:false`（单次 JSON）、`autoExtractMaxChars`/`autoExtractToolChars` 调小、`autoExtractProvider`/`autoExtractModel` 指到便宜路由、或 `autoExtract:false` 完全关闭。
- **自动召回**：每轮一次选择器调用，清单默认 ≤16k 字符，**成本几乎全在清单输入**（输出只有 10–30 token 行号）。更省：`autoRecallSelector:"keyword"`（完全跳过模型，代价是只认字面/同义词命中）、便宜路由、调小 `autoRecallManifestChars`/`autoRecallMaxFiles`/`autoRecallPerFileChars`、或只在需要时于设置页打开。
- **索引注入**：默认按会话冻结（`indexRefresh:"session"`），只有新会话/compaction/本会话写记忆才重发快照；`indexRefresh:"change"` 更实时但会反复重发 prompt 前缀。
- **取舍原则**：抽取追求「少而准」（合并窗口 + 去重 + 只写事实），召回追求「低频高精度」（默认 LLM 选择器）；要的是「每轮都试着召回」而不是精度时，选 `keyword`。

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关（profile 配置）。设为 `false` 时设置页可打开但开关置灰、显示原因；设置页的开关另存于 `<memoriesRoot>/_settings.json`，见「设置页」 |
| `memoriesRoot` | `~/.zcode/cli/memories` | ZCode 记忆根目录 |
| `injectProject` | `true` | 注入项目索引 |
| `indexBudgetChars` | `25000` | 索引字符上限；默认值就是 ZCode 的 25,000，不配置时与原生逐字符一致；**0 = 不限制**。`native` 下是**每个 MEMORY.md 各自**的上限，`plugin` 下是**跨 scope 的总预算**，agent memory 的 `## MEMORY.md` 另算一份 |
| `indexTotalBudgetChars` | `0` | `native` 风格的索引**总额**上限：各目录仍各自受 `indexBudgetChars` 限制，但合计不超过此值。默认 `0` = 不限制（既有输出逐字节不变）；显式设置后按「主根项目→主根 global→外部项目→外部 global」优先级注入，超限会裁剪并打 WARNING |
| `recallTopK` | `3` | 默认返回条数（上限 10） |
| `recallBodyChars` | `2500` | 单条正文上限，按命中位置取窗口（v0.12.0 及更早为 4000） |
| `recallTotalChars` | `6000` | 一次 recall 的总字符上限（v0.12.0 及更早为 10000） |
| `descriptionMaxChars` | `500` | 新写入记忆的 `description` / 索引 hook 硬上限（字符）。默认 500 兼容旧行为；控索引体积可设 80（建议模型写 60–80 字）。`memory_save`/`memory_update` 写侧、自动抽取与替换精修都按此截断；读侧仍以 `DESCRIPTION_MAX_CHARS=500` 兜底。 |
| `minMatchRatio` | `0.5` | 召回门槛：**字段覆盖率** = 字段分 /（5 × 命中 token 权重和），分母只数命中的 token。单字段命中恒为 0.6（正文/描述）、0.8（标题）、1.0（名称），所以默认 0.5 等价于「至少一个字段命中」，「两字词只命中标题」不再被误杀；想只保留标题/名称命中就调到 0.61 以上。字段权重或分词权重调整不需要重算。`0` = 关闭 |
| `minScore` | `0` | 绝对分下限（可选硬过滤）；`0` = 不启用，只按 `minMatchRatio` 判定。v0.12.0 及更早是 `3` 的绝对阈值 |
| `fallbackCwd` | `""` | 当前 cwd 找不到项目记忆时，读取退回此路径（**精确哈希**，不再向上回溯）；注入时会标注「fallback 工作区」。v0.12 起它是**只读次级项目 scope**：本会话建出自己的项目目录后仍常驻注入/read/recall，写入永远只认 cwd |
| `extraReadRoots` | `[]` | 额外**只读**记忆根（如 ZCode 的 `~/.zcode/cli/memories`）。每项是字符串（跟随当前 cwd 精确哈希）或 `{ root, cwd, identity }`（再加一个指定工作区的项目库；`identity` 默认空＝按路径哈希，不继承主根 `workspaceIdentity`）。**root 做 realpath 归一**（8.3 短名/junction 别名判成同一目录），**cwd 保留字面路径**去算哈希（ZCode 就是按字面路径哈希，别名工作区不会失联）；只按精确哈希解析、不回溯祖先、不建目录；重复项去重，**与主根相等或互相包含的根直接丢弃**（它们本来就是可写主根的一部分）。目录链（`projects/<name>`、`memory`）任一级是 symlink/junction 都会在**读、写、设置页、查看器**一致拒绝。这些根参与注入/`memory_recall`/`memory_read`/`memory_list`/`memory_status`/自动召回清单 与设置页展示（条目标 `readOnly:true`、`workspaceId` 带 `ex:` 前缀），但 `memory_save/update/delete`、自动抽取与 `memory_reindex` **永不写入**这些根；`write/edit/apply_patch` 直写也会被 pre-execute 拒绝（候选路径与根都按 realpath 比较，别名绕不过去；主根写入优先放行）。同名同内容的跨根镜像在 `memory_recall`/`memory_read`/自动召回清单里只返回一份（优先可写主根）。`plugin` 风格的跨 scope 预算顺序是主根项目→主根 global→外部项目→外部 global，预算耗尽会打 WARNING。适合「DSH 自己单独存记忆、只读 ZCode 记忆」的布局 |
| `externalLabel` | `"ZCode"` | 外部只读根的来源名：设置页工作区名、查看器、native/plugin 注入标注都用它（默认保持既有 "ZCode" 文案）。只读库不是 ZCode（WorkBuddy、旧备份等）时改成对应名字；多个外部根时设置页显示名还会带根短标识（tag），同名工作区可区分 |
| `writeEnabled` | `true` | 写入总开关；关掉即纯只读：`memory_*` 拒绝，`write/edit/apply_patch` 直写记忆目录（含 agent-memory）也会被 pre-execute 拒绝，native 提示换成只读版 |
| `autoExtract` | `true` | 回合结束后台自动抽取（对齐 ZCode，默认开）；至少一次 `ctx.llm` 调用（真工具路径最多 `autoExtractAgentRounds` 轮），关掉即只靠模型主动 `memory_save` |
| `autoExtractMaxMessages` | `48` | 抽取时每个窗口最多带上的最近消息数（v0.11 由 24 提到 48）。v0.12 起窗口按游标**连续前缀**切分，超预算的消息不会被省略，而是留给同一 idle 内的续抽窗口（最多 12 窗 / 300 秒） |
| `autoExtractMaxChars` | `24000` | 抽取时清单 + 对话正文的字符上限（整个 user prompt 的主体；工具回灌另算） |
| `autoExtractToolChars` | `6000` | 真工具路径下工具结果回灌的**累计**预算（跨轮共享，单条另限 2500）；超出部分变成“预算已用尽”占位（v0.12.0 及更早为 12000） |
| `autoExtractMinUserWords` | `3` | 用户文本少于这个“词数”（中文按字数/2 估算）就不抽取 |
| `autoExtractTimeoutMs` | `60000` | 单次抽取模型调用超时 |
| `autoExtractProvider` | `""` | 抽取用的 provider；与 `autoExtractModel` 同时填才生效，留空沿用会话模型 |
| `autoExtractModel` | `""` | 抽取用的 model；可填便宜/免费路由压成本 |
| `autoExtractMinIntervalMs` | `300000` | 两次抽取最小间隔；默认 5 分钟一次，间隔内的回合跳过（`lastSkipReason: "interval"`，**跳过不是出错**）并把消息留到下次一起抽（游标不动）。`0`＝每个合格回合都抽（ZCode 原生行为）。失败重试不受该间隔限制 |
| `autoRemember` | `false` | 旧版工具后提示；默认关。开启后也只渲染为 context 行 |
| `indexMaxLines` | `200` | MEMORY.md 最多注入多少个**索引条目（链接行）**；默认值就是 ZCode 的 200，**0 = 不限**。`newest` 模式下标题/空行等结构行不占配额（松散列表不会把条目挤掉）；`native` 模式按原生总行数口径。超出会带 WARNING，但索引**全是**结构行（无链接可裁）时整段保留、不打 WARNING |
| `indexTruncateOrder` | `"newest"` | 索引超限时保留哪一段。`newest`＝按各记忆文件的 **mtime 从新到旧**选行，再按原顺序输出（索引是追加写的，最新存的记忆不会掉出注入）；`native`＝保留前 N 行（zcode.cjs 行为，逐字符对齐，但会丢掉最新条目） |
| `keepIndexLinks` | `true` | 索引是否保留 `[标题](slug.md)` 链接（原生保留）。`false` 省约 20–23% token，`promptStyle=native` 下会与原生格式不同 |
| `promptStyle` | `"native"` | `native`＝逐字符复刻 zcode.cjs 的 Memory 段与索引渲染（含原生 WARNING）；`plugin`＝插件中文提示（memory_read/recall 指引、绝对目录、当天日期、跨 scope 预算） |
| `promptChannel` | `"context"` | 注入通道：`context`＝`systemPrompt.context` 动态 user 快照（索引变化不打断 system 前缀缓存）；`system`＝旧的 `systemPrompt.section`。没有 `context()` 的 DSH 版本自动回退 `section` |
| `indexRefresh` | `"session"` | 索引刷新时机。`session`＝**按会话冻结**：新会话、compaction（`session.surface.contentGeneration` 变号）、本会话 `memory_save/update/delete/reindex` 成功、以及模型用 `write`/`edit`/`apply_patch` 直写记忆根内的 `.md` 后重读；autoExtract 回合末尾写库与外部进程改文件**不**重发快照。收益口径：实测因记忆段单独变化触发的重发 19 次（剔除已停用的灵枢后占当前配置下 84 次重发的 22.6%）。代价：会话内后台新抽取的条目不进索引（正文仍可 `memory_read`/`memory_recall`），下个会话或压缩后可见。`change`＝v1.2.1 及以前的行为，文件一变就重发。没有 `session.header.id` 时不冻结 |
| `injectGlobal` | `false` | 是否注入/写入 `memories/global`（插件私有扩展；ZCode 原生没有 global 层）。关闭时 `scope:"global"` 的写入会被拒绝，避免写进读不到的黑洞。v0.12 起 native 风格在 `true` 时也注入 global 索引（带 `scope="global"` 标注） |
| `injectDate` | `false` | native 风格额外注入独立 `Current Date` 段（`Today's date is YYYY-MM-DD.`）。默认关：DSH standard preset 的 `dsh-time-context` 每回合已注入带日期的时间快照；自组 preset/老版本没有它时设 `true` |
| `workspaceIdentity` | `""` | ZCode 的 workspaceIdentity：设置后用它（trim 原文）作为项目目录哈希源，slug 固定 `project`；不设则按路径 |
| `autoExtractToolAgent` | `true` | 抽取用多轮工具型记忆代理（list/search/read/forget）；`false` 为单次 JSON，上限 autoExtractMaxWrites（默认 5 条） |
| `autoExtractNativeTools` | `true` | 抽取用真 tool-calling（声明 `memory_list/recall/read`，结果经 `ctx.tools.execute` 回灌）；工具被 preset 裁剪或路由不支持 tools 时设 `false` 退回「单 JSON 动作」多轮 |
| `autoExtractAgentRounds` | `5` | 抽取代理最多轮数（1–8；真工具路径至少 2 轮——第一轮调工具、最后一轮交最终 JSON，配置 1 会被提升到 2）；信息足够会在第一轮直接给最终 writes |
| `autoExtractMaxWrites` | `5` | 最终一次最多接受的写入条数 |
| `autoRecall` | `false` | ZCode 式自动召回总开关（v1.4.0）。每轮真人输入后一次轻量选择器（最多 5 条）+ 正文注入；默认关，因为它是每回合一次额外模型调用。可只在设置页打开，或 profile 设 `true` |
| `autoRecallProvider` | `""` | 选择器 provider；与 `autoRecallModel` 同时填才生效，留空回退 `autoExtractProvider/Model`，再回退会话当前模型 |
| `autoRecallModel` | `""` | 选择器 model；建议填便宜/快路由。模型不可用时自动退回本地关键词打分 |
| `autoRecallSelector` | `"auto"` | 选择器模式（v1.5.0）：`auto`＝模型选择器（失败/超时回退关键词）；`keyword`＝只做本地关键词打分，**不调模型、毫秒级返回**。选择器通常要 1–3 秒，单步回答的回合经常等不到注入；想提高注入率（而不是语义精度）时用它 |
| `autoRecallMaxFiles` | `5` | 单轮最多注入几条正文（对齐 ZCode） |
| `autoRecallManifestChars` | `16000` | 交给选择器的清单字符预算（`0` = 不限）。107 条实测约 20k 字符；默认 16k 只把最新能装下的条目交给选择器，更老的条目本轮不参与（关键词兜底同样只用这份清单）。过小、一行都装不下时仍保留最新一条，不会把功能静默关死 |
| `autoRecallPerFileChars` | `4096` | 单条正文上限，按整行裁切；`0` = 不限制 |
| `autoRecallTotalChars` | `61440` | 单会话累计注入预算（对齐 ZCode 的 61,440）；`0` = 不限制。预算耗尽后本会话不再自动召回 |
| `autoRecallTimeoutMs` | `20000` | 选择器超时；超时/失败按「本轮不召回」处理（有本地关键词兜底） |
| `autoRecallMinChars` | `2` | 输入短于这个长度不召回（跳过“好”“继续”“yes”这类） |
| `agentMemoryEnabled` | `false` | 开启 ZCode 的 persistent agent memory（第二套记忆子系统，独立于 MEMORY.md） |
| `agentMemoryScope` | `""` | `user` / `project` / `local`；目录规则与 zcode.cjs 一致 |
| `agentMemoryName` | `""` | agent 名；留空用 `session.header.agentPreset`（`standard` 不算，避免给所有普通会话注入） |
| `agentMemoryStorageRoot` | `""` | user scope 的根；留空 `~/.zcode` |
| `stampExternalWrites` | `true` | 模型直接 Write/Edit 记忆文件时补 `node_type` / `originSessionId`；关掉则只由 `memory_save` 保证戳。v0.12 起支持单行 flow-map frontmatter（`metadata: {type: user}`）——展开成块式后补戳；嵌套/多行 flow 仍跳过 |
| `ancestorLookup` | `false` | cwd 自己还没有记忆目录时，是否向上回溯复用祖先工作区记忆。默认关＝只按 workspaceRoot 精确哈希（对齐原生）；开启后命中祖先目录会在注入文本里标注来源 |
| `grantScope` | `"dirs"` | 沙箱写授权范围：`dirs`＝只授当前项目/global/agent memory 目录（默认，对齐原生）；`root`＝整个 memoriesRoot（v0.11 行为，便于模型直接编辑跨项目记忆） |

profile 配置示例：

```yaml
- id: zcode-memory
  config:
    fallbackCwd: D:/zcode文件
    recallTopK: 5
```

设置页偏好另存于 `<memoriesRoot>/_settings.json`（不属于 profile 配置）：布尔开关 `enabled` / `autoRecall`，以及不读取、不写入记忆的 Agent 预设 id 数组 `excludedAgentPresets`。该名单只在 DSH 会话里按 Agent 预设生效；MCP stdio 没有预设上下文，不会应用它。

## 与 ZCode 原生对齐度

| 项 | 原生 | 本插件 |
|---|---|---|
| 存储布局 | `memories/projects/<slug>-<sha256(workspaceIdentity \|\| 路径)[:16]>/memory/`（Windows 下路径先小写）；slug 默认 basename，有 workspaceIdentity 时为 `project`；无 global 层 | 读同一布局；按 `*-<hash>` 后缀定位。v0.12 起默认只按 workspaceRoot 精确哈希（对齐原生 `Oqe`）；`ancestorLookup:true` 才从子目录向上回溯（注入文本标注来源）。配置 `workspaceIdentity` 后哈希源/slug 与原生一致；DSH 会话头不暴露该字段，只能按 profile 配置。`global/memory` 是本插件扩展，ZCode 不读 |
| 索引 | 去 frontmatter 与**顶层** HTML 注释，保留 `[Title](file.md)`，200 行 / 25,000 字符，超限只保留前缀 + WARNING | `promptStyle=native` 时逐字符复刻（同样的 frontmatter/顶层注释处理、链接、默认 200 行/25k 上限、`formatBytes` 口径与 WARNING 原文，含被截断行预览）。**唯一有意的偏离**：索引超限时默认 `indexTruncateOrder:"newest"` 按各记忆文件 mtime 保留最新行、再按原顺序输出（原生保留前缀，索引是追加写的，最新存的条目会永远落在裁剪区外）；设 `indexTruncateOrder:"native"` 即回到逐字符对齐。`plugin` 风格保留旧行为（按 `keepIndexLinks` 去链接、跨 scope 预算、中文 WARNING）；字符预算裁剪也按 mtime 丢整条，`clipLinesSmart` 只在没有可裁链接行时兜底 |
| 规则段 | 英文 `# Memory` + `# Memory, notes and feedback` | `promptStyle=native` 用原生 `# Memory` 全文 + 逐字符复刻的 `# Memory, notes and feedback`（applicable/durable/软反馈/不要把笔记当确认等规则，v0.11 起；只读模式不注入 Notes）；`plugin` 用中文本地化改写（类型、Why/How、日期与负面召回），不重复英文 Notes |
| 读取通路 | 索引链接 + 原生 Read | native 模式索引块带 `Contents of <绝对 MEMORY.md 路径>`，模型可沿索引链接/路径用原生 Read；`memory_read`/`memory_recall` 的每条结果都带 `文件：<绝对路径>`，截断时再提示续读。不是路径级等价：模型不能自行 Grep/offset |
| 抽取调度 | 回合完成后；本轮 memoryRoot 内 Write/Edit 或用户文本 < 3 个空白分词则跳过 | 时机一致（turn-stopping 快照 → idle 启动 → 新消息 abort）；文件写入只认 write/edit/apply_patch 的显式路径（不再因文本提到 MEMORY.md 误判），`memory_save/update/delete` 也算直写；中文词数按 CJK/2 估算，比原生宽松 |
| 抽取实现 | 5 轮受限 Memory Agent（Read/Grep/Glob/只读 Bash/Edit/Write），可 forget；system 就是系统提示里的 Memory 段 | 默认真 tool-calling 代理：声明 `memory_list/recall/read`，模型可并行调用，结果经 `ctx.tools.execute` 回灌（每轮上限 6 个调用、同参数短路），最终 JSON 支持 create/update/replace/forget（最多 `autoExtractMaxWrites` 条）；`replace` 仍追加独立确认调用（附旧正文，一回合最多精修 1 条）。v0.11 起抽取 system 复用 `# Memory` 的类型/when_to_save/body_structure/不要存/frontmatter 模板 + `# Memory, notes and feedback`，并用「只能交最终 writes JSON，不要调用写工具」替换原生的 Write/mkdir 机制描述；JSON 契约固定在 system 末尾。`autoExtractNativeTools:false` 退回「单 JSON 动作」多轮，`autoExtractToolAgent:false` 回到单次 JSON |
| v0.12 补齐（G1–G9） | 长回合按游标取全部 durable messages；恢复会话每回合读 sessionStore；抽取首段角色句；只删顶层注释；真 YAML 解析补戳；规则在 system；子目录只按 workspaceRoot；写放行只到当前 memoryRoot | G1 同一次 maintenance 内续抽（最多 12 窗/300s；每窗只推进到真正进入 prompt 的前缀，触顶剩余记为 `backlogCount` 在 status 可见）；G2 从 `session.snapshotEvents()` 的 seed 段补缓冲（有游标只补之后，不再被裁到 1 窗；fork 只补子会话一截）；G3 抽取 system 顶部加原生角色句（含窗口条数）；G4 注释剥离改列表感知状态机（列表项/嵌套子列表缩进内保留）；G5 flow-map 窄支持补戳（含行尾注释；撇号不当引号；重复键跳过）；G6 `injectGlobal:true` 时 native 也注入 global 索引（标注 scope）；G9 规则/Notes/agent memory 回 system section、索引留 context（memo key 拆分，plugin 目录行归索引）；G7 默认精确哈希 + `ancestorLookup` 可选回溯标注；写授权 `grantScope:"dirs"` 默认收窄 |
| 语义召回分支 | 代码存在但 `kV=scc(false)` 硬编码不可达 | v1.4.0 起用 `autoRecall` 自研等价实现：每轮输入后清单（≤200 条、mtime 倒序）→ 最多 `autoRecallMaxFiles`（默认 5）条 → 正文按整行裁 4096 → `runtime-context/form=recall` 推到 next-step；单会话 61,440 字符预算、已召回不重复、失败退回关键词。默认关（每回合一次模型调用）。不是逐行移植：原生分支在本构建里不可达，选择器提示词按中文/英文混合记忆改写 |
| 抽取游标 | 进程内闭包，不持久化；按游标取全部 durable messages | 按 `sessionId + createdAt` 落盘（`_extract-state.json.cursorBySession`）：同一会话恢复后不重抽旧区间；id 重用/seq 重开时 `createdAt` 不同则不套用。窗口保持连续，最多扩到 3×；v0.11 默认窗口 24→48，超预算时优先保留「最新用户消息 + 其后内容」（从最新往回），单条工具输出先按 2k 截断，中段才按最早优先补；用户消息只截断不省略；被裁/毒丸区间计入 `droppedUnextracted` |
| 子代理 | subagent context 不注入项目记忆 | 不注入；`memory_save/update/delete`、`memory_reindex(dryRun:false)` 直接拒绝；落到记忆根内的 `.md`（含 `MEMORY.md` 与 `apply_patch Move to` 目标）会被 `tools/pre-execute` 拒绝，`allow`/`ask` 都拒；补戳跳过。读类工具（`memory_read/recall/list/status`）未拦；非 `.md` 文件不在守卫范围；shell/代码工具（`bash`/`pwsh` 重定向、`run_code`）插件层无法可靠解析，未拦 |
| 其他原生子系统 | 自定义 agent 另有 `user/project/local` persistent memory；写入只放行记忆根内、路径不含敏感段（`k5a`）的 Write/Edit | 已实现（`agentMemoryEnabled` + scope）：注入原生 `# Persistent Agent Memory` 全文与 `## MEMORY.md`，目录规则/scope 提示词与 zcode.cjs 一致；默认关，按 `agentPreset` 或 `agentMemoryName` 匹配。v0.11：沙箱授权随开关/scope 授 `memoriesRoot` + 对应 agent-memory scope 根（user 用 `agentMemoryStorageRoot`，project/local 用会话 cwd——DSH 的 workspaceRoot 即 calling session 的 immutable cwd），换 scope/关开关/卸载逐个撤权；`ctx.tools.schemas(agent)` 里没有 Write/Edit 时不注入「用 Write 直接写」，改成只读说明 |

> 「写前预检」与「Dream 整理」不列为对齐项：本构建的 `zcode.cjs` 里没有前者的自动实现，后者只有遥测枚举、没有命令/触发入口。

## 独立运行（不装 ZCode）

插件**不依赖 ZCode 进程或二进制**，只复用 ZCode 的 Markdown 文件协议和目录布局；读写、召回、自动抽取、查看器全部由插件自己完成。

- 默认根目录仍是 `~/.zcode/cli/memories`；在没装 ZCode 的机器上，第一次 `memory_save` 或自动抽取会自动创建 `projects/<slug>-<hash>/memory/` 和 `MEMORY.md`。
- 想让 DSH 用完全自己的目录，把 `memoriesRoot` 指到别处即可（例如 `D:/DeepSeek-DSH/memories`）；协议不变，只是不再与 ZCode 共享。
- 首次启动没有任何记忆时，注入段会显示「当前还没有任何记忆」并保留保存指引；不会因为目录不存在而整段消失。
- 真正的外部依赖只有 DSH 自带的 `dsh-llm`（自动抽取与自动召回选择器用）和 profile 里的插件加载。
