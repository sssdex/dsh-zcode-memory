# runtime-context 注入的开销分析（2026-12-06）

基线：`D:\DeepSeek-Workspace\dsh-zcode-memory`，v1.2.1，HEAD `afcf0d6`，`index.js` 7736 行。
宿主：DSH `D:\Programs\DeepSeek-Harness\resources\app.asar`，provider `workbuddy` / `deepseek-v4.1-flash`。
数据源：本机 210 个真实会话的 `session.v4.jsonl.zstd`（`D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--`）。

本文所有数字都可由 `tools/audit-runtime-context.mjs` 一键复现，不是估算：

```powershell
node tools\audit-runtime-context.mjs --summary --dir 'D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--'
```

---

## 0. 怎么用这份文档

四个问题按「结论 → 证据 → 机制（带行号）→ 决策点」组织。文档回答的是**设计判断题**，
不是修复清单；真要动手的地方在第 4 节末尾，每条都标了代价。

三条纪律：

- **行号会漂移**，定位一律靠关键字（每处都给了）。
- **分母必须在每一句里说清**：整体命中率、热步命中率、单步命中率是三个不同的数，
  混用会得出相反结论（本文自己也踩过这个坑，见 §1.3）。
- **会话文件是多帧 zstd 拼接**，不能用 `zstdDecompressSync(整个文件)`——只会解出第一帧
  （只剩 `{"type":"session",...}` 一行）。必须按 magic `28 b5 2f fd` 切帧逐个解。

### 结论速查

| 问题 | 结论 | 证据强度 |
|---|---|---|
| 影响缓存命中率吗 | 注入那一步会掉 5–9 个百分点，但**前缀没被打断**；掉的是注入文本自己一次未命中 | 实测，688 步 |
| 其他记忆插件这样吗 | 是，生态 7/7 都是「小索引常驻 + 按需自读」，纯向量自动注入默认启用数 = 0 | 代码级对标 |
| 每次对话都注入吗 | 内容不变**不注入**；但本机 `autoExtract` 每回合写记忆 → 基本每回合一次 | 实测，6 会话 |
| 设计合理吗 | 通道选对了，**粒度错了**；真成本是旧快照累积而非命中率 | 实测，68.1% 浪费 |

---

## 1. 会影响缓存命中率吗

### 1.1 结论

**分三层，别混着说：**

1. **注入消息追加在历史尾部**，前面的 system prompt / tools / 全部历史**仍然命中**。
   前缀没有被改写——这是 DSH 的硬保证，不是运气。
2. **注入那一步自身的未缓存量 ≈ 注入文本本身**（中位数 0.53 token/字符，与纯中文折算同比）。
3. **整体命中率的主要损失不来自注入**，而来自空闲后缓存 TTL 过期。

### 1.2 证据：210 个会话、13284 个 step 的归因

```
整体命中: 94.59%  (input=112,134,703  cacheRead=1,960,219,008)

按成因归因（先判空闲 >10min，再判注入）：
  冷启动      218 步  input= 20,457,344  cacheRead=          0  hit= 0.00%
  空闲后重启     45 步  input=  7,973,060  cacheRead=  3,316,194  hit=29.37%
  热·有注入    688 步  input= 11,446,446  cacheRead=113,282,842  hit=90.82%
  热·无注入  12,333 步  input= 72,257,853  cacheRead=1,843,619,972  hit=96.23%
  空闲组中 44/45 步同时带注入（故必须先按空闲归因）
```

**「空闲组 44/45 同时带注入」这一行是本文最容易搞错的地方。** 空闲很久后的新回合，
第一件事就是注入 runtime-context + time-context，所以「有注入」这个条件同时覆盖了
两类完全不同的未命中。若按「有注入」归档，就会把 TTL 过期的账算到注入头上——
我第一版就是这么算的，得出「注入导致命中率下降 11 个百分点」的错误结论。

正确顺序：**先判 `cacheRead == 0`（冷启动）→ 再判间隔 >10min（TTL 过期）→ 最后判注入。**

### 1.3 前缀完好性：必须用中位数，不能用合计

只看「仅 runtime-context」的热注入步（n=322），算 `未缓存token / 注入字符`：

