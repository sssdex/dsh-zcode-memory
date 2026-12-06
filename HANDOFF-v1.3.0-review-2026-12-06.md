# 交接：v1.3.0 索引冻结的复核与遗留（2026-12-06）

> **处理结果（2026-12-07，原作者复算后收口）**
> - §3 的数字**复现成立**：19/383 = 5.0%，记忆+其他 2，仅其他 362；`lingshu:session-window` 295 次。
>   额外发现：灵枢（`@furongjun1999/dsh-memory`）在 profile 里 **2026-11-13 已停用**，那 7 个老会话
>   把分母抬了 4.5 倍——剔除后现役 84 次重发里记忆占 **19 次 = 22.6%**，是第二大驱动（第一是
>   `app:web-surface` 50 次）。
> - §4 #2 已改：`RELEASE-NOTES-v1.3.0.md`、`HANDOFF.md §33`、`README.md`（三处）、记忆条目都换成
>   「19 次 / 5.0%（现役口径 22.6%）」，并写明 28 是**出现次数**、不是触发重发次数。
> - §2.4 **没有只写文档，直接修了代码**：`registerExternalStamping` 现在对 `write/edit/apply_patch`
>   落到记忆根内 `.md`（含 `MEMORY.md`）的写也 bump，记忆根外写不 bump。顺带发现索引段 memo 的 key
>   不含 epoch，写成功后 200ms 内会喂旧文本，已把 epoch 并入 memo key。`tests/index-freeze.mjs`
>   从 5 组扩到 **6 组 / 27 条断言**（含直写、根外写两例），`npm test` 29 套全绿。
> - §1 的「7 组」更正为 6 组 / 27 条（文档已改）。
> - §4 #1（提交）留给用户决定；#5 `stash@{0}` 仍未动。
> - §4 #4 的答案：`lingshu:session-window` 不是「每回合变」，而是灵枢自己已停用；现役第一驱动
>   变成 `app:web-surface`，属宿主/别的插件，不在本仓库。

本文交给下一位接手者：**v1.3.0 已落地、测试全绿、但收益论证里有个数字被高估了**。
先看 §1 的结论表，再按 §4 决定要不要动手。

基线：`D:\DeepSeek-Workspace\dsh-zcode-memory`，v1.3.0（`package.json` 已改，**未提交**），
工作树基于 HEAD `afcf0d6`（v1.2.1）。`index.js` 7806 行，`npm test` 29 套全绿。

---

## 0. 现在的状态：已做但未提交

```
$ git status --short
 M HANDOFF.md
 M README.md
 M index.js
 M package.json
 M tests/prompt-split.mjs
?? ANALYSIS-cache-ttl-2026-12-06.md
?? ANALYSIS-runtime-context-2026-12-06.md
?? HANDOFF-research-2026-12-06.md
?? HANDOFF-v1.1.2-INPROGRESS.md
?? RELEASE-NOTES-v1.3.0.md
?? tests/index-freeze.mjs
?? tools/
$ git stash list
stash@{0}: On main: wip: settings-page injectExternal toggle (paused before tests)
```

**v1.3.0 的全部改动都在工作树里，一次都没提交。** 接手第一件事是决定提交还是回退。
`stash@{0}` 是更早的 `injectExternal` 设置页开关半成品；HANDOFF.md §33 末尾写「按 §6.4 的结论
不要按原样继续」——但仓库里**没有 §6.4**（§6「测试与审查流程」下面根本没有二级编号，
`6.4` 不存在）。所以这是条断引用：要处理这个 stash，得自己重新判断值不值得续。

---

## 1. 结论速查

| 项 | 状态 | 说明 |
|---|---|---|
| 代码正确性 | **好** | 四个边界都处理对了，见 §2 |
| 测试 | **29 套全绿** | 新增 `tests/index-freeze.mjs`（5 组断言，§33 写的「7 组」不准） |
| 收益论证 | **有水分** | 「28 次」是段出现次数，不是触发重发次数；真实可省 **19 次**，见 §3 |
| 默认值 | 可接受 | 但有代价没写进 README，见 §2.4 |
| 风险 | 低 | `indexRefresh: "change"` 可随时回退 |

