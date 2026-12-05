# dsh-zcode-memory

[![npm](https://img.shields.io/badge/npm-not%20published-lightgrey)](https://www.npmjs.com/package/dsh-zcode-memory)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.1--rc.5-4B32C3)](https://github.com/deepseek-ai)

在 DeepSeek Harness 里**读写** ZCode / WorkBuddy 的文件式长期记忆（零依赖、无构建）。

> 未完成项与实现方案见 [NEXT-v0.10.md](./NEXT-v0.10.md)：索引迁到 `systemPrompt.context`、记忆目录写授权、真 tool-calling 抽取代理、跨进程追加写收尾。

## 机制

| 层 | 做法 |
|---|---|
| 索引 | `~/.zcode/cli/memories/{global,projects/<slug>-<hash>}/memory/MEMORY.md` 注入 `systemPrompt.section`（order 8900、`interpolate:false`）。默认 `promptStyle=native`：复刻 zcode.cjs 的英文 `# Memory` 文本 + `Contents of <MEMORY.md> (user's auto-memory, …)` 索引块，保留 `[标题](slug.md)` 链接、200 行 / 25,000 字符、原生裁剪与 WARNING 文案；`promptStyle=plugin` 退回中文提示（去链接、跨 scope 预算、各 scope 绝对目录、当天日期） |
| 打开 | `memory_read`：索引里点名的条目直接按名字/标题打开（支持部分匹配），对齐 ZCode「看索引 → 读文件」的主通路 |
| 召回 | `memory_recall`：Intl.Segmenter 分词 + 2-gram 兜底 + 同义词，title×4 / name×5 / description×3 / body 命中；按命中位置取窗口，带 `updated`/`ageDays`/`stale`/`truncated`/`score` |
| 定位 | `sha256(cwd)` 前 16 位 → `<slug>-<hash16>`（扫描 `projects/*-<hash>`，不依赖前缀）；子目录向上回溯；`fallbackCwd` 读兜底 |
| 写入 | 一个事实一个 `.md` + `MEMORY.md` 一行；frontmatter `name/description/metadata.type/originSessionId`；原子写 + 目录锁 + 索引同步；删除只归档 `<project>/_archive/`（与 `memory/` 平级） |
| 自愈 | `memory_reindex`：补缺索引行、删悬空行、报近重复（2-gram Dice），默认 dry-run |
| 自动抽取 | **对齐 ZCode `memoryExtractionScheduler`**：回合结束时 `agent/turn-stopping` 记录快照，agent 进入 idle 后在 `agent/status` 里启动后台抽取；只看本回合对话（含工具结果）。默认是**工具型记忆代理**：最多 `autoExtractAgentRounds`(5) 轮，可先 `list` / `search` / `read` / `forget` 再输出最终 create/update/replace/forget，走与 `memory_save` 相同的锁与索引同步；默认开启，`autoExtractToolAgent:false` 回到单次 JSON（上限 autoExtractMaxWrites，默认 5 条）。本轮已直接写过记忆、用户文本太短、子代理会话、无 cwd 时跳过；用户发下一条消息会立即 abort 本次抽取 |
| 补戳 | 模型用 `write`/`edit`/`apply_patch` 直接写记忆目录里的 `.md` 时，`tools/post-execute` 补 `metadata.node_type` 与 `originSessionId`（对齐 ZCode 写入戳）；只补缺失字段，不动正文与其它 frontmatter |
| 可观测 | `<memoriesRoot>/_extract-state.json` 记录最近一次抽取的时间/结果/失败次数/跳过原因/逐条写入与 skip（`lastWrites`）/毒丸区间（`lastPoison`）/未抽取丢弃数（`droppedUnextracted`）；时间戳存 ISO、展示转本地日期；`memory_status` 与 `/memory status` 都会展示（含 `lastCwd`）；抽取游标按 `sessionId+createdAt` 落盘，恢复会话不重抽旧区间 |
| 主动记忆 | 旧版 `tools/post-execute` 提示，**默认关闭**；开启后以 `source.kind=zcode-memory` + `form=notice` 注入，DSH 渲染为 context 行而不是用户气泡 |

## 工具

| 工具 | 作用 |
|---|---|
| `memory_read` | 按名字/标题打开正文（索引里看到哪条读哪条；部分匹配、近似建议） |
| `memory_recall` | 不确定名字时按 title/description/关键词检索 |
| `memory_save` | 新建记忆并写入索引行 |
| `memory_update` | 更新正文/描述/标题/类型，保留原 `originSessionId` 与索引标题 |
| `memory_delete` | 归档到 `<project>/_archive/`（与 `memory/` 平级，不硬删）并移除索引行 |
| `memory_list` | 列出当前 workspace 可见记忆 |
| `memory_status` | 目录、文件数、索引行、断链 |
| `memory_reindex` | 索引自愈：补缺行、删悬空行、报近重复（默认 dry-run） |

## 命令

交互式 profile（TUI / 桌面）里可直接用 `/memory`，不经过模型、不花 token：

| 命令 | 作用 |
|---|---|
| `/memory` / `/memory list` | 列出当前工作区可见记忆（标题、摘要、日期） |
| `/memory search <关键词>` | 按关键词搜索，返回 top-5 正文 |
| `/memory read <名字或标题>` | 打开一条记忆的正文 |
| `/memory projects [工作区]` | 列出所有工作区记忆，或某个工作区的文件树 |
| `/memory read <工作区>/<标题>` | 跨工作区打开一条记忆 |
| `/memory export` | 生成静态 HTML 查看器（所有工作区 + 全局，左侧列表/搜索 + 右侧正文），浏览器打开 |
| `/memory status` | 记忆目录、条数、索引行数 |

更新/删除也接受**索引标题**（不必先 `memory_list` 找 slug）：`memory_update({name:"索引标题"})`、`memory_delete({name:"索引标题"})`；标题有歧义时只报候选、不动文件。

## 实测

- 69 条记忆索引 6,813 字符全量注入（默认预算 25,000，对齐 ZCode）
- `screencap` 在第 4,531 字符的正文里也能命中并回显
- 子目录继承父项目记忆；CJK 目录名按 ZCode 规则回落 `project-<hash>`
- 召回（合成集）：失败样本 top1 6/7、top3 7/7；正常样本 top1 7/8、top3 8/8
- 真实会话（DSH headless）：模型按注入索引直接 `memory_read("GitHub 推送网络绕行")`，一次读对；"记住 pnpm" 类指令会先查重再 `memory_save`，结构与 ZCode 写出的记忆一致
- 2026-12-05 真实 headless 回归：索引→`memory_read` 4/4（WebGL、听书书架、去重、45 天陈旧记忆）；保存/更新/删除/跨会话读取全通过；注入段带本地日期后，保存的绝对日期正确（此前会写成前一天）
- `/memory` 命令的 list/search/read/status 全部通过；`memory_update`/`memory_delete` 可直接用索引标题定位（实测 3 步完成更新，此前要 `memory_list`→`memory_read`→`memory_update`）
- 主动记忆实测：查 `py -3.9` / 裸 `python` 指向这类非显然事实时，模型在无人要求的情况下自己 `memory_save` 了一条「本机 Python 环境指向」；列目录这种一次性任务没有误存
- `/memory projects` 跨工作区列表 + `/memory read <工作区>/<标题>` 实测通过
- `/memory export` 生成 69 条记忆的静态 HTML（左侧工作区/搜索 + 右侧正文）；Chrome headless 截图验收布局正常
- 同轮 prompt cache 稳态 96–98%
- v0.5 自动抽取沙箱测试：create + update 两条 write 同时落盘、索引同步、frontmatter `node_type: memory` 保留；本轮已有 `memory_save` 或用户文本过短时不触发
- v0.5 渲染修复：`autoRemember` 的注入消息改用 `source.kind=zcode-memory`（`form=notice`），DSH 聊天 UI 按 context 行投影，不再出现用户气泡
- v0.5 索引对齐：MEMORY.md 超过 200 行/预算时注入段带 `WARNING: ... 索引条目保持一行、约 200 字符以内`；读取超过 1 天的记忆会标注「记录于 N 天前」并提示引用前验证
- 2026-12-05 桌面版闭环实测（v0.5，重启后加载）：普通回合不再出现 `[memory]` 用户气泡；一条可复用事实在回合结束 **2 秒后**由后台抽取写入（该轮没有任何 `memory_*` 调用），frontmatter 含 `node_type`/`originSessionId`、feedback 类型带 `Why:`/`How to apply:`，索引同步
- v0.6 沙箱测试（62 项全过，主要覆盖）：`keepIndexLinks` 注入差异；补戳边界（缺字段 / 4 空格缩进 / 注释缩进不同 / flow 与列表 / block scalar / 带引号 key / 正文含 `---` 与 `Note:` / null 值 / CRLF / 根外 / MEMORY.md / 工具失败 / `Move to`），并用真实 YAML 解析器验证输出合法；`replace` 的二次确认、保留仍成立事实、归档旧正文、保留 `originSessionId` 与 type、abort 不吞、归档失败不替换、独立 system prompt；同标题歧义不动文件；子代理不注入、写工具被拒、`memory_reindex` 被拒、直写 `.md`（含 `MEMORY.md` / `Move to`）被 pre-execute 拒绝、`ask` 也拒、正文提到 `Add File:` 不误拦、主代理不被误伤、`writeEnabled=false` 时守卫仍生效且 reindex 降级为 dry-run；直写判定不误伤 bash/grep；30 条短结果与 30 条 1.4KB 长结果的窗口预算；抽取状态与 `memory_status.extract`
- v0.7 沙箱测试（96 项全过，新增 34 项）：未抽取 backlog 记账（10 回合只留 4 条、记账 6 条并在 status 显示）；`autoExtractMaxChars=400` 时总 prompt 受控且最新用户消息仍在窗口；80 条 manifest 时对话预算降保底 200；GBK 记忆更新被拒且字节不变、CRLF 更新后仍 CRLF、reindex 跳过 GBK 索引并标注；Windows 大小写不同路径仍被守卫拦截；超长 replace 记 `replace target too long` 且不覆盖；WARNING 字符数在两种 `keepIndexLinks` 下都等于实际注入长度；注入段含项目/全局绝对目录；同一跳过原因 60s 只落盘一次、status 显示 cwd 与本地日期；连续 3 次失败写 `lastPoison`；100 全局 + 5 项目时项目条目全在 manifest 且总数 ≤80；`metadata:#x` 与 `  type:x` 整文件跳过；`_archive` 为 junction 时 replace 被跳过且未写根外

- v0.8 沙箱测试（128 项全过）：原生索引渲染逐字符（253 行索引的 WARNING 原文/被截断行预览、frontmatter 与顶层注释剥离、围栏内注释保留、链接保留）；`workspaceIdentity` 定位 `project-<hash>` 且写入落同一目录；抽取游标落盘（`sessionId+createdAt`，重放不重抽、id 重用不套用）；工具型代理 3 轮 search→forget→create 全链路（forget 归档+删索引行）；agent memory 的 project/user scope 目录与空索引占位、其他 preset 不注入；预算不足时旧用户消息只截断不丢弃（审查 P1）；无 BOM UTF-16 拒写
- v0.9.0 沙箱测试（四套 mock-ctx 全过）：`tests/` 内 `smoke`（section/tools/日期段注册）、`func`（save/read/update/delete/reindex/命令/索引裁剪/未知 frontmatter 保留/未闭合注释/UTF-16 拒绝/GBK 回归/空索引无标题）、`extract`（工具代理落盘+游标+短文本跳过）、`extract-retry`（首次失败→pending 保留→idle 自动重跑成功）


## 安装

```bash
dsh plugin --profile <profile> add D:/DeepSeek-Workspace/dsh-zcode-memory
```

> `headless` / `dsh-tui` 可直接用 CLI 安装（本机已验证）。`desktop` profile 由 Electron 独占，CLI 会拒绝；需在桌面版插件 UI 安装，或手动在 `profiles/desktop/package.json` 的 `dependencies` 和 `dsh.profile.bundles` 里加 `dsh-zcode-memory`，再重启桌面版。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `memoriesRoot` | `~/.zcode/cli/memories` | ZCode 记忆根目录 |
| `injectProject` | `true` | 注入项目索引 |
| `indexBudgetChars` | `25000` | 索引上限（对齐 ZCode 的 25,000 字符）；**0 = 不限制** |
| `recallTopK` | `3` | 默认返回条数（上限 10） |
| `recallBodyChars` | `4000` | 单条正文上限，按命中位置取窗口 |
| `recallTotalChars` | `10000` | 一次 recall 的总字符上限 |
| `minScore` | `3` | 低于此分不返回 |
| `fallbackCwd` | `""` | 当前 cwd 找不到项目记忆时，读取退回此路径 |
| `writeEnabled` | `true` | 写入总开关；关掉即纯只读：`memory_*` 拒绝，`write/edit/apply_patch` 直写记忆目录（含 agent-memory）也会被 pre-execute 拒绝，native 提示换成只读版 |
| `autoExtract` | `true` | 回合结束后台自动抽取（对齐 ZCode，默认开）；每次一次 `ctx.llm` 调用，关掉即只靠模型主动 `memory_save` |
| `autoExtractMaxMessages` | `24` | 抽取时最多带上的最近消息数 |
| `autoExtractMaxChars` | `24000` | 抽取时对话正文的字符上限 |
| `autoExtractMinUserWords` | `3` | 用户文本少于这个“词数”（中文按字数/2 估算）就不抽取 |
| `autoExtractTimeoutMs` | `60000` | 单次抽取模型调用超时 |
| `autoExtractProvider` | `""` | 抽取用的 provider；与 `autoExtractModel` 同时填才生效，留空沿用会话模型 |
| `autoExtractModel` | `""` | 抽取用的 model；可填便宜/免费路由压成本 |
| `autoExtractMinIntervalMs` | `0` | 两次抽取最小间隔；`0`＝每个合格回合都抽（对齐 ZCode），`300000`＝5 分钟一次并合并期间消息 |
| `autoRemember` | `false` | 旧版工具后提示；默认关。开启后也只渲染为 context 行 |
| `indexMaxLines` | `200` | MEMORY.md 最多注入前 200 行（对齐 ZCode），超出会带 WARNING |
| `keepIndexLinks` | `true` | 索引是否保留 `[标题](slug.md)` 链接（原生保留）。`false` 省约 20–23% token，`promptStyle=native` 下会与原生格式不同 |
| `promptStyle` | `"native"` | `native`＝逐字符复刻 zcode.cjs 的 Memory 段与索引渲染（含原生 WARNING）；`plugin`＝插件中文提示（memory_read/recall 指引、绝对目录、当天日期、跨 scope 预算） |
| `injectGlobal` | `false` | 是否注入/写入 `memories/global`（插件私有扩展；ZCode 原生没有 global 层）。关闭时 `scope:"global"` 的写入会被拒绝，避免写进读不到的黑洞 |
| `injectDate` | `true` | native 风格额外注入独立 `Current Date` 段（`Today's date is YYYY-MM-DD.`），DSH 自身不注入日期 |
| `workspaceIdentity` | `""` | ZCode 的 workspaceIdentity：设置后用它（trim 原文）作为项目目录哈希源，slug 固定 `project`；不设则按路径 |
| `autoExtractToolAgent` | `true` | 抽取用多轮工具型记忆代理（list/search/read/forget）；`false` 为单次 JSON，上限 autoExtractMaxWrites（默认 5 条） |
| `autoExtractAgentRounds` | `5` | 工具型代理最多轮数（1–8）；信息足够会在第一轮直接给最终 writes |
| `autoExtractMaxWrites` | `5` | 最终一次最多接受的写入条数 |
| `agentMemoryEnabled` | `false` | 开启 ZCode 的 persistent agent memory（第二套记忆子系统，独立于 MEMORY.md） |
| `agentMemoryScope` | `""` | `user` / `project` / `local`；目录规则与 zcode.cjs 一致 |
| `agentMemoryName` | `""` | agent 名；留空用 `session.header.agentPreset`（`standard` 不算，避免给所有普通会话注入） |
| `agentMemoryStorageRoot` | `""` | user scope 的根；留空 `~/.zcode` |
| `stampExternalWrites` | `true` | 模型直接 Write/Edit 记忆文件时补 `node_type` / `originSessionId`；关掉则只由 `memory_save` 保证戳 |

profile 配置示例：

```yaml
- id: zcode-memory
  config:
    fallbackCwd: D:/zcode文件
    recallTopK: 5
```

## 与 ZCode 原生对齐度

| 项 | 原生 | 本插件 |
|---|---|---|
| 存储布局 | `memories/projects/<slug>-<sha256(workspaceIdentity \|\| 路径)[:16]>/memory/`（Windows 下路径先小写）；slug 默认 basename，有 workspaceIdentity 时为 `project`；无 global 层 | 读同一布局；按 `*-<hash>` 后缀定位，支持从子目录向上回溯。配置 `workspaceIdentity` 后哈希源/slug 与原生一致；DSH 会话头不暴露该字段，只能按 profile 配置。`global/memory` 是本插件扩展，ZCode 不读 |
| 索引 | 去 frontmatter 与**顶层** HTML 注释，保留 `[Title](file.md)`，200 行 / 25,000 字符，超限只保留前缀 + WARNING | `promptStyle=native` 时逐字符复刻（同样的 frontmatter/顶层注释处理、链接、200 行/25k、`formatBytes` 口径与 WARNING 原文，含被截断行预览）；`plugin` 风格保留旧行为（去链接、跨 scope 预算、首尾保留、中文 WARNING） |
| 规则段 | 英文 `# Memory` + `Memory Notes` | `promptStyle=native` 用原生 `# Memory` 全文（frontmatter 模板、类型说明、保存规则、行为约束）；`plugin` 用中文本地化改写（类型、Why/How、日期与负面召回） |
| 读取通路 | 索引链接 + 原生 Read | native 模式索引块带 `Contents of <绝对 MEMORY.md 路径>`，模型可沿索引链接/路径用原生 Read；`memory_read`/`memory_recall` 的每条结果都带 `文件：<绝对路径>`，截断时再提示续读。不是路径级等价：模型不能自行 Grep/offset |
| 抽取调度 | 回合完成后；本轮 memoryRoot 内 Write/Edit 或用户文本 < 3 个空白分词则跳过 | 时机一致（turn-stopping 快照 → idle 启动 → 新消息 abort）；文件写入只认 write/edit/apply_patch 的显式路径（不再因文本提到 MEMORY.md 误判），`memory_save/update/delete` 也算直写；中文词数按 CJK/2 估算，比原生宽松 |
| 抽取实现 | 5 轮受限 Memory Agent（Read/Grep/Glob/只读 Bash/Edit/Write），可 forget | 默认工具型记忆代理：最多 5 轮，插件本地执行 `list/search/read/forget` 并回灌，最终 JSON 支持 create/update/replace/forget（最多 `autoExtractMaxWrites` 条）；`replace` 仍追加独立确认调用（附旧正文，一回合最多精修 1 条）；`autoExtractToolAgent:false` 回到单次 JSON（上限 autoExtractMaxWrites） |
| 语义召回分支 | 代码存在但 `kV=scc(false)` 硬编码不可达 | 不实现；自研 `memory_recall` 与原生默认（default-index + 打开文件）一致 |
| 抽取游标 | 进程内闭包，不持久化 | 按 `sessionId + createdAt` 落盘（`_extract-state.json.cursorBySession`）：同一会话恢复后不重抽旧区间；id 重用/seq 重开时 `createdAt` 不同则不套用。窗口保持连续，最多扩到 3×；预算不足时用户消息只截断不省略；被裁/毒丸区间计入 `droppedUnextracted` |
| 子代理 | subagent context 不注入项目记忆 | 不注入；`memory_save/update/delete`、`memory_reindex(dryRun:false)` 直接拒绝；落到记忆根内的 `.md`（含 `MEMORY.md` 与 `apply_patch Move to` 目标）会被 `tools/pre-execute` 拒绝，`allow`/`ask` 都拒；补戳跳过。读类工具（`memory_read/recall/list/status`）未拦；非 `.md` 文件不在守卫范围；shell/代码工具（`bash`/`pwsh` 重定向、`run_code`）插件层无法可靠解析，未拦 |
| 其他原生子系统 | 自定义 agent 另有 `user/project/local` persistent memory | 已实现（`agentMemoryEnabled` + scope）：注入原生 `# Persistent Agent Memory` 全文与 `## MEMORY.md`，目录规则/scope 提示词与 zcode.cjs 一致；默认关，按 `agentPreset` 或 `agentMemoryName` 匹配 |

> 「写前预检」与「Dream 整理」不列为对齐项：本构建的 `zcode.cjs` 里没有前者的自动实现，后者只有遥测枚举、没有命令/触发入口。

## 独立运行（不装 ZCode）

插件**不依赖 ZCode 进程或二进制**，只复用 ZCode 的 Markdown 文件协议和目录布局；读写、召回、自动抽取、查看器全部由插件自己完成。

- 默认根目录仍是 `~/.zcode/cli/memories`；在没装 ZCode 的机器上，第一次 `memory_save` 或自动抽取会自动创建 `projects/<slug>-<hash>/memory/` 和 `MEMORY.md`。
- 想让 DSH 用完全自己的目录，把 `memoriesRoot` 指到别处即可（例如 `D:/DeepSeek-DSH/memories`）；协议不变，只是不再与 ZCode 共享。
- 首次启动没有任何记忆时，注入段会显示「当前还没有任何记忆」并保留保存指引；不会因为目录不存在而整段消失。
- 真正的外部依赖只有 DSH 自带的 `dsh-llm`（自动抽取用）和 profile 里的插件加载。

## 限制

- **自动抽取是单次 JSON 调用，不是多轮工具子代理**：对齐的是 ZCode 的触发时机、跳过条件与落盘结果；ZCode 原生抽取子代理最多 5 轮、可自行 Read/Write，本插件用一次模型调用生成 create/update/replace 列表（上限 autoExtractMaxWrites，默认 5 条），成本更低但复杂回合的整理能力略弱。出现 `op=replace` 时会再追一次独立确认调用（附旧正文，一回合最多精修 1 条）。抽取在后台跑，用户紧接着发下一条消息时会立即中止本次抽取，未处理的消息留到下一轮再抽。
- **抽取成本**：每个合格回合通常一次模型调用（输入 ≈ 最近对话 + 记忆清单，上限 24k 字符；输出上限 8k tokens），有 replace 时追加一次精修调用。ZCode 原生同样按回合触发、默认开启，但用最多 5 轮的工具子代理，通常比本插件更贵。压成本可选：`autoExtractMinIntervalMs: 300000`（5 分钟合并一次）、`autoExtractMaxChars: 12000`、`autoExtractProvider`/`autoExtractModel` 填便宜路由，或 `autoExtract: false` 完全关闭（退回模型自己 `memory_save`）。旧的 60 秒一次提示是 `autoRemember`，默认已关。
- **不做语义召回注入**：ZCode 当前发行版里 `semantic-recall` 分支是写死的不可达代码（`kV=scc(false)`），默认只有「MEMORY.md 索引 + 模型自己 Read」。插件与这个默认行为一致；`memory_recall` 是插件额外提供的关键词兜底。
- **抽取门槛**：用户文本少于 3 词不抽取；中文按「字数/2」估算，约 6 个字才算达标，极短但含事实的指令可能不触发。自动抽取只做精确目标匹配（slug / name / 索引标题），不会因标题是子串而写进别的记忆。`op:"replace"` 只应在用户明确纠正错误事实时出现（集成提示词里已约束），replace 是唯一会整段替换正文的路径，update 永远只合并不覆盖。
- **编码策略（写读不对称）**：读取仍兼容 GBK/BOM（`readText` 宽松解码，只看不改）；但任何**改写**（`memory_save/update/delete`、自动抽取的 create/update/replace、`memory_reindex`）都要求目标是 UTF-8 无 BOM，否则拒绝改写并提示先转码——零依赖无法输出 GBK，`readText→atomicWrite` 等于静默重编码。改写沿用原文件行尾（CRLF 更新后仍是 CRLF），索引同样按原 EOL 追加；归档保存在 `<project>/_archive`，保留原始字节。
- **promptStyle 与预算键**：默认 `native` 逐字符对齐原生（英文 Memory 段 + 原生索引/WARNING），代价是 `indexBudgetChars` / `indexMaxLines` 不再生效（原生是每文件 200 行 / 25k）、注入文本为英文；需要中文指引、跨 scope 总预算或各 scope 绝对目录时设 `promptStyle: "plugin"`。
- **工具型抽取的成本**：默认最多 5 轮，简单回合第一轮就给最终 JSON（仍是 1 次调用）；只有在模型主动 `list/search/read/forget` 时才追加调用。可用 `autoExtractToolAgent: false` 回到单次 JSON（上限 autoExtractMaxWrites，默认 5 条），或用 `autoExtractAgentRounds` 调低轮数。
- **persistent agent memory 是另一套子系统**：它写入 `<cwd>/.zcode/agent-memory[-local]/<agent>` 或 `<agentMemoryStorageRoot>/agent-memory/<agent>`，与 MEMORY.md 的 `memory_save/recall` 互不共享；默认关，开启后由模型用 Write/Edit 直接维护，插件只注入提示与索引。
- **native 注入位置是近似**：插件复刻的是原生 `# Memory` 段与 `Contents of …` 索引块本身；原生把索引块放在 meta_user 的 instruction-files 汇总里并带 `Codebase and user instructions are shown below…` 前言，插件放在 systemPrompt（DSH 没有同位置的注入点），也不注入 `global` 以外的原生 instruction 文件。文本逐字符、位置不同。
- **状态文件并发**：`_extract-state.json` 的读-合并-写不是跨进程事务；两个 DSH 进程同时写同一 memoriesRoot 时，`cursorBySession` 可能丢一次更新。影响是「可能重抽」而非「误跳」，未加锁（诊断文件，加锁成本高于收益）；读失败时放弃写入，避免整份状态被空对象覆盖。
- **forget 是两阶段**：工具代理里的 `forget` 只确认目标，真正归档在最终 writes 里执行；这样模型中途 abort/超时/轮数耗尽不会删掉记忆。最终 writes 的 forget 与 create/update 共用一次锁，索引写失败会回滚原文件。
- **跨进程锁的真实边界**：ZCode 原生**没有记忆锁**（本机 `zcode.cjs` 里只有 Write/Edit 直写与原子写文件，无 lock 文件），因此“与 ZCode 共享锁”无法单向实现。插件自己用目录锁（跨 DSH 进程），并在改写前做乐观并发检查（内容与读取时不一致就放弃），把丢失更新的窗口压到最小，但不能消除 ZCode 侧的无锁写入竞态。
- **超长记忆不 replace**：旧正文超过 12,000 字符时 `replace` 直接跳过（`replace target too long`），避免只看到截断后的旧正文就整段覆盖、丢掉尾部事实；`update`（只合并）不受此限制。
- **子代理隔离只到工具层**：`memory_*`、`memory_reindex`、`write/edit/apply_patch` 写记忆根都会拒绝，但 `bash`/`pwsh` 重定向、`run_code` 这类任意代码无法在插件层可靠解析；读类工具也不拦。要更强隔离，应在 DSH 的沙箱/文件系统策略层限制，而不是靠记忆插件。
- **依赖 `dsh-llm`**：`inject` 声明了 `llm`；没有挂载 dsh-llm 的最小 profile 会连只读记忆一起不加载（DSH base profile 都带 llm）。
- **无设置页**：DSH 的设置表单只从插件导出的原生 Schemastery `Config` 自动生成，零依赖插件（不能 `import` schemastery）无法提供；改 profile config。
- **无内嵌 GUI**：`/memory export` 提供静态 HTML 查看器（所有工作区 + 搜索 + 正文预览），但不是 ZCode 设置页那种内嵌面板；内嵌面板需要单独的 DSH client UI 插件。
- **召回以「索引 + memory_read」为主**：口语直查 `memory_recall` 的 top-3 约 70–85%，靠索引标题辨认 + 模型改写查询兜底；不是向量检索。
- 同一 query 不去重：重复调用会重复返回。
- 哈希：Windows 下路径小写 + 反斜杠；macOS/Linux 保留原大小写（未使用 `workspaceIdentity` 时与 ZCode `zcode.cjs` 一致）。
- 自动抽取与 ZCode 可能同时写同一记忆目录；插件用目录锁 + 原子写 + 锁内重读索引，但 ZCode 不参与这把锁，极端并发下仍是最后写入者生效。

## 交接

工程细节、踩坑、测试与审查流程见 [HANDOFF.md](./HANDOFF.md)。
