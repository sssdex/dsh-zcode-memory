# 缓存命中率与记忆注入：四路调研交接（2026-12-06）

基线：`D:\DeepSeek-Workspace\dsh-zcode-memory`，v1.2.1，HEAD `afcf0d6`。
宿主：DSH `D:\Programs\DeepSeek-Harness\resources\app.asar`，provider `workbuddy` / `deepseek-v4.1-flash`。
数据：本机 210 个会话（`D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--`）。
状态：**源码零改动**。`git status` 只有四份未跟踪文档 + `tools/`；唯一半成品在 `stash@{0}`（见 §6.4）。

---

## 0. 这份文档是什么

回答两个问题：

1. 记忆插件到底对缓存命中率 / 费用有多大影响？
2. 能怎么优化、改谁、值不值？

**一句话结论：插件的问题不是注入通道，是刷新时机。它只占注入字符 7.50%，全域最多影响约 11.4%，砍掉 75% 只省 0.26% 账单。真正的大钱在「会话中途改 prompt 前缀」——占总账单 8.97%，是 TTL 严格损失的 13 倍。**

读法：

- 决定「改不改插件」→ §1 速查 + §4 动手清单
- 决定「钱花在哪」→ §2.4 + §4 的 P0
- 接手继续做 → §5 未解问题 + §6 附录

三条纪律（沿用 `ANALYSIS-runtime-context-2026-12-06.md`）：

- **行号会漂**，定位一律靠关键字。
- **分母必须在每句里说清**：注入字符 / 全价 token / 账单折算 token 是三个不同的数，混用会得出相反结论。
- **会话文件是多帧 zstd**，必须按 magic `28 b5 2f fd` 切帧逐帧解；整体解只出第一帧。

本文由四路子代理并行调研 + 一次交叉验证合成。凡标「实测（本文复算）」的，是我亲自重跑过的；标「实测」的是子代理给出、可用 §6.1 命令复现的。

---

## 1. 结论速查

| # | 结论 | 证据强度 |
|---|---|---|
| 1 | `zcode-memory` 注入段只占全部注入字符 **7.50%**（133,869 / 1,784,663）；外部只读库那块 **3.55%** | 实测（本文复算） |
| 2 | 注入体积大头不是记忆：`dsh-image-gen:image-defaults` 一项 **38.65%**，且它疑似静态，却在 574 次快照里重复出现 | 实测 |
| 3 | 拆多个 `systemPrompt.context()` 注册**零收益**：宿主把所有 section join 成一条 user 消息 | 代码级 |
| 4 | 生态 8/8 都不做「每次变化刷新」；全是会话边界/压缩后刷新 + 整文件替换，**没有行级 diff** | 代码级 + 官方文档 |
| 5 | 行级增量注入只省 **6.2%** 总注入，代价是 81.6% 的「条目出现次数」消失 | 实测 |
| 6 | 没有确定性 TTL：「空闲 >10min 掉到 29.37%」里 **78.8% 是前缀被改写**，不是过期 | 实测 |
| 7 | 218 个全价冷启动步：**通道不缓存 67.2% > 前缀改写 14.3% > 真 TTL 11.3% > 会话首步 6.5% > compaction 0.6%** | 实测 |
| 8 | 全量口径：前缀改写真全灭 183 步 / 30.72M input / **8.97% 账单**；TTL 严格 0.68% / 宽松 2.96% | 实测 |
| 9 | 保活 ping 经济上不成立：收益/成本 2min **1.10** → 10min **0.30** → 60min **0.10** | 实测 + 代码级 |
| 10 | DSH 对当前 provider 不发任何 cache 声明，也没有保活；只有 `anthropic-messages` 有 `ephemeral`(5min) / `ttl:"1h"` | 代码级 |
| 11 | 插件侧唯一贴合业界且划算的改法：索引按 session 冻结 + compaction reseed，静态块拆进 `section` | 代码级 + 实测 |

---

## 2. 四份调研

### 2.1 宿主能力：能否根治「整段重发」

**结论：不能根治，但存在一条插件侧替代通道。**

机制（搜 `renderContextSections`、`deepEqualJson(previous, sections)`、`RuntimeContextProjection`）：