```
中位数 0.53，p90 4.09
```

中位数 0.53 ≈ 纯中文折算比（0.6 左右），说明这些步里未缓存的几乎只有注入文本本身。

**若改用合计会得到 5.87 token/字符，看起来像前缀被打断——那是假的。**
离群步的 `inputTokens` 可达 40 万（工具结果、图片、长文件进上下文），
它们与注入无关，却把合计拉高了三个数量级。这就是 §0 里「分母必须说清」的意思。

### 1.4 机制：为什么前缀不会被打断

`dsh-agent-loop` 的 `RuntimeContextProjection.project()`（在 `app.asar` 搜索
关键字 `deepEqualJson(previous, sections)`）：

```js
project(sections) {
  const previous = this.retained?.sections
  if (this.retained === undefined && sections.length === 0) return
  if (previous !== undefined && deepEqualJson(previous, sections)) return   // ← 没变就不注入
  ...
  return createUserMessage({ source: { kind: SOURCE, form: 'snapshot', sections } })
}
```

两个性质：

- **内容不变 → 返回 `undefined`，一条消息都不发**；
- **内容变了 → 只在尾部 append 一条新的 user 消息**，历史一条不改。

提交侧（同包 `firstAttempt` 分支）把注入作为 `user/message` 以 `surfaceOp: "append"` 写入，
`system/message` 不动。前缀缓存的前提是「前缀字节不变」，append-only 正好满足。

对比本机 2026-11-18 那次缓存治理的根因（见 `dsh-cache-hitrate-project`）：
老插件把记忆段塞进 `systemPrompt.section`，一次 `memory_save` 重写 system 提示，
其后整段前缀缓存全灭（实测一次 save 打爆 19.7k token）。**现在走 `context()` 通道正是为了避开这个。**

### 1.5 真正的成本：旧快照单调累积

替换语义的代价：每次重发都要带全量，**旧副本永久留在历史里**（除非 compaction 剪掉）。

210 个会话合计：

```
runtime-context 注入: 590 次 / 1,753,315 字符；过期副本 1,194,531 字符 (68.1%)
```

**68.1% 的注入字符是过期副本。** 单个会话的极端案例（`session-cc9a1c59`，11 次快照）：

| 指标 | 数值 |
|---|---|
| 注入次数 | 11 |
| 注入字符合计 | 48,515 |
| 当前有效 | 5,136 |
| 过期副本 | 43,379（89.4%） |

这 43k 字符永久占着上下文窗。cacheRead 单价是输入的 1/10，所以**钱的损失小，
占的是窗口**——会话越长，这个比例越难看。

---

## 2. 其他记忆插件也是这样吗

### 2.1 结论：是，而且这是唯一主流形态

2026-12-05 的对标（15 个生态包 + 7 家外部实现，代码级审计）结论：
**注入策略 7/7 都是「小索引常驻 + agent 按需自读」，纯向量 top-k 自动注入的默认启用数 = 0。**

| 实现 | 注入内容 | 上限 |
|---|---|---|
| Claude Code | `MEMORY.md` 前 200 行 / 25KB + 主题文件按需 Read | 25KB |
| Codex | `memory_summary.md` + 教模型 grep | 2,500 token |
| basic-memory | SessionStart brief | `MAX_BRIEF_CHARS=10_000` |
| claude-mem | 时间线 | ≤10,000 字符；语义注入 `SEMANTIC_INJECT:'false'` |
| Letta | memory blocks 每次请求重编译进 system message | 无硬上限 |
| letta-code | 根 `.md` 进 system prompt + 教 grep | — |
| dsh-zcode-memory（本插件） | `MEMORY.md` 索引 | 200 行 / 25,000 字符 |

### 2.2 为什么都选它

检索必然漏。漏掉的记忆，模型**根本不知道自己错过了**；索引至少让它知道
「存在这件事，需要就去 read」。这是拿常驻 token 换不丢信息，大厂全部选了后者。

值得注意：`claude-mem` 的语义注入注释直接写着 `experimental, disabled by default`；
`dsh-engram` 向量是真的但 `ingest:"off"`；`memory-lattice` 自承没有 embedding 接口。
**「向量召回」在记忆插件里普遍是宣传语而非默认行为。**

