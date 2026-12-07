# dsh-zcode-memory

[![npm](https://img.shields.io/badge/npm-not%20published-lightgrey)](https://www.npmjs.com/package/dsh-zcode-memory)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.2--rc.3-4B32C3)](https://github.com/deepseek-ai)

在 DeepSeek Harness 里**读写** ZCode / WorkBuddy 的文件式长期记忆（零依赖、无构建）。

> v0.11.0 已落地 `systemPrompt.context` 索引、记忆目录写授权、真 tool-calling 抽取、O_APPEND 索引、`# Memory, notes and feedback` 段、抽取 system 复用原生规则、agent memory 多目录授权、长回合动态窗口与敏感路径守卫（[NEXT-v0.11.md](./NEXT-v0.11.md)、HANDOFF 第 24 节）。

## 机制

| 层 | 做法 |
|---|---|
| 规则段 | v0.12 起**规则回 system**：`# Memory` + `# Memory, notes and feedback`（native）/ 中文指引（plugin）注册为 `systemPrompt.section`（`zcode-memory-rules`，order 8890，`interpolate:false`）。文本只依赖配置/cwd/preset/工具集，会话内恒定，索引增删不打断 system 前缀缓存 |
| 索引 | `~/.zcode/cli/memories/{global,projects/<slug>-<hash>}/memory/MEMORY.md` 默认注入 **`systemPrompt.context`**（动态 user 快照，order 155、`required`、`interpolate:false`）：MEMORY.md 变化时 DSH 追加一条新快照、并在 intro 里声明替代旧值（旧快照留在历史里，system prompt 前缀缓存不失效）。**v1.3.0 起默认按会话冻结**（`indexRefresh:"session"`）：只有新会话、compaction、本会话写记忆工具成功后才重读，autoExtract / 外部改文件不再重发快照。`promptChannel:"system"` 回退旧行为（`systemPrompt.section`，order 8900）；DSH 没有 `context()` 时自动回退。默认 `promptStyle=native`：复刻 zcode.cjs 的 `Contents of <MEMORY.md> (user's auto-memory, …)` 索引块，保留 `[标题](slug.md)` 链接、默认 200 行 / 25,000 字符、原生裁剪与 WARNING 文案（超限时默认按文件 mtime 保留最新行，`indexTruncateOrder:"native"` 回到保留前缀）；`promptStyle=plugin` 退回中文提示（可去链接、跨 scope 预算、各 scope 绝对目录、当天日期）。索引段只放「索引/目录/日期/agent memory 的 `## MEMORY.md`」；无 cwd 时只保留 user scope 的 agent memory 索引 |
| 打开 | `memory_read`：索引里点名的条目直接按名字/标题打开（支持部分匹配），对齐 ZCode「看索引 → 读文件」的主通路 |
| 召回 | `memory_recall`：Intl.Segmenter 分词 + 2-gram 兜底 + 同义词，title×4 / name×5 / description×3 / body×3；门槛用相对匹配率（`minMatchRatio`），排序再用 IDF（唯一词最多 2×）、正文长度归一、温和时效加成；同义词扩展在排序上打折（只补召回不抢名次）。按命中位置取窗口，带 `updated`/`ageDays`/`stale`/`truncated`/`score` |
| 自动召回 | **对齐 ZCode semantic recall**（`autoRecall`，默认关，v1.4.0）：每次真人输入后，把清单（行首 `#n` + `main:<scope>:<rel>` / `ext-<根tag>:<scope>:<rel>` 唯一键 + type + mtime + description，mtime 倒序，最多 200 条且受 `autoRecallManifestChars` 字符预算）交给一次轻量选择器，选择器**只回行号**（`{"selected":[3,17]}`，输出约 10–30 token），最多挑 `autoRecallMaxFiles`（默认 5）条明确相关的记忆；同名文件跨 scope/跨根不会串（裸文件名只在无冲突时兜底）。v1.4.2：输出被 `max-tokens` 截断时先从半截 JSON 里抢救**完整**行号（截断在数字中间的不猜），抢救不到再用双倍预算重试一次（两次合计不超过 `autoRecallTimeoutMs`），仍失败退回关键词；撤回未领取的召回时文件与字符预算一起回滚。正文按整行裁到 `autoRecallPerFileChars`（默认 4096），作为 `runtime-context` + `form=recall` 的 user 消息 `prepend` 到 `next-step` inbox（同一轮下一步可见，不打断 system 前缀）。单会话累计 `autoRecallTotalChars`（默认 61,440）；已召回的文件不重复；同名同正文的只读镜像折叠到可写主根；compaction 后清空已召回集合（预算不重置）；选择器失败/无模型路由时退回本地关键词打分。太短输入（<`autoRecallMinChars`）、斜杠命令、子代理会话、总开关关闭时不跑；回合结束会 abort 在途选择器并撤回未领取的消息。**隐私**：开启后每轮会把清单里的文件名、type、时间、description **以及本轮用户输入本身**（截到 2000 字符）发给选择器路由。**不配 `autoRecallProvider/Model` 时默认回退到 `autoExtractProvider/Model`，再回退到当前会话模型**——也就是说，即使没显式配第三方路由，清单也会发给会话模型；只有完全关掉 `autoRecall` 才不外发 |
| 定位 | `sha256(cwd)` 前 16 位 → `<slug>-<hash16>`（扫描 `projects/*-<hash>`，不依赖前缀）；v0.12 起默认**精确哈希**（对齐原生）；`ancestorLookup:true` 才从子目录向上回溯并标注「来自祖先工作区」；`fallbackCwd` 始终精确哈希、标注「fallback 工作区」，并作为**只读次级项目 scope 常驻**（本会话建出自己的项目目录后也不会消失） |
| 写入 | 一个事实一个 `.md` + `MEMORY.md` 一行；frontmatter `name/description/metadata.type/originSessionId`；原子写 + 目录锁 + 索引同步；删除只归档 `<project>/_archive/`（与 `memory/` 平级） |
| 自愈 | `memory_reindex`：补缺索引行、删悬空行、报近重复（2-gram Dice），默认 dry-run |
| 自动抽取 | **对齐 ZCode `memoryExtractionScheduler`**：回合结束时 `agent/turn-stopping` 记录快照，agent 进入 idle 后在 `agent/status` 里启动后台抽取；只看本回合对话（含工具结果）。默认是**真 tool-calling 记忆代理**（v0.10）：`ctx.llm.stream` 声明 `memory_list/recall/read` 三个只读工具，模型可一轮并行多个调用，`ctx.tools.execute` 执行后回灌 tool 消息，最终输出 create/update/replace/forget JSON，走与 `memory_save` 相同的锁与索引同步；没有可用工具或 `autoExtractNativeTools:false` 时回退旧的「单 JSON 动作 ×N 轮」，再退到单次 JSON（`autoExtractToolAgent:false`）。本轮已直接写过记忆、用户文本太短、子代理会话、无 cwd 时跳过；用户发下一条消息会立即 abort 本次抽取 |
| 写授权 | 记忆根在 workspace-write 边界（session cwd）之外；v0.10 起在 `agent/created`/`agent/status` 时调 `sandboxPolicy.registerWritableRoot`。v0.12 起默认 `grantScope:"dirs"`：**只授当前项目 memory 目录 + global memory 目录（injectGlobal 时）+ agent memory 目录**（对齐原生 cCt 只放行当前 memoryRoot）；目录还不存在时先不授（不建空目录，避免破坏 fallbackCwd），`memory_save`/`memory_update`/`memory_delete` 成功后**立即补授**（不等下一个 agent 事件）。需要模型直接编辑跨项目记忆时设 `grantScope:"root"` 授整个 memoriesRoot。`enabled`/`writeEnabled` 关闭时撤权，`memoriesRoot` 热更时撤旧授新，插件卸载时全部撤销。 |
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
| `memory_status` | 结构化目录（`dir`/`scope`/`readOnly`/`external`/`fallback`/`anchor`）、文件数、索引行、断链 |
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

## 设置页

桌面版 **设置 → ZCode 记忆**（`settings.section` 槽位，order 83）。两个开关 + 一份清单：

| 区域 | 行为 |
|---|---|
| 总开关 | 关闭后：停止索引/规则注入与后台自动抽取；所有 `memory_*` 工具和 `Write/Edit/apply_patch` 直写记忆一律拒绝；在途抽取被 abort，模型即使已返回也不会落盘；关闭期间产生的对话不缓冲，重开后不会补抽；sandbox 写授权**立即撤销**。记忆文件原样保留，重新打开即恢复（授权立即补回）。开关不重建插件、不需要重启 |
| 自动召回 | 独立开关（`autoRecall`）。开启后每轮真人输入跑一次选择器并注入最多 `autoRecallMaxFiles` 条正文；关闭时 abort 在途选择器，不再注入。它是只读的，不影响写入/抽取；总开关关闭时不运行（偏好仍会保存，重开记忆后生效） |
| 记忆清单 | 列出 `memoriesRoot` 下**所有工作区 + 全局**的记忆（不只当前 cwd），按 mtime 倒序，默认返回最新 200 条并可「加载更多」；点一行展开正文，带搜索框与刷新。正文截到 1,600 字符、摘要 500、标题 300，`chars` 保留全文长度。页面展示范围大于模型可见范围（模型看当前工作区、按配置开启的全局、`fallbackCwd` 与 `extraReadRoots` 等读取 scope） |

**状态与优先级**：开关写在 `<memoriesRoot>/_settings.json`（与 `_extract-state.json` 同目录）：

```json
{ "version": 1, "enabled": false, "autoRecall": true }
```

- 文件不存在（从未设置过）→ 跟随 profile 配置（`enabled` 默认开、`autoRecall` 默认关）。
- 文件**存在但读不出**（损坏/超大/是 symlink/非文件/读失败）→ 启动时按**关闭**处理（fail-closed：坏文件不能把隐私开关悄悄打开），页面显示 `状态文件异常（code）`；运行期读到坏文件则保留上一次的有效选择，只更新错误提示；
- 外部删除状态文件不会把开关改回开启：已有一个选择时保持上一次的值；
- profile 配置里的 `enabled: false` 是**硬关闭**：页面仍可打开，但开关置灰、显示原因；在此之上只能再关，不能把它打开；`autoRecall: false` 同理是自动召回的硬关闭；
- 有效值 = `profile.enabled && (settings.enabled !== false)`；自动召回 = `profile.autoRecall && (settings.autoRecall !== false) && 有效 enabled`。多个进程共用 `memoriesRoot` 时，每进程最多 1 秒重读一次文件，桌面/headless/TUI 之间会收敛；GET 会强制刷新，切换后另一个进程的页面立即看到。**收敛窗口最长 1 秒：A 进程关闭后，B 进程最多 1 秒内仍可能完成一次已在途的写入。**
- 读写走同源路由 `/dsh-zcode-memory-api`，由 host 半侧的 `webServer` 提供；`webServer` 缺失时静默降级，记忆功能本身不受影响。接口校验 TCP 对端、`Host`、`Origin`、`Sec-Fetch-Site`，POST 强制 `Content-Type: application/json`（跨站简单请求被挡在预检外）；非本机/跨站请求返回 403/415。没有 TCP 对端的内部请求（宿主 `dsh-app:` 分发）也要过 `Host`/`Origin` 校验，只额外允许 `app`/`dsh-app` 这类内部 Host 名。
- 接口只认「TCP 对端是 loopback + 同源 Host/Origin」。**本机反向代理 / SSH 隧道不属于本机信任**：对端仍是 `127.0.0.1`、Host/Origin 也可能被改写成同源，接口没有 token/auth，无法区分。
- 控制面文件（`_settings.json` / `_extract-state.json`）的 shell 直写拦截是 **best-effort**：只看命令/参数文本，绕过方式很多，不是强安全边界；更强的隔离请放在 DSH 沙箱/文件系统策略层。

> 页面代码改动仍需**重启 DSH** 才会加载（DSH 不热更插件）；仅切换开关不需要。

## 实测

- 69 条记忆索引 6,813 字符全量注入（默认预算 25,000，对齐 ZCode）
- `screencap` 在第 4,531 字符的正文里也能命中并回显
- 子目录继承父项目记忆（v0.11 及以前默认；v0.12 起默认精确哈希，需 `ancestorLookup:true` 才回溯并标注来源）；CJK 目录名按 ZCode 规则回落 `project-<hash>`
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
- 2026-12-05 v0.10 真实 headless 回归：日志确认 `prompt channel context`（索引走 user 快照，不再进 system prompt）；抽取全程真 tool-calling（`memory_list` → `memory_read` → 最终 `replace` 落盘、索引同步、游标推进）；workspace-write 下主模型 `Write` 直写记忆根成功（未授权时同一操作报 `[sandbox: file access denied under workspace-write mode]`）；授权在 `agent/created`/`agent/status` 时生效
- v0.10 沙箱测试（**十一套**全过）：新增 `append-race`（子进程追加 vs 200 次 `memory_save`，0 丢失；旧版同测试丢 17 行）、`native-tools`（工具白名单/同参数短路/回灌/末轮无 tools/落盘+游标）、`native-tools-edge`（重复 callId 改写、partial results、execute 抛错、finish 无 block、预置 aborted、8→6 截断、旧版单调用 execute 自动回退）、`save-append-edges`（无换行/CRLF/GBK/BOM/symlink/同名 upsert）、`context-memo`（同 cwd 不同 preset 不串、跨 cwd 不串、子代理不注入）、`sandbox-grants`（同 session 一次、换根撤旧授新、关开关撤权、卸载撤销、服务缺失静默）；`smoke` 增加 context 通道与 `isConcurrencySafe` 标注断言
- 2026-12-05 三方独立审查（逐条正确性 / 对抗新风险 / 边界实测）后修复：同轮重复 `callId` 改写、MEMORY.md symlink 时回滚正文、memo key 补 agentPreset 等作用域输入、授权跟随 `enabled/writeEnabled/memoriesRoot` 与插件卸载、append 改 fd 写入（fsync + POSIX `O_NOFOLLOW`）、工具回灌累计预算 `autoExtractToolChars`、>6 调用改为“保留消息并标跳过”、末轮不再执行工具、无 cwd 不注入、旧版 DSH 批量 API 探测回退
- v0.12 沙箱测试（**二十套**全过）：新增 `prompt-split`（规则在 section、索引在 context；索引变化时规则段逐字符不变；agent memory 提示/索引分离；无 cwd 的 user scope；plugin 日期落 context；native+injectGlobal 标注）、`resume-recovery`（seed 历史补抽；有游标只补之后）、`index-comments`（列表项缩进内注释保留、顶层注释删除、未闭合不吞后续）、`ancestor-lookup`（默认精确哈希、回溯标注、fallback 精确 + save 后仍可见）、`extract-window` 续抽（60/100 条单回合游标覆盖末条、无缺口；触顶写 `lastLimit`）、`backlog-state`（失败/abort 保留已写计数与剩余积压、毒丸指向失败窗、跳过清脏计数、两种 status 都显示 backlog/lastLimit）；`extract-system` 断言角色句置顶；`save-append-edges` 断言 flow-map 补戳与嵌套/多行跳过；`sandbox-grants` 断言默认只授实际目录 + `memory_save` 后立即补授
- 2026-12-05 v0.12 真实 headless 回归（隔离 memoriesRoot）：日志确认 `prompt channel section zcode-memory-rules` + `prompt channel context zcode-memory`（规则/索引分通道）、`extract native tools`、`sandbox grant` 只授项目 memory 目录；抽取 `create` 落盘（记忆文件 + 索引行 + 游标推进）
- v1.3.0 沙箱测试（**二十九套**全过）：新增 `index-freeze`（6 组 / 27 条断言：后台/外部写 MEMORY.md 不改冻结索引；`memory_save`/`delete` 立刻重读；`contentGeneration` 变号 reseed；换会话重建；配置热更 reseed；`write` 直写记忆根 reseed 而记忆根外写不 reseed；`indexRefresh:"change"` 保持旧行为；无 sessionId 不冻结；子代理仍不注入）；`prompt-split` 第 2 例按新契约断言「直接 append 不改 context，规则段仍逐字符不变」
- v1.3.0 依据（210 个本机会话、13,298 步的复算）：`zcode-memory` 段占全部 context 注入字符 **7.50%**；记忆段出现在 29 次快照里，其中因它**单独变化**触发的重发 **19 次**（全量 383 次有变化的重发 → 5.0%）。383 次里 299 次来自 2026-11-13 已停用的灵枢（`lingshu:session-window`），**剔除后当前配置下 84 次重发里记忆占 19 次 = 22.6%**，是当时第二大驱动（第一是 `app:web-surface` 50 次）。另 2 次记忆与别段一起变，冻结后仍要重发，只是不再携带记忆块。同期真正的大头仍是**会话中途改 prompt 前缀**（占账单 8.97%）与不缓存通道，不在本插件内


## 安装

```bash
dsh plugin --profile <profile> add D:/DeepSeek-Workspace/dsh-zcode-memory
```

> `headless` / `dsh-tui` 可直接用 CLI 安装（本机已验证）。`desktop` profile 由 Electron 独占，CLI 会拒绝；需在桌面版插件 UI 安装，或手动在 `profiles/desktop/package.json` 的 `dependencies` 和 `dsh.profile.bundles` 里加 `dsh-zcode-memory`，再重启桌面版。
>
> **版本要求**：`dsh >= 0.2.2-rc.3`（真工具路径需要批量 `ctx.tools.execute({calls})`）。更老的 DSH 会探测到单调用返回形状后自动退回 JSON 动作模式，但写授权（`registerWritableRoot`）不可用。

## 配置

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

## 限制

- **自动抽取是多轮工具子代理（v0.10 起为真 tool-calling）**：对齐 ZCode 的触发时机、跳过条件与落盘结果；默认最多 `autoExtractAgentRounds`(5) 轮，模型可并行调用 `memory_list/recall/read`，最终一次给出 create/update/replace 列表（上限 autoExtractMaxWrites，默认 5 条）。出现 `op=replace` 时会再追一次独立确认调用（附旧正文，一回合最多精修 1 条）。抽取在后台跑，用户紧接着发下一条消息时会立即中止本次抽取，未处理的消息留到下一轮再抽。路由不支持原生 tools 时把 `autoExtractNativeTools` 设 `false`。
- **抽取成本**：每次抽取通常一次模型调用（默认 5 分钟合并一次；清单 + 对话受 `autoExtractMaxChars` 约束，默认 24k 字符；真工具路径的工具回灌另有 `autoExtractToolChars` 累计上限，默认 6k；输出上限 8k tokens），有 replace 时追加一次精修调用。ZCode 原生同样按回合触发、默认开启，但用最多 5 轮的工具子代理，通常比本插件更贵。压成本可选：`autoExtractMinIntervalMs: 300000`（默认值，5 分钟合并一次）、`autoExtractMaxChars: 12000`、`autoExtractToolChars: 4000`、`autoExtractProvider`/`autoExtractModel` 填便宜路由，或 `autoExtract: false` 完全关闭（退回模型自己 `memory_save`）。旧的 60 秒一次提示是 `autoRemember`，默认已关。
- **自动召回的成本与边界**：`autoRecall` 默认关；开启后每个合格真人输入会多一次选择器调用（清单受 `autoRecallManifestChars` 约束，默认 16k 字符；107 条实测清单约 20k，会裁到最新约 90 条）。**钱几乎全在清单输入**：输出只是 10–30 token 的行号。若输出被 `max-tokens` 截断且抢救不出完整行号，会用双倍预算（800 → 1600）重试一次，即极端情况下每轮最多两次调用；能抢救出部分行号时不再重试。召回把最多 5 条正文（单会话 ≤61,440 字符）追加进历史。**自动召回只看 mtime 最新、能装进清单预算的条目；更老的记忆不会被 selector 或关键词兜底看到**（仍可用 `memory_recall`/`memory_read` 手动读）。选择和注入是追加式消息，不打断 system 前缀缓存，但会随历史重新发送。压成本：填 `autoRecallProvider`/`autoRecallModel` 用便宜路由（并优先用非思考模型，选择器不需要 reasoning）、调小 `autoRecallManifestChars`/`autoRecallPerFileChars`/`autoRecallTotalChars`/`autoRecallMaxFiles`，或只在设置页临时打开。**隐私**：清单里的文件名、type、时间、description **与本轮用户输入（query，截到 2000 字符）**会发给选择器路由；**默认回退链是 `autoRecallProvider/Model` → `autoExtractProvider/Model` → 会话当前模型**，不显式配第三方路由也会发给会话模型，只有关掉 `autoRecall` 才不外发。原生 ZCode 的 `semantic-recall` 分支在本构建里是硬编码不可达（`kV=scc(false)`）；插件是等价自研，不是逐行移植。
- **抽取门槛**：用户文本少于 3 词不抽取；中文按「字数/2」估算，约 6 个字才算达标，极短但含事实的指令可能不触发。自动抽取只做精确目标匹配（slug / name / 索引标题），不会因标题是子串而写进别的记忆。`op:"replace"` 只应在用户明确纠正错误事实时出现（集成提示词里已约束），replace 是唯一会整段替换正文的路径，update 永远只合并不覆盖。
- **编码策略（写读不对称）**：读取仍兼容 GBK/BOM（`readText` 宽松解码，只看不改）；但任何**改写**（`memory_save/update/delete`、自动抽取的 create/update/replace、`memory_reindex`）都要求目标是 UTF-8 无 BOM，否则拒绝改写并提示先转码——零依赖无法输出 GBK，`readText→atomicWrite` 等于静默重编码。改写沿用原文件行尾（CRLF 更新后仍是 CRLF），索引同样按原 EOL 追加；归档保存在 `<project>/_archive`，保留原始字节。
- **promptStyle 与预算键**：默认 `native` 逐字符对齐原生（英文 Memory 段 + 原生索引/WARNING）。`indexBudgetChars` / `indexMaxLines` 在两种风格下都生效，且**默认值就是原生值**（200 行 / 25k），所以不配置时输出不变、对齐不破；显式调小/设为 `0`（不限）时 native 也会跟着变。注入文本为英文；需要中文指引、跨 scope 总预算或各 scope 绝对目录时设 `promptStyle: "plugin"`。索引超限时的取舍见 `indexTruncateOrder`。
- **工具型抽取的成本**：默认最多 5 轮，简单回合第一轮就给最终 JSON（仍是 1 次调用）；只有模型主动调用工具时才追加调用（每轮一次，单轮最多 6 个并行工具）。可用 `autoExtractNativeTools: false` 回到「单 JSON 动作」多轮，或 `autoExtractToolAgent: false` 回到单次 JSON（上限 autoExtractMaxWrites，默认 5 条），或用 `autoExtractAgentRounds` 调低轮数。
- **persistent agent memory 是另一套子系统**：它写入 `<cwd>/.zcode/agent-memory[-local]/<agent>` 或 `<agentMemoryStorageRoot>/agent-memory/<agent>`，与 MEMORY.md 的 `memory_save/recall` 互不共享；默认关，开启后由模型用 Write/Edit 直接维护，插件只注入提示与索引。
- **native 注入位置是近似**：插件复刻的是原生 `# Memory` 段与 `Contents of …` 索引块本身；原生把索引块放在 meta_user 的 instruction-files 汇总里并带 `Codebase and user instructions are shown below…` 前言，插件走 `systemPrompt.context`（动态 user 快照，v0.10 起默认；老行为是 systemPrompt 段），与原生同样在 user 侧、但不是同一个注入点，也不注入 `global` 以外的原生 instruction 文件。文本逐字符、位置不同。
- **快照是追加、不是替换**：DSH 在 context 变化时把新快照作为一条新 user 消息追加，旧快照留在历史里（新快照 intro 声明替代旧值）。所以**触发次数**才是成本：v1.3.0 起默认 `indexRefresh:"session"`，会话内不再因索引微变重发（实测记忆单独驱动的重发 19 次，剔除已停用的灵枢后占当前重发的 22.6%），代价是本会话后台新抽取的条目不进索引（正文仍可 `memory_read`/`memory_recall` 拿到），下个会话或 compaction 后可见；要恢复「随时刷新」设 `indexRefresh:"change"`。另可 `promptChannel:"system"` 回到 system 段（不占历史，但索引一变就失效前缀缓存）。
- **状态文件并发**：`_extract-state.json` 的读-合并-写不是跨进程事务；两个 DSH 进程同时写同一 memoriesRoot 时，`cursorBySession` 可能丢一次更新。影响是「可能重抽」而非「误跳」，未加锁（诊断文件，加锁成本高于收益）；读失败时放弃写入，避免整份状态被空对象覆盖。
- **forget 是两阶段**：工具代理里的 `forget` 只确认目标，真正归档在最终 writes 里执行；这样模型中途 abort/超时/轮数耗尽不会删掉记忆。最终 writes 的 forget 与 create/update 共用一次锁，索引写失败会回滚原文件。
- **跨进程锁的真实边界**：ZCode 原生**没有记忆锁**（本机 `zcode.cjs` 里只有 Write/Edit 直写与原子写文件，无 lock 文件），因此“与 ZCode 共享锁”无法单向实现。插件自己用目录锁（跨 DSH 进程），并在改写前做乐观并发检查（内容与读取时不一致就放弃），把丢失更新的窗口压到最小，但不能消除 ZCode 侧的无锁写入竞态。
- **索引追加 vs 整文件重写**：`memory_save` 的新索引行走 `O_APPEND` 纯追加，能防住**并发追加型写者**（实测 200 次 save 与 260+ 次外部追加 0 丢失）。它防不住**整文件重写**：ZCode/模型的 `Write`、`Edit` 与 `memory_update/delete/抽取` 都是读-改-写，恰好在 append 之后重写就会丢掉刚追加的行；停止外部写者后 `memory_reindex` 能收敛（补行/删悬空/去重）。原生 ZCode 同样没有锁，存在相同问题。
- **写授权只覆盖文件工具**：默认 `grantScope:"dirs"`（v0.12）只授**当前项目 memory 目录 + global memory 目录（injectGlobal 时）+ agent memory 目录**，对齐原生 `cCt`；`grantScope:"root"` 可放开到整个 `memoriesRoot`（v0.11 行为，便于模型直接编辑跨项目记忆）。dirs 模式下项目目录尚不存在时先不授（不建空目录，避免破坏 fallbackCwd），`memory_save`/`memory_update`/`memory_delete` 成功后**立即补授**（v0.12 复查修复：不再等下一个 `agent/status`，规则段「save 后即可直写」因此成立）；若仍被拒，继续用 `memory_save` 写入。read-only 会话模式不生效（正确行为），Windows 上也只有 harness 文件工具（Read/Write/Edit）遵守，`bash`/`pwsh` 进程权限不变。子代理不授予；`enabled`/`writeEnabled` 关闭即撤权。
- **敏感段守卫（v0.11）**：对齐 `zcode.cjs` 的 `k5a`/`T5a`/`x5a`——记忆根内相对路径的任一段归一化（小写、去 bidi/零宽/ufeff、取 `:` 前、去尾部 `.`/空格）后命中 `.git`、`hooks`、`node_modules`、`.zcode`、`skills`、`commands`、`agents`、`.cargo` 等即拒绝：`memory_update/delete` 的 `rel`、抽取的 create/update/forget 目标、`write/edit/apply_patch` 直写（主代理也拒）、直写补戳、`memory_reindex` 补行都覆盖。比原生多收 U+200B（ZWSP），其余逐字符一致。守卫只看记忆根内的 rel，不会误伤 `<cwd>/.zcode/agent-memory*` 这些授权目录本身。
- **没有写工具时的只读降级**：`ctx.tools.schemas(agent)` 里没有 `write`/`edit`/`apply_patch` 时，native `# Memory` 段与 agent memory 段都换成为只读说明（不再出现「用 Write 直接写」），也不注入 Notes 与保存规则；memo key 含工具集，避免同 cwd/preset 的不同权限会话在 200ms 内串文本。拿不到 `schemas`（老版本 DSH）时按「可写」处理，保持旧行为。
- **敏感段只读侧也隐藏**：`walkMd` 跳过敏感段目录，所以升级前已经位于 `memory/config/`、`memory/agents/` 等目录里的文件不会出现在 `memory_list`/`memory_read`/`memory_recall`/索引里；`memory_reindex` 也会清掉指向它们的索引行（与写入侧的拒绝保持一致）。需要找回这类文件请直接看文件系统并把内容搬到合法目录。
- **抽取 system 的最小预算**：v0.11 的抽取 system 约 4.0–4.4KB；把 `autoExtractMaxChars` 设到 ≤4.2k 时 system 本身就会超出该预算，对话部分只剩 200 字符托底。需要更小预算时请接受这一下限，或改小 `autoExtractMaxMessages` 而不动 `autoExtractMaxChars`。
- **升级注意（v0.11）**：`autoExtractMaxMessages` 默认 24→48，抽取 prompt 会比 v0.10 多带约一倍的对话（`autoExtractMaxChars` 仍是硬上限，超了从尾部优先裁）。native 注入段新增 `# Memory, notes and feedback`（只读模式不加），索引前缀因此变化一次，缓存放冷。
- **升级注意（v0.12）**：
  - 规则段（`# Memory`/Notes/中文指引/agent memory 提示）从 `context` 快照移回 **system section**（`zcode-memory-rules`）；system 前缀会变化一次。索引仍在 context。
  - 项目记忆默认改为**精确哈希**：以子目录为 workspace 的会话不再自动看到祖先目录记忆。需要旧行为请设 `ancestorLookup: true`（命中会标注「来自祖先工作区」）；`fallbackCwd` 现在只按精确哈希解析，并作为**只读次级项目 scope 常驻**（子会话保存自己的记忆后，父工作区记忆不会消失）。
  - 写授权默认收窄到实际 memory 目录；需要跨项目直写设 `grantScope: "root"`。
  - 单回合超过一个窗口（默认 48 条）时会在**同一次 idle 的 maintenance 内续抽**（最多 12 窗 / 300 秒，缓冲保留 12×窗口的未抽取消息）；每窗只把游标推进到真正进入 prompt 的前缀，触顶后剩余区间不推进游标，记为 `backlogCount`/`backlogThroughSeq` + `lastLimit`，`memory_status` 与 `/memory status` 都显示「续抽触顶（原因）」和「还有 N 条积压待续抽」，下一回合或进程重启后的 seed 恢复继续。失败/abort 也会保留已完成窗口的写入计数与剩余积压，`lastPoison.throughSeq` 指向真正失败的窗口末条。
- **升级注意（v1.0.0：索引 / 召回 / 抽取默认值）**：
  - **索引截断策略默认改为按 mtime 保留最新**（`indexTruncateOrder: "newest"`）：只有 MEMORY.md 超过 `indexMaxLines`（默认 200 行）或 `indexBudgetChars`（默认 25,000）时才可见变化；想严格逐字符对齐原生（保留前 N 行、丢掉最新条目）设 `indexTruncateOrder: "native"`。
  - `promptStyle: "native"` 现在也读 `indexBudgetChars` / `indexMaxLines`（默认值不变，已写过这两个键的 profile 会开始真正生效）；这两个键与 `indexTruncateOrder` 同样作用于 agent memory 的 `## MEMORY.md` 索引。升级后第一轮索引快照文本可能变化一次（前缀缓存放冷一次），属预期。
  - **自动抽取默认改为 5 分钟合并一次**（`autoExtractMinIntervalMs: 0 → 300000`）：间隔内完成的回合不抽取，`memory_status`/`/memory status` 会显示「跳过（interval）」，**跳过不是出错**；被跳过的消息留在游标之后，间隔过后一次性抽取。积压达到一个抽取窗口（`autoExtractMaxChars`/`autoExtractMaxMessages`）时会**提前强制抽取**，所以正常使用不会因为合并而丢消息；只有 5 分钟内积压超过 3× 预算（72k 字符 / 576 条）才会记账丢弃（`memory_status` 的 `droppedUnextracted`）。失败重试不受该间隔限制；要回到 ZCode 原生的每回合都抽就设 `0`。
  - **预算默认值下调**：`autoExtractToolChars` 12000→6000、`recallBodyChars` 4000→2500、`recallTotalChars` 10000→6000。要用更长的正文/更多工具回灌时显式调大。
  - **单条记忆正文上限 6000 字符**：`memory_save` / `memory_update` 显式传超长 `body` 会被截断并在返回消息里提示（抽取路径一直是这个上限；「replace 精修」给模型看的旧正文窗口另限 12000）；只改 `description`/`type` 时不会动既有正文。
  - **召回门槛改为相对匹配率**：`minMatchRatio`（默认 `0.5`）取代绝对分阈值；`minScore` 降为可选的绝对分下限（默认 `0`）。两字词只命中单一字段现在能召回（旧版 `4×0.45 < 3` 必漏）。**旧 profile 里显式写过 `minScore: 3` 的请删掉那一行**，否则它仍会作为绝对分下限生效：对高频词（或多个条目都含该词）会重新全部漏掉；唯一词因为 IDF 有加成，分数可能仍过 3，未必漏。排序另加 IDF / 正文长度归一 / 温和时效；同义词扩展只补召回、排序打折。分数数值含义随之变化，别拿旧分数做对比。
- **升级注意（v1.3.0：索引按会话冻结）**：默认 `indexRefresh: "session"`——会话内只有新会话、compaction（`surface.contentGeneration` 变号）、`memory_save/update/delete/reindex` 成功、或模型直写记忆根内的 `.md` 才重读 MEMORY.md；autoExtract 回合末尾写库、外部进程（ZCode 直写 / 另一个 DSH 进程）改动**不再**触发新快照。收益口径是「记忆单独驱动的重发 19 次」（剔除已停用灵枢后占当前配置下 84 次重发的 22.6%），**不是**「注入量砍掉四分之三」；代价是**本会话后台新抽取的记忆不立刻出现在索引**（正文仍可 `memory_read`/`memory_recall`/`memory_list` 拿到），下个会话或压缩后可见。需要旧行为设 `indexRefresh: "change"`。升级后第一轮快照文本可能变化一次，属预期。
- **冻结期的日期行会跨天不变**：`promptStyle:"plugin"` + `writeEnabled` 时索引段带「今天是 …」，冻结模式（默认）下它在同一会话里不刷新，跨零点的长会话需要以 `dsh-time-context` 之类的时间快照为准；native 风格的 `injectDate` 段同理（默认关）。
- **G2 重启恢复依赖 `session.snapshotEvents()`**：DSH 恢复会话时把持久化日志作为 seed 装进 session（`seq < firstLiveSeq`），插件在首个 `turn-stopping` 从 seed 段补缓冲；没有持久化游标时只回看最近一窗（避免把陈年历史全部送进模型），有游标时只补游标之后。该 API 在 DSH 里标记为 deprecated；缺失时静默不恢复（不会假装恢复）。
- **flow-map 补戳是窄支持**：只处理「单行 flow map + 值全是标量」（`metadata: {type: user}`），会展开成块式再补 `node_type`/`originSessionId`；嵌套（`tags: [a, b]`）、多行 flow、空值、YAML 指示符、注释一律整文件跳过。已带齐戳的文件不会被重写。
- **真工具路径的运行时失败**：路由接受 `tools` 但持续返回 `finish=error/max-tokens` 时不会自动降级（避免把瞬时故障误判为不支持）；游标不推进、按退避重试，可在 `/memory status` 看到 `lastError`。确认路由不支持 tools 后设 `autoExtractNativeTools: false`。旧版 DSH 的单调用 `execute` 形状会被自动探测并永久退回 JSON 模式。
- **超长记忆不 replace**：旧正文超过 12,000 字符时 `replace` 直接跳过（`replace target too long`），避免只看到截断后的旧正文就整段覆盖、丢掉尾部事实；`update`（只合并）不受此限制。
- **子代理隔离只到工具层**：`memory_*`、`memory_reindex`、`write/edit/apply_patch` 写记忆根都会拒绝，但 `bash`/`pwsh` 重定向、`run_code` 这类任意代码无法在插件层可靠解析；读类工具也不拦。要更强隔离，应在 DSH 的沙箱/文件系统策略层限制，而不是靠记忆插件。
- **依赖 `dsh-llm`**：`inject` 声明了 `llm`；没有挂载 dsh-llm 的最小 profile 会连只读记忆一起不加载（DSH base profile 都带 llm）。
- **设置页只覆盖开关与清单**：`settings.section`（`client.js`）提供总开关、自动召回开关与只读清单；`Config` 的其它参数仍需改 profile。
- **查看器是静态导出**：`/memory export` 生成 HTML（所有工作区 + 搜索 + 正文预览），不是 ZCode 那种内嵌面板。
- **召回以「索引 + memory_read」为主**：口语直查 `memory_recall` 的 top-3 约 70–85%，靠索引标题辨认 + 模型改写查询兜底；不是向量检索。
- 同一 query 不去重：重复调用会重复返回。
- 哈希：Windows 下路径小写 + 反斜杠；macOS/Linux 保留原大小写（未使用 `workspaceIdentity` 时与 ZCode `zcode.cjs` 一致）。
- 自动抽取与 ZCode 可能同时写同一记忆目录；插件用目录锁 + 原子写 + 锁内重读索引，但 ZCode 不参与这把锁，极端并发下仍是最后写入者生效。
- **嵌套 junction/symlink 明确不支持**：`projects/<name>`、`memory`、`global` 等目录链任一级是链接都会在读、写、设置页、查看器一致拒绝（历史行为是读侧部分跟随，已收口）。要共享同一记忆库，请把根直接配成目标真实路径，或把 `extraReadRoots` 指向真实路径。
- **自动抽取的原生工具通道仍能看到外部只读/fallback 记忆**：抽取清单与写入已经严格限定在 cwd 项目（`strictProjectPool`），但工具代理调用的是真 `memory_list/recall/read`，它们按读作用域会看到外部条目。最坏结果是抽取器把外部事实重复写到主根，不会写穿外部库。
- **设置页 offset 翻页在库实时变化时仍可能重复/漏条**：客户端按 `workspaceId+rel` 去重能压住重复，但页间新增/删除可能让某条暂时看不到；刷新即可看到最新快照（GET 有 3 秒指纹缓存）。

## 交接

工程细节、踩坑、测试与审查流程见 [HANDOFF.md](./HANDOFF.md)。