- 所有 `systemPrompt.context()` 注册项被展平成一个数组，再 `sections.map(s => s.text).join('\n\n')` 拼成**一条** `<system-reminder>` user 消息。注册 N 个 context **不等于** N 条消息。
- `surfaceOp` 只有 `'append'` 与 `{ op:'replace', startSeq, endSeq }` 两种。`form:'snapshot'` 只是语义标记，**不会**在构建请求时过滤旧快照。
- `retained` 只记住最新一个快照的完整 sections；`A → B → A` 会再发一次 A（不回看历史里更早的 A）。
- compaction 从第一个非 system 节点起裁剪，旧快照被摘要成 checkpoint 并 `replace` 掉 → `retained` 重置 → 下一步重发全量。**所以「过期副本永久累积」只在两次压缩之间成立。**
- `agent/pre-step` 可返回 `messages: UserMessage[]`，**每条是独立 surface 节点**。官方 `dsh-tmux-context` 用这个形态做「per-producer 快照 + 内容去重 + `sessionProjections` 持久化」；`dsh-tool-skill` 是目录常驻 + 正文按需 `skill` 工具。
- **不要用 `systemPrompt.suppressRuntimeContext()` 腾位置**：它压掉该 scope 下所有非 required 的官方 context（sandbox policy、approval、subagent 等），不止记忆段。

若要改宿主（根治）：`RuntimeContextProjection.retained` 改为按 `section.name` 记 `{seq, text}`，`project()` 对每个变化的 section 返回一条消息；`agent.ts` 的提交处从「append 一次」改为「逐条 append」。代价是 fork + 跟随升级 + 影响所有 context 生产者。

**其余通道清单**（哪些是稳定前缀、哪些是尾部追加）：

| 通道 | 形态 | 稳定前缀 |
|---|---|---|
| `systemPrompt.section()` | 拼进 system prompt | 内容不变时是；一变整段 prompt 变 |
| `systemPrompt.context()` | 全部 context 合成一条 user 快照 | 否，尾部追加 |
| `agent/pre-step` | 返回 `UserMessage[]`，每条独立 append | 否，尾部（但可做到「哪个 scope 变只追加哪条」） |
| 工具结果 `additionalContexts` / `tools/post-execute` | 独立 user 消息进 next-step | 否，尾部 |
| `agent.inject/steer/followup` | 独立 user 消息 | 否，尾部 |

### 2.2 生态对标：别人怎么处理「索引微变」

| 实现 | 注入内容 / 上限 | 刷新时机 | diff / 去抖 |
|---|---|---|---|
| Claude Code | `MEMORY.md` 前 200 行或 25KB | **仅 session start** | 无；主题文件按需 Read |
| OpenAI Codex | `memory_summary.md`，2,500 token | 每 thread 构建一次 | 无；细节走 `memories.search/read` |
| basic-memory | SessionStart brief，10,000 字符硬截断 | **仅 SessionStart** | 无；PreCompact 只写 checkpoint |
| claude-mem | timeline ≤10,000 字符 | `startup\|clear\|compact` | 语义注入默认 `false`；有 1500ms 去抖但主路径不用 |
| Letta（server） | memory blocks 每次请求重编译 | **每请求**（反例） | 无 diff，靠「块保持 ~2k token」控成本 |
| letta-code | `system/` 文件编译进 system prompt | 会话开始 / 显式 recompile | 文档原文：*"memory edit is applied on a later recompile … never instantly"* |
| ZCode 原生 | `MEMORY.md` 作为 instruction file | session start + **compaction 后重读** | **文件级 delta**：变更文件全文 + `Instructions no longer present:` |
| DSH `dsh-agent-instructions` | 被 read/write/edit 命中路径的文件 | 命中路径时 | 有 per-file digest，仍然**整文件替换** |
| **dsh-zcode-memory（现状）** | 项目 + 全局 + 外部索引合成一个 context 快照 | **每次索引变化 + autoExtract ≥5 分钟** | 无 |

要点：

- **没有一家做行级 diff。** 平台自己（`dsh-agent-instructions`）明明有 digest，仍然选整文件替换。理由是 patch 一旦被 compaction 剪掉，模型会带着错误状态继续；原子替换语义简单、可重放。
- 业界共识是三条：常驻索引要**小**（2.5k token / 10k 字符 / 25KB 量级）、刷新发生在**边界**、刷新单元是**文件/块**（发全文 + 删除清单）。
- **所以偏差不在架构**（「小索引常驻 + 正文按需」是对的），**在触发时机**。

