# dsh-zcode-memory v1.2.0

新增 `extraReadRoots`：DSH 可以把记忆写在自己的目录里，同时**只读**接入 ZCode 的记忆库。随功能一起完成了四路只读审查（P1 全修）与 P2 收口。

升级方式：`link:` 安装改 `index.js` / `client.js` 后**整进程重启 DSH**；设置页里确认 `memoriesRoot` 与 `extraReadRoots` 生效。

## 新功能

- **`extraReadRoots`（额外只读记忆根）**：每项是字符串（跟随当前 cwd 精确哈希）或 `{ root, cwd, identity }`（再加一个指定工作区的项目库）。
  - 参与注入、`memory_recall` / `memory_read` / `memory_list` / `memory_status` 与设置页展示；条目带 `readOnly:true`。
  - `memory_save/update/delete`、自动抽取、`memory_reindex` **永不写入**外部根；`write/edit/apply_patch` 直写也会被 pre-execute 拒绝。
  - 外部库精确命中某名字时，`memory_update/delete` 不再 fallback 到主根的“标题近似”条目（避免静默改错主根记忆）。
  - 同一事实在主根与外部各存一份时，`memory_recall` 只返回一份，且**优先可写主根**（外部副本 mtime 更新也不会顶掉主根）。
  - `plugin` 风格的跨 scope 预算顺序：主根项目 → 主根 global → 外部项目 → 外部 global，预算耗尽打 WARNING。
- **`externalLabel`**（默认 `"ZCode"`）：外部只读根的来源名，设置页/查看器/native/plugin 注入统一使用；多个外部根时设置页显示名带 8 位根 tag，同名工作区可区分。
- **`indexTotalBudgetChars`**（默认 `50000`）：native 风格的索引总额上限。各目录仍各自受 `indexBudgetChars` 限制，但合计不超过此值；外部根多时 context 不再线性放大。单项目/项目+全局的既有输出不变。
- **设置页**：外部条目显示虚线「只读」徽标；`counts` 新增 `readOnly` / `writable`（总数仍含只读）；`workspaceId` 带 `ex:<rootTag>:` 前缀；查看器 meta 同步显示「只读」。
- **`memory_status.dirs` 结构化**：从字符串数组改为 `{ dir, scope, readOnly, external, fallback, anchor }` 对象数组，不再靠 `[read-only]` 后缀猜。

## 修复（四路审查 P1）

- 外部只读库精确名 + 主根“标题近似”条目：`memory_update/delete` 不再静默改/归档主根错误记忆。
- 重复/重叠 `extraReadRoots` 归一化去重：counts 不翻倍，同一文件不同时“可写+只读”，客户端 key 不撞。
- native 风格外部 **global** 索引补 `Read-only ... global memory` 标注，不再与主根 global 同形。
- plugin 跨 scope 预算排序修正：外部项目索引不能把主根 global 整段饿死。
- symlink/junction 读侧口径统一：根目录是链接即拒绝，注入/读取/设置页/查看器一致。
- 直写 guard 的 roots 加入外部根并 deny。

## 性能与健壮性（P2）

- 设置页/查看器改用 `listWorkspaceDirs`，去掉 `listWorkspaces + addDir` 双走查。
- 设置页 GET 加「目录 + 各 MEMORY.md mtime/size」指纹缓存 + 3s TTL（索引变化立即失效；实测二次 GET 17ms）。
- `readText` 加 8MB 读取上限（截断切 UTF-8 边界并标注），避免异常大文件打满内存。
- 查看器正文单条 20k / 总量 4MB 上限。
- `memoriesRoot` 与外部 root/cwd 走 realpath 归一：8.3 短名/junction 别名判成同一目录，不重复扫描/计数。
- 空 cwd 会话：注入不再整段返回，global / `fallbackCwd` / 外部 `{cwd}` 与工具（list/status/read）可见性一致；规则段仍要求 cwd。

## 行为变化

- `memory_status.dirs` 由 `string[]` 改为结构化对象数组（消费该字段的脚本需同步调整）。
- 默认 native 索引总额上限 50k；单项目或“项目 + 全局”场景输出不变。
- 设置页 `counts.total` 语义不变（含只读条目），新增 `readOnly` / `writable` 拆分。

## 测试

`npm test` **28 套全绿**。新增 `tests/extra-read-roots.mjs`：

- 审查回归 R1–R12：同根去重、P1-1 防误伤、save 跨根判重、reindex 隔离、类型容错、native global 标注、plugin 预算、readOnly 透传、跨根去重、identity、直写 guard、workspaceId 前缀。
- P2 回归 P2-A～P2-E：counts 拆分、`externalLabel`、多外部根同名、空 cwd 可见性、native 总额预算。
- `client-bundle` 覆盖只读徽标与多类名节点。

## 已知边界

- 外部根只读：不建目录、不回溯祖先、不做写目标；根目录是 symlink/junction 时拒绝。
- 设置页缓存 TTL 3 秒：外部进程直接改写正文但索引没动时，页面最多 3 秒后可见。
- `externalLabel` 只改“外部来源”文案，插件自身的 ZCode 兼容身份文案不变。
