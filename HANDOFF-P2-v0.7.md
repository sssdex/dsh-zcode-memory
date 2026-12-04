# HANDOFF-P2 — v0.7 待办 11 项（承接 v0.6.0）

> **状态：已完成（2026-12-05，v0.7.0）。** 11 项全部落地，`zc-p2-test.mjs` 96/96；
> 实现与验证记录见 `HANDOFF.md` §19。本文件保留作原始任务清单/验收口径。

> 用途：把三轮审查代理给出的 P2 建议（合并去重后 11 项）落成可执行清单。
> 基线：`2254acf`（v0.6.0，`main`，**未 push**）；WIP 提交 `3c4f0c4` 含本文件与 §1 的两处前置改动。
> 行号均以 `2254acf` 为准（下文若改过，以函数名为准）。接手前先 `git status` 确认干净。

## 0. 背景与结论

- v0.6.0 已实现 §17.3 四项（`keepIndexLinks` / 外部写补戳 / `replace` / 抽取可观测性），并经三轮审查修掉 P0+P1。
- 三轮审查的 P2 建议共 28 条，合并去重后 26 项：**14 项已修复或已判不做**，**11 项值得改**，另 1 项可选（已并入第 11 项）。
- 优先级依据：数据完整性 > 隔离边界 > 输入质量 > 注入准确性 > 体验/可观测性。
- 目标版本：0.7.0（只改 `package.json` 版本号，协议不变）。

## 1. 已完成的前置改动（随 WIP 提交）

在 `2254acf` 之上已经落了两处（属于 M1/M3/M12 的一部分，可保留）：

1. `sessionLog()` 新增 `droppedUnextracted` / `droppedThroughSeq` 字段（为 M10 记账预留）。
2. `writeExtractState()`：
   - 同一 `lastSkipReason` 60s 内不重复落盘（`stateWrites` **用状态文件路径做 Map 键**；注意 `readCfg()` 每次返回新对象，不能用 cfg 做 WeakMap 键）；
   - 目录已存在时不再 `mkdirSync`；成功/失败（有 `lastOutcome`）会清掉节流记录。

## 2. 待办 11 项（按此顺序做）

### 1) M10 — 不要静默丢弃未抽取 backlog 【M】

- 问题：`trimSessionLog` 在积压超过窗口时先删「历史回合」的事件，其中可能是**尚未抽取**的（`seq > cursorSeq`）；随后游标照常推进，这些事实永久丢失。
- 证据：`trimSessionLog` 的 `drop("tool","older")` 分支；字符维度同样先丢历史。
- 修法：
  - `drop()` 删除任意事件前，若 `x.seq > st.cursorSeq`，累加 `st.droppedUnextracted` 并更新 `st.droppedThroughSeq = max(..., x.seq)`；
  - 丢的顺序保持「已抽取(seq≤cursor) → 历史未抽取 → 本回合(超 3×)」；同一角色内优先丢 tool，再 assistant，最后 user；
  - 在 `writeExtractState` 的跳过/成功补丁里带上 `droppedUnextracted`（仅 >0 时）；
  - `memory_status.extract` 与 `/memory status` 展示「已丢弃 N 条未抽取」。
- 验收：构造 cursor=0、10 个回合共 200 条事件、`autoExtractMaxMessages=24`。断言：所有未抽取的 user 文本要么仍能进入抽取窗口，要么被计入 `droppedUnextracted`；status 能看到该计数。
- 注意：不要用「阻止游标越过」来修——事件已删，阻止只会死循环。正确做法是记账 + 尽量不丢 user。

### 2) M9 — 抽取 prompt 预算口径 【S】

- 问题：`buildTranscript` 只按 `autoExtractMaxChars` 算，manifest（最多 80 条）与 system prompt 不在预算内；`Math.max(200, 30%)` 在 `maxChars < 667` 时让保底本身超预算；省略说明行不计预算且措辞只提「工具输出」；最新用户消息只在已被 `autoExtractMaxMessages` 截入窗口时才成立。
- 证据：`runExtraction` 里 `manifest` 拼接 → `buildTranscript(items, cfg.autoExtractMaxChars)`；`buildTranscript` 的 `Math.max(200, …)` 与末尾说明行。
- 修法：
  - `transcriptBudget = max(200, autoExtractMaxChars - manifest.length - system.length - 固定文案长度)`；
  - 保底上限改为 `min(1200, max(80, floor(maxChars*0.3)))`；
  - 说明行长度预先从预算扣除；措辞改为「按预算省略了部分对话内容（工具输出/助手说明）」；
  - 窗口扩张仍在 `turn-stopping`（≤3× 消息数），超出时保持连续优先，不要跳项。
- 验收：`autoExtractMaxChars=400` 时最终 prompt ≤ 400 + system + manifest 的声明余量；manifest 占用从对话预算扣；窗口取满时最新用户消息必在（3× 内）。

### 3) M4 — 非 UTF-8/CRLF 不再静默重编码 【S】

