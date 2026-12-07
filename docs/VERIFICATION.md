# 实测与回归记录

> 本文件由 README 拆分而来，按版本累积（新在上）。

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
