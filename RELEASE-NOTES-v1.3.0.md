# dsh-zcode-memory v1.3.0

**索引按会话冻结**：注入段不再为索引微变重发，autoExtract 回合末尾写库不再打断上下文快照。依据是 2026-12-06 的四路调研（210 个本机会话 / 13,298 步）：`zcode-memory` 段占全部 context 注入字符 7.50%；**因它单独变化而触发的快照重发 19 次**（全量 383 次有变化的重发，占 5.0%；剔除 2026-11-13 已停用的灵枢后是 84 次里的 19 次 = 22.6%）。本版把「什么时候重发」从「文件一变就发」改成「会话边界发」。

> 口径说明：调研文档 §2.3 的「28 次」是**该段出现在多少次快照里**，不是它触发重发的次数。本版按后者计。383 次里 299 次由 `lingshu:session-window`（灵枢，已停用）驱动，副产物是提醒：现在的第一大驱动是 `app:web-surface`（50 次），不在本仓库。

## 变更

- **`indexRefresh`（新配置，默认 `"session"`）**：注入的索引文本按 `session.header.id` + `session.surface.contentGeneration` 冻结，另叠一个「本会话写记忆次数」：
  - `contentGeneration` 在 compaction（replace / 图片省略）时变号 → **自动 reseed**；
  - `memory_save` / `memory_update` / `memory_delete` / `memory_reindex`（`written>0`）成功后 bump → 模型刚存的条目**下一次求值即可见**，规则里「保存前先查索引去重」不失效；
  - **模型绕过工具直写**（`write`/`edit`/`apply_patch` 落到记忆根内的 `.md`，含 `MEMORY.md`）也 bump（`tools/post-execute` 里按实际落点判定，与 `stampExternalWrites` 开关无关）；写记忆根之外的文件不 bump；
  - **autoExtract**（回合末尾后台写库）与**外部进程**（ZCode 直写、另一个 DSH 进程）改文件**不** bump —— 这正是省下来的部分；
  - `indexRefresh: "change"` 回到 v1.2.1 行为；取不到 `session.header.id`（老宿主 / 测试）时**不冻结**，退回每次重读。
  - 冻结缓存每实例上限 8 条（≈8 × 索引体积），epoch 表上限 32 个会话，不会随进程运行时间增长。
  - **epoch 进 memo key**：写成功后 200ms 内的求值也拿到新文本（`MEMORY.md` 的 mtime/size 可能恰好没变）。
- **写工具注入 hook**：`registerWriteTools(ctx, readCfg, { bumpIndexEpoch })` —— 冻结状态按 apply 实例隔离，不用模块级全局变量（同进程多 profile/测试不会串）。
- **配置进 memo key**：`indexRefresh` 纳入 `promptMemoBaseParts`，200ms memo 不会把两种模式的文本串给对方。

## 行为变化（升级须知）

- **本会话后台新抽取的记忆不进索引**。正文仍可 `memory_read` / `memory_recall` / `memory_list` 拿到；下个会话或 compaction 后出现在索引里。这是本版换取「快照不重发」的代价，若要旧行为设 `indexRefresh: "change"`。
- 升级后第一轮快照文本可能变化一次（前缀缓存放冷一次），属预期。
- 只读语义不变：`extraReadRoots`、fallback、agent memory 的注入/预算/裁剪完全没动。

## 数值（同一份 210 会话数据复算，2026-12-07 复核）

| 项 | 值 |
|---|---|
| `zcode-memory` 段占全部注入字符 | 7.50%（133,869 / 1,784,663） |
| 外部只读库占全部注入字符 | 3.55% |
| 记忆段出现在多少条快照里 | 29 条（593 条快照中的 6 个会话） |
| **因记忆段单独变化触发的重发** | **19 次**（全量 383 次有变化的重发 → **5.0%**）；另 2 次与别段一起变，冻结后仍重发 |
| 剔除已停用的灵枢后 | 84 次重发里 **19 次 = 22.6%**（当时第二大驱动；第一是 `app:web-surface` 50 次） |
| 省下的注入字符 | 120,448 字符（那 19 次重发的整条快照合计） |

真正的大钱不在本插件：**会话中途改 prompt 前缀**占账单 8.97%（中途换模型 14 次、MCP 工具增删、`+/-ask_advisor` 等），是 TTL 严格损失的 13 倍。使用侧结论是「会话开头把模型 / 预设 / 工具面一次定好」。

## 未做（有意的）

- **静态外部索引拆进 `systemPrompt.section`**：调研列为 P1，但实测收益极小（外部块只在 7 次快照里出现，全量 3.55%），而一旦外部库在会话中途被写（本布局里 DSH 自己的记忆根就是外部根），system 段一变会**整段前缀失效**，比尾部重发贵一个量级。冻结已经消掉了它想省的那部分重发，故不做。
- **保活 ping**：收益/成本 0.10–1.10（2min → 60min），负收益。
- **行级 diff 注入**：只省 6.2% 总注入，代价是 81.6% 的条目出现次数消失。

## 测试

`npm test` **29 套全绿**。新增 `tests/index-freeze.mjs`（6 组 / 27 条断言）：

- 默认冻结：后台/外部直写 MEMORY.md → 注入段**逐字符不变**；
- 工具写：`memory_save` 后立刻可见、`memory_delete` 后立刻消失；
- `surface.contentGeneration` 变号 → reseed，外部写入的条目随之出现；
- 换会话重建；无 `session.header.id` 不冻结；子代理仍不注入；
- 配置热更（`keepIndexLinks` 翻转）→ reseed，冻结不会把旧配置焊死；
- 模型 `write` 直写记忆根内 `.md` → `post-execute` 触发 reseed；写记忆根**之外**的 `.md` 不 reseed；
- `indexRefresh: "change"` 保持 v1.2.1 的「每次变化都重读」。

`tests/prompt-split.mjs` 第 2 例按新契约改写：直接 append 不再刷新 context（规则段仍断言逐字符不变）。

## 本机部署（不随发布）

`D:\DeepSeek-DSH\profiles\desktop\cordis.patch.yml` 的 `zcode-memory` 段追加 `autoExtractMinIntervalMs: 900000`（5 → 15 分钟；调研实测抽取次数全体 −15.7% / 插件会话 −30.8%）。这是配置项，不改插件默认值。

发布：GitHub only（tag/release `v1.3.0`）。