- 问题：`readText` 会把 GBK/BOM 解成 UTF-8，`atomicWrite` 写 UTF-8；`memory_update`、抽取的 update/replace、reindex 都会整文件重编码并把 CRLF 归一为 LF。
- 证据：`readText` / `atomicWrite`；`memory_update` 的 `renderMemory`；`applyExtraction`；`applyReindex` 写 MEMORY.md。
- 修法（零依赖无法输出 GBK，因此只能守门）：
  - `memory_update` 写前用现成的 `readUtf8Strict(file)`；失败 → 返回 `ok:false`，message 说明「非 UTF-8/BOM，为避免重编码已拒绝改写，请先转码」；
  - `applyExtraction` 的 update/replace：同一检查，失败则 `w.skip = "target not utf8"`；
  - `memory_reindex`：对 `MEMORY.md` 也做该检查，失败则跳过该目录并在结果里标注；
  - 归档用原始字节（`readFileSync` → `writeFileSync`）而不是 `readText`→`atomicWrite`；
  - README「限制」加一句策略声明。
- 验收：GBK 文件 + `memory_update` → 拒绝且字节不变；CRLF 文件 update 后仍是 CRLF；UTF-8 正常路径不回归。

### 4) M5 — 路径比较按平台决定大小写 【S】

- 问题：`isMemoryWriteCall` 与 `memoryWritePaths` 无条件 `toLowerCase()`；POSIX 上仅大小写不同的兄弟目录会被判成「根内」→ 子代理守卫误拒、补戳误写。
- 修法：加 `const pathKey = (p) => (process.platform === "win32" ? p.toLowerCase() : p);`，两处 `rootAbs`/`full` 比较改用它；Windows 行为不变。
- 验收：POSIX 用例（可用 `/tmp/a` 与 `/tmp/A` 模拟）守卫不 deny；Windows 现有用例全过。
- 注意：不要改 `normalizeCwd`/`projectHash`，那里的平台差异是**协议**，不是本项。

### 5) M14 — replace 超长改为显式跳过 【S】

- 问题：旧正文 `slice(0,12000)`、新正文 `slice(0,12000)`；超长记忆被截尾后整段替换，尾部事实静默丢失。
- 修法：`refineReplaces` 里若 `oldBody.length > 12000` → `w.skip = "replace target too long"`，不调用、不覆盖；状态里可见。
- 验收：旧正文 13000 字符时目标文件字节不变，`lastSkipReason`/debug 能看到 skip 原因。

### 6) M17 — WARNING 字符数与实际注入一致 【S】

- 问题：`sourceChars` 在 `stripMdLinks` 之前取，默认配置下 WARNING 高估约 20%。
- 修法：字符数改用去链接后的长度（`sourceLines` 仍用于行数判断）；WARNING 文案不变。
- 验收：`keepIndexLinks=false`、索引 300 行时 WARNING 里的字符数等于实际注入片段长度；`keepIndexLinks=true` 时仍等于原文长度。

### 7) M19 — 记忆位置可见性：注入目录 + 工具结果始终带路径 【S】

- 问题：索引默认去链接（`keepIndexLinks:false`），模型看不到文件名/子目录；`memory_read`/`memory_recall` 的渲染文本只在「已截断」时才显示 `file` 绝对路径（`index.js:646-648`），不截断时模型拿不到路径，无法自己用原生 Read/Grep/offset；`memory_read` 不可用的会话里索引变成打不开的列表。
- 修法（三件，按需全做）：
  1. 注入段追加 `项目记忆目录：<abs>` / `全局记忆目录：<abs>`（只列存在的 scope）；
  2. `memory_read`/`memory_recall` 的渲染**始终**带一行文件位置（如 `文件：<rel>（<abs>）`），不再只在截断时给；
  3. `keepIndexLinks` 保持默认 false（省 token），README 说明「需要模型自己 Read 时打开它」。
- 验收：不截断的读取结果也含绝对路径；注入段含两个 scope 目录；工具受限会话可按目录用原生 Read 打开条目；索引 token 不因本项上涨（链接仍默认剥离）。
- 注意：这一项会改 `memory_read/recall` 的 render 文案，属于「模型可见文本」，改完用真实 headless 跑一次确认模型没有把路径当正文引用。

### 8) M1+M2+M3+M12 — 抽取状态与可观测性 【S×4】

- M1：已在 §1 做了节流 + 跳过 mkdir；剩余：确认高频跳过路径不再每轮 syscall。
- M2：**不加根级锁**（诊断文件，加锁等于每次跳过多两次 syscall）。改为：`memory_status` 与 `/memory status` 显示 `lastCwd`。
- M3：时间戳存储仍用 ISO，但**展示**用 `localDate(Date.parse(...))` 与插件一致；两个入口字段对齐。
- M12：连续 3 次失败丢弃区间时，先写 `lastPoison: { throughSeq, error, at }` 再清零，便于解释「某段被永久跳过」。
- 另：`w.skip` 逐条原因目前只在 debug；在 state 里存 `lastWrites: [{op,title,skip}]`（最多 4 条），status 展示摘要。
- 验收：跳过回合 60s 内只落盘一次；status 显示 cwd/本地时间/skip 摘要/毒丸区间。

### 9) M16 — manifest 按 scope 分配配额 【S】