---

## 2. 代码复核：四处边界都对了

### 2.1 选了 `contentGeneration` 而不是 `replaceGeneration`（关键）

DSH 的 `SessionSurface` 有两个版本号（`app.asar` 搜 `interface SessionSurface`）：

```ts
readonly replaceGeneration: number
readonly contentGeneration: number
```

增量逻辑（搜 `applySurfacePlan`）：

```js
else if (plan?.kind === "replace") { ...; state.replaceGeneration += 1; state.contentGeneration += 1 }
else if (plan?.kind === "project") { ...; state.contentGeneration += 1 }
```

`contentGeneration` 是 `replaceGeneration` 的**超集**（replace 和 project 都会让前者自增）。
用前者做失效键，图片省略引起的 project 重排也会 reseed；用后者会漏。**选对了。**

### 2.2 `SessionHeader.id` 确实存在

搜 `interface SessionHeader` → `readonly id: SessionId`，是必填字段。`sessionIdOf` 里的
`h?.id ?? h?.sessionId` 后备没关系，`sessionId` 实际不会出现。

### 2.3 取不到 sessionId 就不冻结（降级正确）

用一个空 key 会让两个会话互相串文本，属灾难级 bug。当前实现退回「每次重读」，对。

### 2.4 代价描述缺一条：直写路径

`bumpIndexEpoch` 只挂在四个工具上（`index.js:3309 / 3456 / 3570 / 4012`）：

| 工具 | 是否 bump |
|---|---|
| `memory_save` | 是 |
| `memory_update` | 是 |
| `memory_delete` | 是 |
| `memory_reindex`（`written > 0`） | 是 |
| **`write` / `edit` 直写记忆目录** | **否** |
| autoExtract（后台抽取） | 否（这是有意省的） |

插件支持模型用 `write`/`edit` 直接写记忆 `.md`（`stampExternalWrites` 就是为这条路径准备的），
但那条路径不 bump。后果：模型用 `write` 存了记忆，索引在本会话内看不到它。
**release notes 只写了 autoExtract 这一种代价，没写直写路径。** 建议在 README 的
`indexRefresh` 说明里补一句，否则这是个会被反复踩的坑。

---

## 3. 收益论证的问题：28 → 19

### 3.1 两个数字不是一回事

`RELEASE-NOTES-v1.3.0.md` 与 `HANDOFF.md` §33 都用了「28 次 → 每会话 1 次（−75.6%）」。
回查 `HANDOFF-research-2026-12-06.md` §2.3 的表，那一列的表头是**「出现次数」**：

| section | 出现次数 | 字符 | 占注入总量 |
|---|---:|---:|---:|
| **`zcode-memory`** | **28** | **133,869** | **7.50%** |

**28 是「zcode-memory 段出现在多少次快照里」，不是「它触发多少次重发」。**
一个段出现了 28 次，其中多数是因为别的 section 变了、整条快照被重发，记忆段只是被连着重算。

### 3.2 实测「因它而重发」的真实次数

用 `tools/audit-runtime-context.mjs` 同源数据（210 会话），逐次比对相邻快照的 section 集合，
把「变化段」拆开统计：

```
快照重发总数(有变化的): 383
  仅 zcode-memory 变（冻结可省）: 19
  zcode-memory + 其他一起变（冻结省不掉）: 2
  仅其他段变（与记忆无关）: 362

其他驱动段 top:
  lingshu:session-window: 295
  app:web-surface: 57
  lingshu:auto-recall: 13
  dsh-image-gen:image-defaults: 12
  dsh-image-gen:canvas: 8
```

**冻结真正能省的是 19 次，占 383 次的 5%。** 另外 2 次是「记忆和别的段一起变」，
冻结了照样要重发（只是重发内容少了记忆那一小块）。

### 3.3 为什么这个区别重要

- 写「−75.6%」会让人以为省了四分之三的注入开销，实际省的是 **19/383 = 5% 的重发次数**，
  且这 19 次里有相当部分本来就轻（`+3c` 那种）。