### 2.3 本地量化：体积分解与增量收益

592 次 `runtime-context` 快照，注入正文合计 1,784,663 字符（section 合计 1,703,195 + 包装 81,468）。

| section | 出现次数 | 字符 | 占注入总量 |
|---|---:|---:|---:|
| `dsh-image-gen:image-defaults` | 574 | 689,820 | **38.65%** |
| `dsh-image-gen:canvas` | 585 | 167,791 | 9.40% |
| `lingshu:session-window` | 293 | 166,563 | 9.33% |
| **`zcode-memory`** | **28** | **133,869** | **7.50%** |
| `approval:policy` | 591 | 103,437 | 5.80% |
| `sandbox:policy` | 591 | 75,722 | 4.24% |
| `harness:source` | 584 | 64,824 | 3.63% |
| `subagent:delegation` | 161 | 56,028 | 3.14% |

- `zcode-memory` 只在 **28/592** 次快照出现（6 个会话）。段内又分两块：主库 70,470 字符、外部只读库 **63,399 字符**（外部占本段 47.36%，占全部注入 3.55%）。
- 去掉外部块：受影响的 7 次快照 **15,295.3 → 6,238.3**（−59.2%）；全局只降 3.55%。
- 改成「只发增量行」：记忆段 **−82.9% / −82.2%**（50 / 100 字符增量），全局只 **−6.2%**；代价是条目出现次数 **952 → 175（−81.6%）**。当前索引 93 条（主库 23 + 外部 70），压缩后最多 92 条变「仅工具可见」。
- 两个库的实测大小：外部库 72 行 / 8,908 字符 / 70 条；DSH 主库 24 行 / 3,449 字符 / 23 条。
- 快照间隔中位数 **0.24 分钟**，80.2% 小于 5 分钟——大量快照是同一回合内的突发，驱动源是 `dsh-image-gen:canvas` / `web-surface`，**不是记忆**。所以「autoExtract 导致每回合注入」对历史数据不成立。
- `autoExtractMinIntervalMs` 5 → 15 分钟：全体抽取次数 −15.7%，6 个插件会话 −30.8%。
- 6 个插件会话**一次 compaction 都没触发**（最高 prompt 170,709，同模型实测触发点 243,340）。

### 2.4 TTL 与冷启动：最终版（详见 `ANALYSIS-cache-ttl-2026-12-06.md` §1–§6）

**没有确定性 TTL。** 把「前缀被改写」的步剔除后（11,838 步）的存活曲线：

| 空闲间隔 | 30–45s | 45–60s | 60–75s | 1–3min | 20min+ |
|---|---|---|---|---|---|
| 未命中率 | 2.0% | 3.3% | **14.3%** | 12–27% | 42.9% |

台阶在 **60 秒**。反例：有一步空闲 **498 分钟（8.3 小时）仍命中 99.8%**（179,328 cached tokens）。这是概率性存活，不是硬过期。

**218 个 `cacheRead==0` 步的最终归类**（互斥，按优先级）：

| 类别 | 步数 | 未缓存 token | 占冷 token |
|---|---:|---:|---:|
| unknown（通道不缓存 / 测不出来） | 107 | 13,745,837 | **67.2%** |
| prefix-change（前缀改写） | — | — | 14.3% |
| true-ttl（真 TTL） | 14 | 2,314,815 | 11.3% |
| session-first（会话首步） | — | — | 6.5% |
| compaction 后 | — | — | **0.6%** |

- 合计 20,457,344 未缓存 token，占全部 input 的 18.2%（0.9 口径 = 账单 5.97%）。其中 11 步 `input=0` 是「没计量」不是「未命中」，有效冷步 207。
- unknown 里 **hy4free 占 75.8%**：它 115 个有 cacheRead 的步命中率中位数只有 **0.4%**（仅 22/115 > 90%）——**通道基本不缓存，不是过期**。
- 只看 deepseek：unknown 39.7% / prefix 29.7% / TTL 25.7%。
- 那 136 步「中途未命中」里，前缀改写只占 **11.7%**（gap≤10min 口径 7.8%）；54.7% 是 hy4free。

**放宽到全量 13,298 步：**

