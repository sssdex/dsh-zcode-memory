# v1.7.5 — 兼容 DSH 0.3.0

> 2026-12-14。维护到 DSH 0.3.0：修复 `ctx.tools.schemas()` 被移除导致「真工具抽取」静默降级的缺陷。

## 变更

- **恢复真工具抽取路径（DSH 0.3.0）**。DSH 从 0.2.3 起把工具执行器改成根注册表
  （`ToolRegistry`），`ctx.tools.schemas()` 已移除，改用 `ctx.tools.getAll(agent)`。
  本插件原先只调 `ctx.tools.schemas()`，在 0.3.0 上会被 try/catch 静默吞掉：
  `extractToolSchemas()` 返回空 → `runMemoryToolAgent()` 返回 null → 自动抽取一直退回
  「单 JSON 动作」多轮模式（能工作，但更慢、更费 token），只有开 `ZCODE_MEMORY_DEBUG`
  或对比请求形态才会发现。

  现在 `extractToolSchemas()` 与 `agentHasWriteTools()` 都优先用 `ctx.tools.getAll(agent)`，
  在更老的 DSH 上自动回退到 `ctx.tools.schemas()`，两代 API 单一代码路径。

- `agentHasWriteTools()` 同步修复：0.3.0 上此前恒返回 true（因为 `schemas` 不存在被当成
  「结构未知→按可达处理」），会让注入文案在缺写工具的会话里也宣称「保存后会出现」。

## 兼容性

- 运行版本：DSH `0.3.0-rc.1`（`Runtime.getVersion` 实测）。
- `engines.dsh: ">=0.2.2-rc.3"` 保持；0.3.0 满足该范围，老版本仍可用（走 `schemas()` 回退）。
- 已用 `cordis_inspect` 核对 0.3.0 的实际契约：`tools.register/include/get/getAll/setRoot/execute`、
  `systemPrompt.section/context`、`llm.stream` 的 chunk 形状、`session.snapshotEvents`、
  `sandboxPolicy.registerWritableRoot`、以及全部监听事件（`agent/created`、`agent/turn-stopping`、
  `session/event`、`tools/pre-execute`、`tools/post-execute` 等）均与代码一致。

## 验证

- `npm test`：35 个测试文件全部通过（`native-tools.mjs` / `native-tools-edge.mjs` 额外覆盖
  `getAll()` 新路径，其余用例继续覆盖 `schemas()` 回退）。
- 未改 `output` schema，无需另跑 `%TEMP%\schema-check.mjs`。