### 2.3 与已拍板决策的一致性

这与 2026-12-05 拍板的「不引入向量检索」一致（理由：短文本记忆的向量空间塌缩 +
索引常驻 push 架构下 N 有界）。本文不推翻该结论，只是把它的成本量化了。

---

## 3. 每次对话都要注入吗

### 3.1 结论：DSH 侧不会，插件侧会让它变成「几乎每回合一次」

**DSH 侧**：`deepEqualJson` 不变就不注（§1.4）。理论上一次会话只需要 1 次。

**插件侧**：`autoExtract` 默认 `true`（`index.js` 默认值区，搜 `autoExtract: true`），
回合结束后用一次模型调用把本回合事实写进记忆库 → `MEMORY.md` 变了 → 下回合整段快照重发。

### 3.2 证据：6 个由 zcode-memory 驱动重发的会话

| 会话 | 快照次数 | 注入字符 | 当前有效 | 过期副本 | 整体命中 |
|---|---|---|---|---|---|
| `session-cc9a1c59` | 11 | 48,515 | 5,136 | 43,379 | 95.46% |
| `session-503f9e46` | 5 | 76,776 | 15,233 | 61,543 | 97.85% |
| `session-741b1a43` | 5 | 46,543 | 15,242 | 31,301 | 96.31% |
| `session-dfe9df0f` | 3 | 14,344 | 4,951 | 9,393 | 95.34% |
| `session-16e72b44` | 2 | 6,581 | 3,614 | 2,967 | 97.56% |
| `session-366a41e1` | 2 | 10,387 | 5,328 | 5,059 | 96.01% |

合计 28 次快照 / 203,146 字符，其中过期副本 153,642 字符（75.6%）。
`session-cc9a1c59` 的过期副本占比最高（89.4%）：11 次快照都在同一段长会话内，
期间没有触发 compaction，旧副本全部留着。

210 个会话里只有 37 个有 >1 次快照，其中**只有 6 个是 zcode-memory 驱动的**——
因为多数历史会话里记忆库还是空的或插件未挂。装上插件并累积记忆后，比例会显著上升。

### 3.3 驱动源几乎 100% 是记忆段

逐段 diff（`session-cc9a1c59`，11 次快照）：

```
seq=190  changed: zcode-memory(+75c)
seq=208  changed: zcode-memory(+90c)
seq=349  changed: zcode-memory(+353c)
seq=361  changed: zcode-memory(+95c)
seq=523  changed: zcode-memory(+3c)     ← 为 3 个字符重发 4.7k
seq=532  changed: zcode-memory(+205c)
seq=544  changed: zcode-memory(+185c)
```

**11 次变化，100% 只有 `zcode-memory` 一段**，增量 +3c 到 +353c，
但每次都要重发 3.8–5.1k 字符的整段。这是粒度问题。

顺带一提：另两个会话的重发由 `dsh-image-gen:canvas`、`app:web-surface` 驱动
（画布状态变化），属宿主侧行为，与记忆无关。

---

## 4. 这样设计合理吗

### 4.1 通道层：合理，而且比「够用」更讲究

走 `ctx.systemPrompt.context()` 而非 `systemPrompt.section()`，是把**易变内容**从**稳定前缀**里摘出来。
插件注册处（`index.js`，搜 `const registerPrompt`）：

```js
const registerPrompt = (spec) => {
  const sp = ctx.systemPrompt
  const useContext =
    spec.contextOrder !== undefined && readCfg().promptChannel !== "system" && typeof sp?.context === "function"
  ...
  if (useContext) sp.context({ ...base, order: spec.contextOrder, required: true })
  else sp.section({ ...base, order: spec.sectionOrder })
}
```

`promptChannel` 默认 `"context"`（`index.js` DEFAULTS 区，搜 `promptChannel: "context"`），
`contextOrder: 155`（搜 `contextOrder: 155`），排在 cwd(100)/sandbox(110)/approval(115)/subagent(120) 之后。

