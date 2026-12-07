# dsh-zcode-memory v1.4.1

v1.4.0 自动召回的 D 项复查收口：跨根镜像折叠改为与 `memory_recall` 共用的**无序** helper，不再依赖 `readScopes()` 的目录顺序。

## 变更

- **抽出 `foldMirrorCopies(items)`**：按「name + 正文字符串」指纹折叠，可写副本一定替换先到的只读副本；两个可写副本内容相同时只留第一个。`memory_recall` 与 `autoRecall` 共用同一份逻辑，删除自动召回里顺序相关的 `seenFp` 版本。
- **E4 隐私口径补全**：README 明确：不配 `autoRecallProvider/Model` 时，选择器默认回退到 `autoExtractProvider/Model`，再回退到**当前会话模型**；即使没显式配第三方路由，清单（文件名 + type + 时间 + description）也会发给会话模型，只有关掉 `autoRecall` 才不外发。
- 版本 `1.4.1`；`tests/auto-recall.mjs` 12 组与 `npm test` 29 套全绿。

## 为什么不是 v1.4.0 改 tag

`v1.4.0` 的 commit/tag/release 已发布；按语义化版本把这次行为修正发成 `v1.4.1`。

## 升级

无需配置变更；`autoRecall` 的开关与参数不变。