- **`lingshu:session-window` 一个段就驱动 295 次（77%）**，它每回合变的话，
  记忆冻结的收益基本被盖过——这条不在本插件管辖内，但决定了本版性价比。
- 研究文档 §2.3 自己写得很清楚：「快照间隔中位数 0.24 分钟，80.2% 小于 5 分钟——
  驱动源是 `dsh-image-gen:canvas` / `web-surface`，**不是记忆**」。
  §33 引用时把「不是记忆」这个前提丢了。

### 3.4 建议怎么改

把两处「28 次 → −75.6%」改成：

> 记忆段出现在 28/592 次快照中；其中因它**单独变化**而触发的重发为 **19 次**
> （全量重发 383 次）。冻结消掉这 19 次，并使其余重发不再携带记忆段。
> 注意 77% 的重发由 `lingshu:session-window` 驱动，不在本插件范围内。

**不改也不会崩，但下一个人复核时会发现问题** ——本文档就是为了避免这件事。

---

## 4. 待决事项（按优先级）

| # | 事项 | 建议 | 工作量 |
|---|---|---|---|
| 1 | 提交还是回退 v1.3.0 | **提交**。代码正确、有测试、有回退开关，默认值收益虽小于宣称但为正 | 分钟级 |
| 2 | 修正 28 → 19（release notes + HANDOFF §33） | **改**。这两个文件是长期参考，数字错了会误导后续决策 | 分钟级 |
| 3 | README 补「直写路径不 bump」 | **补**。见 §2.4 | 分钟级 |
| 4 | 查 `lingshu:session-window` 是否真每回合变 | **值得查**。它决定本版是否还有意义；不在本仓库 | 未知 |
| 5 | `stash@{0}`（injectExternal 开关） | 保持挂着，或丢弃。别按原样继续（§33 引的 §6.4 不存在，需自行判断） | — |

### 关于 #4

如果确认 `lingshu:session-window` 每回合都变，那么：

- 记忆冻结的 19 次收益会被它触发的重发吞掉大部分 → 本版实际价值更小；
- 但它仍是**正确方向**（把易变内容按会话冻结），只是被宿主侧更热的段掩盖；
- 真要继续优化，下一个目标应该是 `session-window`（295 次）和 `web-surface`（57 次），
  而不是记忆段。

---

## 5. 本文引用的可复现手段

```powershell
# 全量归因（§3.2 的数据源）
node tools\audit-runtime-context.mjs --summary --dir 'D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--'

# 单会话明细
node tools\audit-runtime-context.mjs 'D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--\session-xxx\session.v4.jsonl.zstd'

# 测试
npm test
```

脚本要点（改脚本前必读）：

- **多帧 zstd**：会话文件是逐帧拼接，整体解只会得到第一帧（只剩 `{"type":"session",...}`）。
  必须按 magic `28 b5 2f fd` 切帧逐个解。
- **归因顺序**：冷启动 → 空闲 >10min → 注入。顺序错了结论会反
  （`ANALYSIS-runtime-context` §1.2 有详细说明，我自己第一版就错在这里）。
- **比值用中位数而非合计**：离群步（工具结果/图片，`inputTokens` 可达 40 万）会主导合计。

---

## 6. 相关文档

| 文档 | 用途 |
|---|---|
| `HANDOFF.md` §33 | v1.3.0 的落地记录（**数字待修正**，见 §3.4） |
| `HANDOFF-research-2026-12-06.md` | 四路调研原始数据与更正表（§2.3 是本文 §3 的依据） |
| `RELEASE-NOTES-v1.3.0.md` | 发布说明（**数字待修正**） |
| `ANALYSIS-runtime-context-2026-12-06.md` | 注入开销分析（注意其 §4.2 缺陷 A 已被证伪，见 research §3） |
| `ANALYSIS-cache-ttl-2026-12-06.md` | TTL 分桶与冷步归类 |
| `FIX-PLAN-2026-12-05.md` | 四条确定性缺陷，问题 1 是索引截断的天花板 |
