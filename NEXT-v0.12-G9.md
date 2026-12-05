# G9 设计小记：规则回 system，索引留 context

目标（NEXT-v0.12 §2 G9）：对齐原生 `J8n`——`# Memory` 是 **system 段**（cacheHint dynamic）；插件 v0.10 起把
整个段（含规则/Notes/agent memory）塞进 `systemPrompt.context` 的 user 快照，模型对「规则」的遵循弱于 system。

## 拆分

| 注册 | 通道 | 内容 | 稳定性 |
|---|---|---|---|
| `zcode-memory-rules` | `systemPrompt.section`（order 8890） | native：`# Memory` header + Notes + agent memory 提示体；plugin：中文指引（除索引/日期） | 只依赖配置 + cwd + preset + 工具集 |
| `zcode-memory` | context（order 155）/ section 回退（8900） | native：`Contents of <MEMORY.md>` 块；plugin：`### …索引` 块 + 日期行；两者都含 agent memory 的 `## MEMORY.md` | 随文件变化 |

- 规则段**绝不含**索引/mtime/日期；索引段可以随便变。
- memo key 拆两套：规则段 key 去掉各 MEMORY.md 的 stat 部分（仅配置/cwd/preset/工具集），索引段沿用完整 key。
- `writeEnabled=false`：规则段只有只读 header（无 Notes、无 agent memory 提示），索引段仍注入（可读）。
- 子代理 / disabled / 无 cwd（除 user scope）：两段都为 ""。
- `promptChannel:"system"`（老 DSH 无 context）：索引退化为 section，name 不变。

## 缓存影响

- 规则段文本在整个会话内恒定（除非配置/工具集/preset 变）→ system 前缀不被打断。
- 索引段仍是 user 快照，只追加不替换（README 已写明 token 只增）。
- 日期行（plugin 风格 / injectDate）落在索引段，不进 system。

## 兼容

- `buildNativeMemorySection` / `buildAgentMemorySection` 拆为 rules + index 两个构建器；旧名字不再导出使用。
- 测试：`prompt-split.mjs` 新增（对 16fb03b 必 FAIL）；`smoke`/`func`/`memory-notes`/`context-memo` 改为跨段断言。