- 问题：`collect()` 混合 global+project 后按 mtime 取前 80，global 条目多时会挤掉项目记忆 → 抽取可能重复建条。
- 修法：项目记忆全部优先（各自按 mtime），剩余额度给 global；总数仍 80。
- 验收：100 条 global + 5 条项目时，5 个项目 slug 全在 manifest。

### 10) M26 — `metadata:#` 形状（兑现 P1-1 的「已闭合」）【S】

- 问题：`/^metadata[ \t]*:/` 允许冒号后直接跟 `#`（`metadata:#x`），该行被当注释后仍插入子项，输出非法/语义漂移。
- 修法：改为 `/^metadata[ \t]*:(?=[ \t]|$)/`；子项 key 行同理确认冒号后有空白。
- 验收：`metadata:#x` 触发整文件跳过（返回原文本），真实 YAML 解析不通过时不写。

### 11) M7 — `_archive` symlink 加固（可选，最后）【S】

- 问题：归档 `mkdirSync` + 写入前不检查 `_archive` 是否为 symlink/非目录；可能写到根外。
- 修法：`lstatSync(archiveDir)`：symlink 或非目录 → 跳过 replace（不覆盖）；不存在则创建。
- 验收：`_archive` 为 symlink 时 replace 被跳过、目标文件不变。

## 3. 明确不做（理由已核对）

| 项 | 理由 |
|---|---|
| 持久化抽取游标 | 重启后 `sessionLogs` 是空 WeakMap，没有消息可补抽；持久化只剩陈旧高水位。上游同为进程内。 |
| replace 独立预算/超时 | 精修已限 1 条，最坏 2 次调用；共用 `autoExtractTimeoutMs` 足够。 |
| 多轮 Memory Agent | 约 5 倍成本；README 已声明刻意降本。 |
| 索引改原生前缀截断 | 首尾保留能保住最新索引条目，优于纯前缀；只修 WARNING 字符数（第 6 项）。 |
| apply_patch 参数候选按 operations 交叉过滤 | 规范路径已由 `resultMemoryPaths` 兜底；收益低于改动风险。 |
| 删除 `autoRemember` | 默认已关、只产生 context 行；删除会使显式开启的 profile 静默失效。 |
| `workspaceIdentity` 目录定位 | DSH 未暴露该字段，无法可靠取哈希源；README 已列已知限制。 |
| `user/project/local` persistent agent memory | 另一套子系统（L 级），不属于 MEMORY.md 协议。 |
| 语义召回注入 / recall 按 query 去重 | 上游 `kV=scc(false)` 不可达；ZCode 也不去重。 |
| 与 ZCode 跨进程锁 | ZCode 不参与锁，插件无法单方面闭环；文档声明。 |
| 设置页 / 内嵌 GUI | 需放弃零依赖或另做 client UI 插件。 |

## 4. 测试与验收

```bash
node --check D:/DeepSeek-Workspace/dsh-zcode-memory/index.js
node "C:/Users/Lenovo/AppData/Local/Temp/zc-p2-test.mjs"      # 当前 62/62，新项要加用例
node "C:/Users/Lenovo/AppData/Local/Temp/zc-e2e/wtest.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zcs-shmoke2.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-extract-test.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-extract-abort.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-index-warn.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/schema-check.mjs"    # 改了 output 必跑
node "C:/Users/Lenovo/AppData/Local/Temp/zc-standalone-test.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/reindex-test.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/mr-test.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-e2e/eval-recall.mjs"
```

- 每改一个 `output.schema`（例如 status 新增字段）必须同步 schema 并跑 `schema-check.mjs`；只跑 wtest 会漏。
- 补戳相关改动要用真实 `yaml.parse` 验证（`zc-p2-test.mjs` 已接 `D:/DeepSeek-DSH/profiles/desktop/node_modules/yaml`）。
- 桌面版不热更插件代码：改完需重启（restart-button 的 ↻）才生效。

## 5. 接手步骤

1. `git -C D:/DeepSeek-Workspace/dsh-zcode-memory status` 看未提交改动（§1 的两处）。
2. 读本文件 + `HANDOFF.md` §18（v0.6 上下文）；不要再重复调查 `zcode.cjs`，结论在 §16.2。
3. 按 §2 顺序逐项做，每项跑对应验收；跨项改动（如 status 字段）合并到同一次回归。
4. 全部完成后：`package.json` 升 0.7.0；更新 README 对应行与 HANDOFF §18/§19；`git commit`（本地，未 push）。
5. 审查继续交子代理，同一迭代复用 2–3 次，主会话只收结论。

## 6. 与 v0.6.0 的剩余差距（做完这 11 项后仍存在）

- 抽取不是 5 轮工具型 Memory Agent（单次 JSON、最多 2 条、无 forget）；
- 抽取游标不落盘；
- 无 `workspaceIdentity` 目录定位；
- 索引/注入的渲染与 WARNING 措辞非逐字符一致；
- 未实现 `user/project/local` persistent agent memory；
- 无法与 ZCode 跨进程共享锁。

核心文件协议（索引常驻 → 点名读取 → 按需保存）已对齐。
