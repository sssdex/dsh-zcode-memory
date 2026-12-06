# dsh-zcode-memory v1.2.1

v1.2.0 四路复检的**发布阻塞修复版**。v1.2.0 的 `extraReadRoots` 主路径可用，但复检发现 6 个 P1（其中 junction 与直写 guard 两族是 v1.2.0 新引入的回归），本版全部修复并补齐回归断言。建议所有 v1.2.0 用户升级。

## P1 修复（发布阻塞）

- **A. 嵌套 junction/symlink 读/写不一致**：`projects/<name>`、`memory`、`global` 任一级是链接时，读（注入/list/status/设置页/查看器）与写（`memory_save/update/delete`、reindex）现在**一致拒绝**，不再出现“保存成功但读不到”或“写穿外部库”。`findDirByHash` 改为遍历**所有** `-hash` 候选，遇到无效目录继续找有效目录。
- **B. 与主根重叠的 `extraReadRoots` 误伤主根写入**：归一化阶段直接丢弃“等于主根 / 位于主根内 / 包住主根”的根；直写 guard 再兜一层“主根优先”，主根 `.md` 不再被误判成外部只读。
- **C. 别名路径绕过直写 guard**：候选路径与 roots 两边都做 realpath 归一（新建文件用 realpath(父目录)+basename）后再比较。junction / 8.3 短名写外部库或 `writeEnabled=false` 下写别名路径都会被拒绝；补戳/`isMemoryWriteCall` 同步。
- **D. `fallbackCwd` 精确名仍被模糊匹配误伤主根**：`externalExactMemory` 泛化为 `readOnlyExactMemory`，外部根与 fallback 精确命中同名时，`memory_update/delete` 一律拒绝，不再 fallback 到主根的“标题近似”条目。
- **E. `indexTotalBudgetChars` 默认值改变既有输出**：默认改回 `0`（不限制），只有显式配置才启用总额；启用时按“主根项目→主根 global→外部项目→外部 global”排序，避免主根项目被裁。`promptMemoBaseParts` 补上 `indexTotalBudgetChars` / `externalLabel` / `extraReadRoots[].identity`。
- **F. `ex.cwd` realpath 改变哈希源**：`cwd` 保留 `resolve()` 后的**字面路径**参与 ZCode 哈希（与原生一致），realpath 只用于去重 key；别名工作区的外部库不再静默失联。

## P2 快修

- `memory_read` 与 `memory_recall` 统一“可写主根优先”：同 name+body 的只读副本不会顶掉主根副本；recall 在 `pick(topK)` **之前**按指纹折叠（`topK=1` 也正确）。
- fallback 条目在 `memory_list/read/recall`、`memory_status.dirs`、设置页、查看器统一标 `readOnly:true`（`source` 区分为 fallback），渲染行加“· 只读”。
- 查看器 `description/title/name` 也加封顶（500/300/200），避免大量超长描述把 HTML 撑爆。
- 设置页扫描缓存 key 补 `externalLabel` / `fallbackCwd` / `identity` / 多外部根标记；`multiExt` 改按**不同根数**判断，同一根配两个 cwd 不再无谓加 tag。
- `readText` 对 symlink 文件直接返回空（与 walk/写侧一致）；`MEMORY.md` 不再被 `statSync` 跟随。
- plugin 预算耗尽的 WARNING 不再把空索引目录算进“未注入段数”。

## 行为变化

- v1.2.0 里 `indexTotalBudgetChars` 默认 50000；本版默认 **0（不限制）**，既有输出恢复逐字节不变。需要总量上限请显式配置。
- 与主根重叠的 `extraReadRoots` 会被静默丢弃（配置无效项本来就不报错）。
- `memory_status.dirs` 仍是 v1.2.0 的结构化对象数组（`dir/scope/readOnly/external/fallback/anchor`）。

## 测试

`npm test` **28 套全绿**。`tests/extra-read-roots.mjs` 新增复检回归：

- P1-A：叶子 `memory` junction（读不可见 + 写拒绝 + 目标不变）、`projects/<name>` junction（设置/工具一致隐藏）、主根 `global` junction（写拒绝）、根内 junction 指向外部（直写 guard deny）、同哈希多候选（跳过无效目录找到真实目录）。
- P1-B：重叠根被丢弃、主根直写仍 allow。
- P1-C：外部库别名写 deny、`writeEnabled=false` 下主根别名写 deny。
- P1-D：fallback 精确名 update/delete 拒绝且主根近似标题不变；fallback 的 list/status/设置页 `readOnly:true`。
- P1-F：`ex.cwd` 按字面别名路径哈希仍能命中。
- P2：同根多 cwd 设置页物理去重、read/recall 可写优先、默认总额不裁剪。
- 测试 `hashFor` 按平台分支（win32 小写+反斜杠；POSIX 保留大小写），Linux/macOS 可跑。

## 已知边界（沿用/未在本版处理）

- 自动抽取的**原生工具通道**仍能看到外部只读/fallback 记忆（清单与写入已隔离，最坏只是重复建议，不会写穿外部库）。
- 设置页 offset 翻页在库实时变化时仍可能重复/漏条（客户端已去重，刷新可见最新）。
- 嵌套 junction 明确不支持：要共享库请配真实路径。

发布：GitHub only（tag/release `v1.2.1`）；npm 仍为 `1.1.2`。
