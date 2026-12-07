# dsh-zcode-memory v1.4.0

**自动召回（ZCode semantic recall）**：每轮真人输入后，用一次轻量选择器从记忆清单里挑最多 5 条明确相关的记忆，把正文作为 `runtime-context` + `form=recall` 消息推进下一步（`next-step` inbox）。它补上了 ZCode 四层机制里插件缺失的那一层：索引常驻 + 按需读正文 + 回合后抽取 + **按查询自动召回**。

> 前提说明：本构建的 `zcode.cjs` 里 `semantic-recall` 分支硬编码不可达（`kV=scc(false)`）。本版是按 ZCode 的机制重写，不是逐行移植；选择器提示词、清单格式、注入消息都按 DSH 的接口重新实现。

## 变更

- **`autoRecall`（新配置，默认 `false`）**：开启后每个合格真人输入跑一次选择器。
  - 清单：`collect()` 全量（项目 + global + `extraReadRoots` 只读库），按 mtime 倒序取前 200 条；每行 `- [type] <rel> (<ISO mtime>): description`，对齐 ZCode `zCe`。
  - 选择器：`ctx.llm.stream` 单次调用，要求只回 `{"selected_memories":["<filename>", ...]}`；最多 `autoRecallMaxFiles`（默认 5）。
  - 正文：按整行裁到 `autoRecallPerFileChars`（默认 4096），旧记忆加「point-in-time，先核实」头（对齐 ZCode `memoryHeader`）；首条前加 `Retrieved for possible relevance — use only if it actually applies...`。
  - 注入：`agent.inbox.prepend("next-step", { role:"user", source:{ kind:"runtime-context", form:"recall" }, content:[{type:"text"}] })`。只在同一轮生效；`agent/turn-stopping` 会 abort 在途选择器并 `inbox.remove` 未领取的消息。
  - 预算：单会话累计 `autoRecallTotalChars`（默认 61,440，对齐 ZCode）；已召回的文件按真实路径去重，不重复注入。
  - 兜底：选择器失败/超时/没有模型路由时退回 `pick()` 关键词打分（同 `minMatchRatio` 门槛），不走空。
  - 跳过：总开关关闭、`autoRecall:false`、子代理会话、输入短于 `autoRecallMinChars`、斜杠命令、`<system-reminder>`、预算耗尽、没有可用记忆。
  - 模型路由：`autoRecallProvider/Model` → `autoExtractProvider/Model` → 会话当前模型。
- **设置页第二个开关**：`_settings.json` 新增 `autoRecall`（`null` 跟随 profile，true/false 覆盖），与 `enabled` 同文件、同 1s 跨进程刷新；关闭时立刻 abort 在途选择器。`GET/POST /dsh-zcode-memory-api` 扩展：`autoRecall` / `configAutoRecall` / `stateAutoRecall`，POST 接受 `{enabled?}` 或 `{autoRecall?}`（至少一个布尔，互不覆盖）。
- **审查收口（2026-12-07 外部审查 A/B/D/E）**：
  - **清单字符预算**：新增 `autoRecallManifestChars`（默认 16,000，0 = 不限）。107 条实测清单约 20k 字符；不设上限时 200 条最坏约 60k。描述同步截到 160 字符。预算耗尽后更老的条目不参与本轮（关键词兜底同口径）。
  - **跨 scope/跨根同名不串**：清单行改用唯一键 `main:<scope>:<rel>` / `ext-<根tag>:<scope>:<rel>`，选择器要求原样返回；裸文件名只在无冲突时兜底，冲突键直接丢弃（宁少勿错）。
  - **跨根镜像折叠**：同名 + 正文相同的只读副本只保留先出现的可写主根副本，避免同一事实注入两遍。
  - **compaction 重置**：`surface.contentGeneration` 变号时清空已召回集合（预算不重置，保护成本）。
  - **选择器预算**：`maxTokens` 400 → 800，给推理模型留出 JSON 空间。
  - 测试新增同名冲突、清单预算、claimed 清理、跨进程关闭 abort、镜像折叠五组。`npm test` 29 套全绿。
- **测试**：新增 `tests/auto-recall.mjs`（注入形状/去重/预算/短输入/换轮丢弃/回合撤回/关键词兜底/设置页双开关）；`client-bundle` 增加「两个开关」断言。`npm test` 29 套全绿（symlink 能力缺失那套 skip）。

## 升级须知 / 成本

- 默认 `false`，升级后行为不变。要开启：
  ```yaml
  - id: zcode-memory
    name: dsh-zcode-memory
    config:
      autoRecall: true
      # 可选：选择器走便宜路由
      autoRecallProvider: <provider>
      autoRecallModel: <model>
  ```
  或在设置页「自动召回（ZCode 式）」直接打开（写入 `_settings.json`）。
- 成本：每合格输入多一次选择器调用（输入约等于索引体量），并把最多 5 条正文（单会话 ≤61,440 字符）追加进历史。注入是追加式 user 消息，不打断 system 前缀缓存；但会随历史重发。建议用 flash 级路由。
- 与抽取的区别：召回是**只读**，不写记忆；抽取仍按 `autoExtract` 独立运行。
- 插件代码/页面改动需要**重启 DSH** 才加载；仅切换开关不需要。

## 回滚

把 `autoRecall` 设回 `false` 或在设置页关闭即可；不需要回滚代码。
