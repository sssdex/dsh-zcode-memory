# dsh-zcode-memory v0.12.0

对标 ZCode 原生实现的最后一轮差距补齐（G1–G9）与两项行为决策。

## 新特性

- **长回合续抽（G1）**：单回合一窗覆盖不完时，插件在**同一次 idle maintenance 内**继续切窗（最多 12 窗 / 300 秒），游标覆盖回合末尾；不再只抽最早 48 条而丢掉结尾结论。
- **重启恢复（G2）**：恢复的会话 seed 事件不会重放 `session/event`，插件在首个 `turn-stopping` 从 `session.snapshotEvents()` 的 seed 段补缓冲；有持久化游标时只补游标之后。
- **抽取角色句（G3）**：抽取 system 顶部加入原生 `You are now acting as the memory extraction subagent…`（含窗口条数），降低模型判空率。
- **规则回 system（G9）**：`# Memory`/Notes/agent memory 提示注册为 `systemPrompt.section`（`zcode-memory-rules`），索引仍留在 `systemPrompt.context`；memo key 拆分，索引变化不再破坏 system 前缀缓存。
- **索引注释（G4）**：只删顶层 HTML 注释；列表项缩进内的 `<!-- -->` 保留，未闭合注释不吞后续索引行。
- **flow-map 补戳（G5）**：`metadata: {type: user}` 这类单行标量 flow map 会展开成块式并补 `node_type`/`originSessionId`；嵌套/多行仍跳过。
- **global 索引（G6）**：`injectGlobal: true` 时 native 风格也注入 global 索引（带 `scope="global"` 标注）。
- **无 cwd 的 user scope（G8）**：没有 cwd 也会注入 user-scope agent memory（规则 + 索引），项目段仍跳过。

## 行为变更（请阅读）

- **项目记忆默认精确哈希（G7）**：子目录会话不再自动复用祖先目录记忆（对齐原生 `Oqe`）。需要旧行为请设 `ancestorLookup: true`（命中的索引会标注「来自祖先工作区」）；`fallbackCwd` 现在也只按精确哈希解析并标注为 fallback 工作区，且作为**只读次级项目 scope 常驻**：子会话保存自己的记忆后，父工作区记忆仍可见。
- **写授权默认收窄**：`grantScope: "dirs"`（默认）只授当前项目 memory 目录 + global memory 目录 + agent memory 目录；需要模型直接编辑跨项目记忆时设 `grantScope: "root"`。`memory_save`/`memory_update`/`memory_delete` 成功后会**立即补授**新目录，不必等下一个 agent 事件。
- 升级后 system 前缀会变化一次（规则段迁移），之后索引增删不再影响 system 缓存。

## 修复与加固（三份独立只读复查后）

- **抽取窗口不再静默省略整条消息**：改为前缀优先、绝不省略，游标只推进到真正进入 prompt 的前缀；超预算的余下消息由同一 idle 内的续抽窗口覆盖。
- **续抽上限可观测**：12 窗 / 300 秒；触顶后剩余区间记为 `backlogCount`/`backlogThroughSeq` + `lastLimit`（不再借用 `lastSkipReason`），`memory_status` 与 `/memory status` 都显示「续抽触顶（原因）」和「还有 N 条积压待续抽」，游标不伪造前进。
- **失败/abort 状态如实**：已成功窗口的 `writes`/`written`/`lastWrites` 保留，剩余积压按当前游标重算；多窗 job 的 `lastPoison.throughSeq` 指向真正失败的窗口末条；跳过回合（同回合直写）把游标推过积压时同步清掉积压计数。
- **恢复积压不再被裁到 1 窗**：缓冲采用两段式裁剪（已抽取清到窗口、未抽取保留 12× 窗口），seed 与 live 同口径；fork 子会话只补自己一截（`inheritedEventCount`）。
- **flow-map 补戳不再写坏合法 YAML**：plain scalar 里的撇号（`O'Neil`）不再被当引号；支持行尾注释、重复键整文件跳过。
- **plugin 规则段纯度**：目录行/日期/来源标注移入 context 索引段，首次 `memory_save` 建目录不再改变 system 文本。
- **沙箱提示**：`grantScope:"dirs"` 下规则段提示「Write 被拒时先用 memory_save」，并说明保存成功会立即授权。
- 其余：嵌套子列表注释保留、跳过回合游标落盘、abort 保留已写计数、turn-stopping 前无 live 事件也能 seed、无 `firstLiveSeq` 时按游标恢复、fallback 作为只读次级 scope 常驻、写工具成功后立即补授。

## 测试

`npm test` 二十套全过；新增 `prompt-split`、`resume-recovery`、`index-comments`、`ancestor-lookup`、`backlog-state`，并扩展 `extract-window`（前缀语义、300s 触顶 backlog/lastLimit、500 条覆盖）、`extract-system`、`save-append-edges`（撇号/行尾注释/重复键）、`sandbox-grants`（窄授权 + save 后立即补授）。每套新断言都对 v0.11.0 基线自证 FAIL。

真实 headless 验证（隔离 memoriesRoot）：规则 section / 索引 context 分通道、`extract native tools`、窄授权、抽取 `create` 落盘（`covered: 17`）全部通过。
