# v1.5.0 — 结构、CI 与分发修复

> 2026-12-07。此版本主要回应外部评审的三类问题：单文件 + 零 CI、索引条目容量、召回命中率口径。功能行为默认不变（新增一个可选配置）。

## 结构：单文件 8,595 行 → `index.js` + `lib/` 13 个模块

- `index.js` 只保留 `name` / `inject` / `apply` 与 prompt memo 组合（约 620 行），其余按职责拆到：
  `base`（配置/路径/编码/调试）、`state`（跨模块可变状态与在途 abort）、`index-render`（原生索引渲染）、
  `memory`（解析/收集/召回打分）、`write`（写入协议/锁/敏感路径）、`settings-state`、`viewer`、`http`、
  `guards`（直写补戳/子代理守卫）、`tools`（写工具/命令/授权）、`extract`（后台抽取）、`autorecall`、`sections`（注入段构建）。
- 全部相对 import，**零依赖不变**；`node tools/check.mjs` 会拒绝任何裸包名 import。
- 跨模块可变绑定改为容器属性（`sandboxHooks.grant/refresh`、`runtimeState.fileHint`）：ESM 不允许给导入绑定赋值，这样拆分后语义不变。

## CI：30 套测试 + 覆盖率 + 包内容审计

- `.github/workflows/ci.yml`：
  - Node 20 / 22 / 24 × Ubuntu，Windows × Node 22（含 `TZ=Asia/Shanghai` 与 `UTC` 两种时区）；
  - `node tools/check.mjs`（`node --check` 全文件 + 零依赖 import 守卫 + `package.json files` 含 `lib/`）；
  - `npm test`（30 套，串行）；
  - `npm pack --dry-run`（确认发出去的文件齐全）；
  - 独立 coverage job：`c8` 统计子进程，阈值 lines ≥80 / functions ≥80 / branches ≥65（当前 85.4 / 86.9 / 71.8）。

## 索引：单行按原生「约 200 字符」封顶

- `indexLine` 从「描述固定截 160」改为**整行 ≤200 字符**：标题/路径更长时自动压缩描述。
- 25,000 字符预算下，单行从平均约 288 字节降到 ~200，可容纳条目从 ~87 提升到 ~120；
  旧记忆更晚被 mtime 裁剪，缓解「一两个月后索引里看不到旧条目」。
- 新增 `tests/index-budget.mjs` 第 10 组：长描述保存后索引行 ≤200 且描述仍有内容。

## 自动召回：`keyword` 选择器 + 命中计数

- 新配置 `autoRecallSelector: "auto" | "keyword"`（默认 `auto`，行为不变）。
  `keyword` 完全跳过模型，本地打分毫秒级返回，适合「想提高注入率」而不是语义精度的场景
  ——选择器通常要 1–3 秒，单步回答的回合经常等不到注入。
- 新增进程内计数 `autoRecallStats`（`turns` / `injected` / `files` / `selectorFailed` / `keywordHits` / `lastInjectedAt`）：
  - `GET /dsh-zcode-memory-api` 与 POST 响应都返回；
  - `/memory status` 显示「N/M 次输入注入（x%），共 K 条正文」。
  分母只算真正跑过召回流程的真人输入（短输入/斜杠命令/子代理已排除），可直接核对「注入率为什么低」。
- `tests/auto-recall.mjs` 新增 Z 组：keyword 模式不得调用模型、注入成功、计数 +1。

## 文档

- README 从 65 KB 收敛到约 19 KB：顶部新增「快速开始」与成本/限制速览；
  完整配置表与对齐度移到 `docs/CONFIG.md`，限制/升级注意移到 `docs/LIMITS.md`，实测记录移到 `docs/VERIFICATION.md`。
- README 明确写出取舍：抽取是「少而准」，召回默认是「低频高精度」，不是每轮都注入。

## 分发

- 这是自 1.1.2 以来第一次把 1.2.0–1.5.0 的全部功能发布到 npm：`extraReadRoots`、索引按会话冻结、自动召回、设置页双开关等。
- 版本仍是零依赖、无构建；`files` 增加 `lib`。

## 验证

- `npm test`：30 套全绿（`npm test` 退出码 0）。
- `node tools/check.mjs`：45 个文件语法通过、15 个运行时入口 import 合法。
- `c8`：Statements/Lines 85.43%，Functions 86.93%，Branches 71.80%。
- 桌面/headless 端到端行为未改；`autoRecallSelector` 默认 `auto`，不配置即与 v1.4.3 等价。