| 口径 | 步数 | input | 占账单 |
|---|---:|---:|---:|
| 前缀改写 + 真全灭 | 183 | 30.72M | **8.97%** |
| 所有 prefix-changed | 396 | — | 10.03% |
| TTL 严格 | — | — | 0.68% |
| TTL 宽松（含部分命中） | — | — | 2.96% |

**prompt 抖动是 TTL 的 3–13 倍。**

触发源（按出现次数）：`+ask_advisor` 18、`-ask_advisor` 14、`net_guard_status` 17/9、`bsk_*` 6 个各 12/8、`team_task_*` 8、chrome MCP 32 个工具、`context_compression_*` 4、`subagent_*` 6；**中途换模型 14 次**；system 文本（模型名那一行、MCP resource 段）。`team/mode` 在 218 冷步里 **0 次**——原 `ANALYSIS-cache-ttl` §1.3 的「Agent Teams 切换」已收窄。

可避免性：**会话开头把模型 / 预设 / 工具面一次定好，中途改一次平均 167,893 token 的全价重读；放开头则边际成本为 0。**

---

## 3. 需要更正的旧说法

| 位置 | 旧说法 | 现状 |
|---|---|---|
| `ANALYSIS-runtime-context` §4.2 缺陷 A | 把索引按目录/scope 拆成多个独立 section，「一个 scope 变化只换那一个」 | **证伪**：宿主把所有 section join 成一条 user 消息，拆了也一起重发 |
| 同上 §4.4 表格第 4 行 | 拆 section / 改宿主是根治手段 | 拆 section 一条删掉；只有改宿主才是根治 |
| 同上 §1.5 / §3.2 | 「68.7% 的注入字符是过期副本」容易被读成记忆插件的成本 | 是**全 section** 口径；记忆段只占 7.50% |
| 同上 §1.2 / §1.5 | 空闲 TTL 是整体命中率的主要损失 | 是次因。主体是前缀改写（8.97%）与不缓存通道 |
| 同上 §4.2 缺陷 B | 「两个库合并注入 12.1k」是主要体积问题 | 量级对，但只影响 7/592 次快照，全局 −3.55% |
| `ANALYSIS-cache-ttl` §1.3 | 「Agent Teams / advisor 段切换」是主要触发源 | `team/mode` 在 218 冷步里 0 次；主体是 MCP 工具增删 + 中途换模型 |

---

## 4. 动手清单

| 优先级 | 动作 | 改谁 | 收益 | 代价 |
|---|---|---|---|---|
| **P0** | 会话开头一次定好模型 / 预设 / MCP 工具面，中途不改 | 使用习惯 + profile | 消掉前缀改写 8.97% 的主体 | 0 行代码；中途改一次约 167,893 token |
| **P0** | 对 `hy4free` 这类「基本不缓存」的通道不做缓存计划（或换通道） | 选型 | 去掉 3.04% 注定不命中的输入 | 需先确认哪些通道稳定 |
| P1 | 静态外部索引拆到 `systemPrompt.section`（order 8895），动态索引留 `context()` | 插件 | 每次变化 12.1k → 3.2k；静态部分从全价重发变 0.1 价缓存读 | 小时级；外部库被外部编辑会破一次前缀 |
| P1 | 索引按 `session + surface.contentGeneration` 冻结，compaction / 新会话才 reseed | 插件 | 6 个会话 28 次 → 6 次，−75.6% | 小时级；会话内索引 stale |
| P1 | `autoExtractMinIntervalMs` 900000–1800000 | 配置 | 抽取次数 −15.7%（全体）/ −30.8%（插件会话） | 分钟级；新记忆延迟可见 |
| P2 | 增量 notice（「新增 3 条：A、B、C」）+ 大改全量 reseed | 插件 | `+3c` 事件 5,136 → 约 150 字符，−97% | 1–2 天；依赖 notice 被模型读到 |
| 另案 | `image-defaults` 挪出 `context()` | `dsh-image-gen`（不在本仓库） | 注入总量 −38.65% | 需先确认它是否真静态 |
| **不做** | 拆多个 `context()` 注册 | — | 0 | 宿主导合并，白改 |
| **不做** | 行级 diff 作主方案 | — | 只省 6.2% 总注入 | 砍掉 81.6% 可见性 |
| **不做** | 保活 ping | — | 负收益 | 收益/成本 0.10–1.10 |
| **不做** | 删 `extraReadRoots` 当主方案 | 配置 | −3.55% | 丢可见性；P1 拆 section 更好 |