**规则段留在 system**（`zcode-memory-rules`，order 8890），且 `rulesMemoKey` 刻意不含索引 stat
（搜 `rulesMemoKey`），所以索引增删不会让 system 文本重算。这个拆分是对的。

### 4.2 粒度层：不合理，两个可量化缺陷

**缺陷 A：整段替换 + 全量重发，为几十字符付几千字符。**

DSH `context()` 的接口语义就是「一条消息带 N 个 section，任一 section 变则整条重发」，
这是宿主接口限制，不是插件 bug。可行的改进方向是**把索引按目录/scope 拆成多个独立 section**，
这样一个 scope 变化只换那一个（代价：注入消息变多条，每条独立计费）。
这属改动宿主行为，不建议现在做。

**缺陷 B：本机把两个库的索引合并注入。**

- DSH 项目库：`D:\DeepSeek-DSH\memories\projects\deepseek-workspace-3c2f574e8bc2231d\memory\MEMORY.md`
  = 24 行 / 3,239 字符
- ZCode 只读库（`extraReadRoots` → `D:\zcode文件` 主库）= 73 行 / 8,908 字符
- 合计约 12.1k 字符，其中 8.9k（73%）是历史遗留话题（红果插件、百度网盘、安卓构建链…）

`indexMaxLines: 200`、`indexBudgetChars: 25000` 都没触发，所以是全量注入。
**这是配置问题，不是设计问题。**

### 4.3 设计的天花板在哪

要承认一点：**「索引常驻」的性价比随条目数衰减。** 当前 97 条 / 12.1k 字符还划算；
到 500 条时会先撞 `indexMaxLines: 200` 被截断，而 `indexTruncateOrder` 默认 `newest`
（按记忆文件 mtime 保留最新）会让**老条目悄悄掉出注入**——模型不会知道它们存在。

这条与 `FIX-PLAN-2026-12-05.md` 的问题 1 是同一件事（那篇已实测：250 行索引里
最新 50 条只有 1 条可见）。**这才是该设计真正的天花板**，而不是缓存命中率。

### 4.4 决策点

按代价从低到高，都需要改 profile 后**重启 DSH**（插件代码不热更）：

| # | 动作 | 收益 | 代价 |
|---|---|---|---|
| 1 | 删 `cordis.patch.yml` 里 `- id: zcode-memory` 的 `extraReadRoots` | 12.1k → 3.2k 字符（-73%） | 看不到 ZCode 历史记忆，需手动指路 |
| 2 | `indexBudgetChars` 压到 6000 | 兜底防止膨胀 | 超限按 mtime 截断，老条目掉出注入 |
| 3 | 缩短各条 description | 长期有效 | 97 条 × ~160 字符，是维护活 |
| 4 | 拆 section / 改宿主 | 从根本解决重发粒度 | 动 DSH 本体，不建议现在做 |

配置位置：`D:\DeepSeek-DSH\profiles\desktop\cordis.patch.yml` 第 4731–4738 行（搜 `id: zcode-memory`）。

**建议先做 1 并观察一轮**——它同时降低常驻 token 和每次重发的整段体积，风险最低、可逆。

---

## 附录 A：复现脚本

`tools/audit-runtime-context.mjs`（本仓库，零依赖，只读）。

```powershell
# 单会话明细
node tools\audit-runtime-context.mjs 'D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--\session-xxx\session.v4.jsonl.zstd'

# 全量汇总（本文 §1.2 / §1.3 的数字来源）
node tools\audit-runtime-context.mjs --summary --dir 'D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--'
```

脚本要点（改脚本前务必读）：

- **多帧 zstd**：按 magic 切帧，逐帧解压。整体解只会得到第一帧。
- **归因顺序**：冷启动 → 空闲 >10min → 注入。顺序错了结论就反了（§1.2）。
- **中位数而非合计**：离群步会主导合计（§1.3）。

## 附录 B：相关文档

- `FIX-PLAN-2026-12-05.md` — 四条确定性缺陷，问题 1 即本文 §4.3 的天花板
- `HANDOFF.md` §32 — v1.2.1 接手入口
- `README.md` — 配置项全表（`promptChannel` / `indexBudgetChars` / `indexTruncateOrder` 等）