---

## 5. 测不出来的

1. **60 秒台阶的成因**——疑似网关/中转路由粘性，无网关侧日志无法定论。
2. **插件是否提前触发 compaction**——6 个插件会话零 compaction，只有增长速率外推（0.2–17.1 步），不是实测。
3. **`hy4free` 为何几乎不缓存**——缺 provider / 通道侧信息。
4. **deepseek 那 24 步「短间隔全灭」**（gap 0.05–3.14 分钟、前缀未变、4.9M token）——机制未知。
5. **样本独立性**——210 个会话里 155 个是 fork / 续会话，同一组 `(gap, input, cacheRead)` 会重复出现；n 是步数不是独立样本，小样本桶不要细读。
6. **`image-defaults` 是否真静态**——按 section 名与体积推断，未读 `dsh-image-gen` 源码。

---

## 6. 附录

### 6.1 复现命令

```powershell
# 基线命中率与归因
node "D:\DeepSeek-Workspace\dsh-zcode-memory\tools\audit-runtime-context.mjs" --summary --dir "D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--"

# section 体积分解 + 增量收益 + 冷启动初次归因（§2.3 数字）
node "C:\Users\Lenovo\AppData\Local\Temp\zcm-research\q-report.mjs" "D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--"

# TTL 分桶 + 218 步归类 + 交叉验证（§2.4 数字）
node "C:\Users\Lenovo\AppData\Local\Temp\zcm-research-ttl\ttl-stats.mjs" "D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--"

# 配置与两个库
grep -n -A8 "id: zcode-memory" "D:\DeepSeek-DSH\profiles\desktop\cordis.patch.yml"
wc -l -m "C:\Users\Lenovo\.zcode\cli\memories\projects\zcode-d4d1ae0484b48fd2\memory\MEMORY.md"
wc -l -m "D:\DeepSeek-DSH\memories\projects\deepseek-workspace-3c2f574e8bc2231d\memory\MEMORY.md"
```

### 6.2 本次产出

| 文件 | 内容 | 状态 |
|---|---|---|
| `ANALYSIS-runtime-context-2026-12-06.md` | 原始分析（注入开销 / 生态 / 频率 / 设计） | §4.2、§4.4 待按 §3 更正 |
| `ANALYSIS-cache-ttl-2026-12-06.md` | TTL 专题（1107 行），含 §6 交叉验证 | 完成 |
| `HANDOFF-research-2026-12-06.md` | 本文档，四路汇总 | 完成 |

### 6.3 临时脚本

- `C:\Users\Lenovo\AppData\Local\Temp\zcm-research\`（`q-report.mjs` 等，§2.3）
- `C:\Users\Lenovo\AppData\Local\Temp\zcm-research-ttl\`（`ttl-stats.mjs`，§2.4）

**两个目录都在 Temp 里，不在仓库，换机器或清 Temp 就没了。** 要长期留用，应搬进 `tools/` 并加进 README。

### 6.4 未完成的改动

`stash@{0}`：`wip: settings-page injectExternal toggle (paused before tests)`

- 内容是 `index.js` 五处半成品：`DEFAULTS.injectExternal`、`normCfg` 归一、`_settings.json` 读写（`readSettingsState` / `writeSettingsState` 改 patch 语义）、注入路径过滤、设置快照与 POST。
- **未写 `client.js`（设置页没有开关 UI）、未写测试、未跑 `npm test`。**
- 恢复：`git stash pop`。
- **按现在结论，不要按原样继续**：它只值 3.55% 的注入量，且会让 ZCode 历史记忆变成「仅工具可见」。应改走 §4 的 P1（静态块拆进 `section`，保留可见性）。

### 6.5 相关文档

- `ANALYSIS-runtime-context-2026-12-06.md` — 注入开销的原始分析
- `ANALYSIS-cache-ttl-2026-12-06.md` — TTL 真实形态与过期成本，§6 为本次交叉验证
- `HANDOFF.md` §31 / §32 — v1.2.0 / v1.2.1 的 `extraReadRoots` 与复检收口
- `README.md` — 配置项全表（`promptChannel` / `indexBudgetChars` / `indexTruncateOrder` / `autoExtractMinIntervalMs`）
