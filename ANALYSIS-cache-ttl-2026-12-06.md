# 缓存 TTL 的真实形态与过期成本（2026-12-06）

基线：`D:\DeepSeek-Workspace\dsh-zcode-memory`，HEAD `afcf0d6`（v1.2.1）。
宿主：DSH `D:\Programs\DeepSeek-Harness\resources\app.asar`（209,083,008 字节），provider `workbuddy` / `deepseek-v4.1-flash`。
数据源：本机 210 个会话，`D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--`，`session.v4.jsonl.zstd`，`createdAt` 跨 2026-10-03 → 2026-12-06（64 天）。
provider 配置：`D:\DeepSeek-DSH\settings.yaml`（`llm-pi-ai.providers.magpie`，`api: openai-completions`，`baseURL: http://127.0.0.1:3425/v1`）。

本文所有数字由同一条命令复现（脚本全文见附录 A）：

```powershell
node C:\Users\Lenovo\AppData\Local\Temp\zcm-research-ttl\ttl-stats.mjs `
     "D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--"
```

实测基线（与旧文档 `ANALYSIS-runtime-context-2026-12-06.md` 完全一致）：

```
会话 210（fork/续会话 155）  assistant step 13298
input=112,157,150  cacheRead=1,962,524,928  output=11,211,181  整体命中 94.59%
输入侧账单（全价 token 当量，cacheRead×0.1）= 308,409,643
```

---

## 0. 怎么读这份文档

四个问题按「结论 → 证据（含分母）→ 机制（带搜索关键字）→ 决策点」组织。

**四类证据强度**，每个结论都标注：

| 标记 | 含义 |
|---|---|
| 实测 | 从本机会话日志直接统计，给出命令和分母 |
| 代码级 | 从 `app.asar` 解出的实现/配置直接读到，给文件路径 + 关键字 |
| 官方文档 | 厂商文档原话（文末给链接） |
| 推断 | 由「实测 + 代码级」推演，没有直接证据，明确标注 |

三条纪律（沿用旧文档，本文自己又踩了一次）：

- **行号一律不写**，定位靠关键字。asar 里全是压缩/打包过的文件，行号没有意义。
- **分母必须写在每一句里。** 「整体命中」「聚合命中」「单步命中率」「掉缓存步占比（dead%）」是四个数。
  本文新增一个：**dead% = 该桶内 `cacheRead/(input+cacheRead) < 50%` 的步占比**。在 TTL 问题上它比聚合命中率可靠得多（§1.2 解释原因）。
- **前缀是否被改写，是本问题的最大混淆项。** 不先控制它，会把「prompt 变了」的账算到「缓存过期」头上。

### 一个必须先说清的数据质量问题

210 个会话里 **155 个带 `parentSession`**（fork / 续会话 / subagent），fork 会把父会话的历史整段复制过来，
所以同一个 `(gap, input, cacheRead)` 会在多个会话里重复出现（例如 `session-063ea0b8` / `0da5a978` / `55bb8b1d` / `7ba64a8d`
在 idx 230 处的数值逐位相同）。因此：

- 本文的 n 是**步数**，不是独立实验次数；Wilson 置信区间偏窄，只能当量级参考。
- 这不影响方向性结论（每组都有上千步），但**不要拿 n=6 的桶下结论**——本文对 n<20 的桶一律标出并降级。

---

### 结论速查

| # | 问题 | 结论 | 证据强度 |
|---|---|---|---|
| 1 | 真实 TTL 阈值 | **不存在确定性 TTL。** 前缀不变时，掉缓存率在 **45–60s → 60–75s 之间从 3.3% 跳到 12–14%**，之后 1–20min 稳定在 15–27%，20min 以上 43%。观察到 498 分钟空闲仍 99.8% 命中。旧文档的「10 分钟」是归因阈值，不是物理 TTL | 实测，12,214 步 / 11,838 步 |
| 1b | 为什么 >10min 命中率看起来「崩塌」 | **>10min 的 33 个掉缓存步里，26 个（78.8%）是前缀被改写**（tools 列表 / system prompt 变），不是过期 | 实测，47 步逐条归因 |
| 2 | 过期一次损失多少钱 | 旧口径（>10min）：**44 事件 / 717.6 万全价 token / 输入侧账单 2.33% / ¥14.4–28.7**。剔除前缀改写后**只剩 0.48% / ¥3.0–6.0** | 实测 |
| 3a | DSH 是否声明 TTL | Anthropic 格式：**显式 `cache_control:{type:"ephemeral"}`，默认 5 分钟；`cacheRetention:"long"` 且 provider 支持才加 `ttl:"1h"`**。DeepSeek/OpenAI-compat：**完全不声明**，靠上游自动缓存 | 代码级 |
| 3b | 有没有保活 | **没有。** 宿主里所有 `keepalive` 命中都是 HTTP/WebSocket 传输层，没有任何「按会话前缀周期性重发」的代码路径 | 代码级（搜索否定） |
| 3c | cacheRead 从哪来 | **provider 原始 usage**，不是宿主估算：`prompt_cache_hit_tokens` / `cached_tokens` / `cache_read_input_tokens`；且 `input = prompt_tokens − cacheRead − cacheWrite` | 代码级 |
| 4 | provider 语义 | DeepSeek：自动、无 TTL、闲置「几小时到几天」后清除、best-effort。Anthropic：显式 `cache_control`、5min / 1h。OpenAI：自动、≥1024 token、默认 5–10min | 官方文档 |
| 5 | 能怎么办 | **保活 ping 在经济学上不成立**（收益比 0.30 @10min）。性价比排序：① 稳定 tools/system 提示 ② 长会话空闲后新开（前缀 >2.7 万 token 时更便宜）③ 接受 ④ 保活/预热（无效或负收益） | 实测 + 推断 |

---

## 1. 真实的 TTL 阈值是多少

### 1.1 结论

**没有「N 分钟后必然过期」这回事。** 数据给出的是一条**概率性存活曲线**，形状是：

1. **0–45 秒：几乎不掉**（dead 1.0%–2.0%）。
2. **45–60s → 60–75s：一个真实的台阶**，dead 从 3.3% 跳到 12.4%（细桶 14.3%）。这是全表唯一像「阈值」的地方。
3. **1–20 分钟：平台期**，dead 在 14%–27% 之间波动，不随时间单调上升（n=7~78，噪声大）。
4. **20 分钟以上：43%**（14 步），60 分钟以上样本太少（n=6，67%），只能当「大概率掉」。
5. **反例存在且不少**：498 分钟（8.3 小时）空闲仍命中 99.8%（179,328 cached tokens）；39 分钟 99.0%；33 分钟 99.5%。

所以对「多少空闲才会真正掉缓存」的正确回答是：

> **60 秒是经验拐点**（掉缓存概率从 ~3% 升到 ~13%）；**但 60 秒之后不是「必掉」，而是「1/5 到 1/3 的概率掉」**，且到 8 小时仍有个案命中。把它当成 10 分钟硬 TTL 会同时高估短期损失、低估「前缀改写」这个真凶。

### 1.2 证据 A：朴素分桶（分母写清）

`deepseek-v4.1-flash`、有前序 step 的样本，n=12,214。gap 用相邻 `step/start` 的时间差（即相邻两次请求的间隔，含工具执行时间）。

| 间隔 | n | 聚合命中率 | 单步命中率中位数 | dead%（hit<50%） |
|---|---:|---:|---:|---:|
| 0–15s | 9,345 | 97.5% | 99.5% | 1.5% |
| 15–30s | 1,636 | 96.1% | 99.3% | 2.9% |
| 30–45s | 635 | 90.2% | 99.2% | 7.4% |
| 45–60s | 198 | 89.0% | 99.0% | 6.6% |
| 1–1.5min | 136 | 84.0% | 98.8% | 15.4% |
| 1.5–2min | 61 | 69.4% | 97.1% | 24.6% |
| 2–3min | 83 | 65.2% | 97.5% | 31.3% |
| 3–5min | 38 | 63.2% | 96.9% | 28.9% |
| 5–10min | 35 | 74.4% | 96.3% | 25.7% |
| 10–20min | 11 | 56.6% | 91.0% | 45.5% |
| 20min+ | 36 | 14.8% | 0.8% | 77.8% |

**这张表本身就会骗人，必须同时看中位数：**

- 「聚合命中率」在 2–3min 只有 65.2%，但**中位数是 97.5%**。原因是少数「整段 40 万 token 前缀全未命中」的步把合计拉垮了，而绝大多数步是好的。
- 3–5min 的聚合命中率（63.2%）反而**低于** 2–3min（65.2%），5–10min 又回到 74.4%——如果真有 TTL，不可能这么非单调。这说明驱动因素是**二值的（整段命中 / 整段不命中）**，不是「逐渐衰减」。
- 因此本文一律用 **dead%（整段没命中的步占比）** 作为 TTL 的观测量，聚合命中率只用来算钱（§2）。

### 1.3 证据 B：最大混淆项是「前缀被改写」，不是时间

这是本文最重要的发现。判「前缀是否被改写」用了五个硬信号（任一发生即算改写）：

- `request/header` 的哈希变了（含 `tools` 数组和 `config`）
- `system/message` 的哈希变了
- `developer/message` 里出现 `tool-addition` / `tool-removal`（工具注册表变动）
- `compaction/prune` / `compaction/start` / `compaction/end`
- `image/offload`

**没有**把 `agent/inbox/spliced` 的 `removedCount` 算进去——那是 inbox 消费（`{"target":"next-turn","removedCount":1,"inserted":[]}`），不是 prompt 改写。这一点很容易搞错，算进去会把 dead 率虚高到 32.9%（笔者第一版就是），正确值是 3.1%（376/12,214）。

分桶看「前缀被改写」的比例：

| 间隔 | 前缀被改写占比 |
|---|---:|
| 0–15s | 1.8%（167/9,345） |
| 15–30s | 3.5%（58/1,636） |
| 30–45s | 12.0%（76/635） |
| 45–60s | 9.1%（18/198） |
| 1–1.5min | 5.1%（7/136） |
| 1.5–2min | 11.5%（7/61） |
| 2–3min | 6.0%（5/83） |
| 3–5min | 18.4%（7/38） |
| 5–10min | 14.3%（5/35） |
| 10–20min | 36.4%（4/11） |
| **20min+** | **61.1%（22/36）** |

**20 分钟以上的「空闲」里，六成同时发生了前缀改写。** 二者在事件上高度耦合（长时间不用的会话被重新打开时，MCP 工具集、team/advisors 段、模型选择都会重算），
所以「空闲越久命中越差」里有很大一块根本不是时间造成的。

对 >10min 的 47 个 ds 步做逐条归因：

```
n=47   前缀被改写=26（其中 dead 26，即 100%）   前缀稳定=21（其中 dead 7，即 33%）
dead 总数=33，可归因于前缀改写 = 26/33 = 78.8%
```

那 26 个的命中率全部在 0%–9.6% 之间（典型：`hdr+sys+toolReg` 三个信号同时变）。**前缀一变，缓存必死，与空闲多久无关。**

> 注：旧文档的「空闲 >10min → 45 步 / hit 29.37%」用同样口径能复现（本文 44 步 / 29.35%，差 1 步是因为用 `step/start` 而非 assistant 消息时间算 gap）。这个桶里 78.8% 的损失其实不是 TTL。

### 1.4 证据 C：把前缀改写剔掉后的真实存活曲线

只看 `前缀稳定` 的 11,838 步：

| 间隔 | n | dead% | 95% CI（Wilson，偏窄） | 其中新回合占比 |
|---|---:|---:|---|---:|
| 0–15s | 9,178 | **1.0%** | [0.8, 1.2] | 0.1% |
| 15–30s | 1,578 | 1.5% | [1.0, 2.3] | 0.8% |
| 30–45s | 559 | 2.0% | [1.1, 3.5] | 3.0% |
| 45–60s | 180 | **3.3%** | [1.5, 7.1] | 10.0% |
| 1–1.5min | 129 | **12.4%** | [7.8, 19.2] | 20.2% |
| 1.5–2min | 54 | 16.7% | [9.0, 28.7] | 33.3% |
| 2–3min | 78 | 26.9% | [18.3, 37.7] | 41.0% |
| 3–5min | 31 | 19.4% | [9.2, 36.3] | 54.8% |
| 5–10min | 30 | 16.7% | [7.3, 33.6] | 50.0% |
| 10–20min | 7 | 14.3% | [2.6, 51.3] | 71.4% |
| 20min+ | 14 | 42.9% | [21.4, 67.4] | 100% |

细桶（把 60s 前后切细）：`30–45s 2.0%` → `45–60s 3.3%` → `60–75s 14.3%` → `75–90s 11.0%`。
**台阶就在 60 秒这一刀。**

阈值敏感性：把 dead 的门槛从 50% 换成 20% 或 80%，1–2min 桶的 dead 率变成 11.5% / 13.7% / 18.6%，
2–3min 桶 24.4% / 26.9% / 32.1%——**台阶位置不变，绝对水平浮动约 ±5 个百分点**。
（5–10min 桶对阈值更敏感：6.7% / 16.7% / 30.0%，说明这一段有更多「部分命中」，样本也只有 30 步，不要细读。）

同一批数据里「还能命中」的极端样本（说明不是硬 TTL）：

```
gap=498min  hit=99.8%  cached=179,328
gap=39min   hit=99.0%  cached= 67,840
gap=33min   hit=99.5%  cached=208,000
gap=17min   hit=99.6%  cached=370,944
gap=10min   hit=99.9%  cached=449,408
```

也有反例：`gap=11764min（8.2 天）hit=0.9%`、`gap=4069min hit=0.1%`——但这两个的前缀都被改写了，属于 §1.3。

### 1.5 机制：为什么是 60 秒，为什么又不是硬 TTL

**能确定的（代码级）：**

- 这个 provider 走 `api: openai-completions`（`settings.yaml` → `llm-pi-ai.providers.magpie`）。
- DSH 对非 Anthropic 格式**不发任何缓存指令**：
  `@earendil-works/pi-ai/dist/api/openai-completions.js`，搜 `getCompatCacheControl`——
  `if (compat.cacheControlFormat !== "anthropic" || cacheRetention === "none") return undefined`。
  而 `cacheControlFormat` 只在 `provider === "openrouter" && model.id.startsWith("anthropic/")` 时才被推断成 `"anthropic"`
  （同文件搜 `const cacheControlFormat =`）。
- 会话里的 `request/header` 只有 `{config:{provider,model,reasoningEffort}, tools:[...]}`（实测抽样），
  确实没有 `cache_control` / `prompt_cache_key` / `ttl` 任何一个字段。
- 所以本 provider 的缓存完全由上游自动前缀缓存决定。**DeepSeek 官方语义是「无 TTL、闲置几小时后清、best-effort」（§4）**，解释不了 60 秒台阶。

**只能推断的（标注为推断）：**

60 秒这个数字不像任何厂商的 prompt cache 参数，更像**链路层的空闲回收**：
本地网关（`127.0.0.1:3425`）→ 中转 → 上游，中间任何一跳的 HTTP 连接/会话粘性闲置 ~60s 后回收，
下一次请求被路由到另一个上游实例，而那台机器上没有这段 KV。DSH 侧也确实没开粘性头：
`getCompat` 里 `sendSessionAffinityHeaders: isOpenRouter`（`openai-completions.js`），本 provider 不是 openrouter。
这个解释同时说明了三个现象：① 台阶在 60s 而不是 5min；② 过了台阶仍有两三成命中（路由恰好回到原实例）；③ 8 小时也能偶尔命中。

**测不出来的：** 具体是哪一跳、超时值是不是恰好 60s、中转是否有独立缓存层。
需要网关侧日志/配置才能定论，本机只有客户端视角。**不要把它写成「TTL = 60s」**，应写成「经验存活曲线 + 60s 台阶」。

### 1.6 决策点

- **不要再把「10 分钟」当 TTL** 写进任何策略或告警。它对不上数据。
- 如果要做任何「空闲后」优化，切分点用 **60 秒**（拐点），不是 10 分钟。
- 优化目标应优先放在 **§1.3 的前缀稳定** 上：把 26/33 那部分干掉，比省那 7 个真过期事件划算得多（见 §5）。

---

## 2. 过期一次损失多少钱

### 2.1 结论

按旧文档口径（`cacheRead>0` 且 `gap>10min`，即「热着走开、回来重启」）：

> **44 个事件，未缓存 7,973,026 token，损失 717.6 万全价 token，占输入侧账单 2.33%，折 ¥14.4（¥2/M）～ ¥28.7（¥4/M）。**

但把这 44 个事件里的前缀改写剔掉后，**真·TTL 损失只剩 0.48%（¥3.0–6.0）**。
另外，若阈值按实测拐点取 1 分钟，事件数 466、损失占 7.72%（¥47.6–95.2）——因为 1–10 分钟这段本来就有 15–27% 的掉缓存率。

**一句话：按旧口径算是「2.3% 的账单」，按可归因于 TTL 的部分算是「0.5%」。两者差 5 倍，差额全是 prompt 前缀被改写。**

### 2.2 口径（必须写清，否则数字对不上）

- 1 个「过期事件」= 相邻两步间隔 ≥ T 的那一步。损失 = `inputTokens × (1 − 0.1)`，即「本该按 0.1 价命中、实际按 1.0 价计费」的差额。
- 分母「输入侧账单」= `Σinput + 0.1×ΣcacheRead` = **308,409,643** 全价 token 当量（不含输出）。
- 输出另算：`Σoutput = 11,211,181`。若输出按 ¥3/M，总账单 342,043,186；按 ¥8/M（DeepSeek 官方 4× 输入价），398,099,091。
  含输出后占比会从 2.85% 降到 2.57% / 2.21%（见 §2.4 表）。
- 注意：真实 DeepSeek 的命中/未命中价比不是 1/10（官方 V4.1-Flash 是 $0.006 vs $0.30，约 1/50）。用 1/10 是旧文档口径，**偏保守**（低估约 9%），不影响结论方向。

### 2.3 五组数字（同一分母，方便横向比）

| 口径 | 事件数 | 未缓存 token | 损失（全价 token） | 占输入侧账单 | ¥2/M | ¥4/M |
|---|---:|---:|---:|---:|---:|---:|
| 旧文档口径（全模型，cr>0，gap>10min） | 44 | 7,973,026 | 7,175,723 | **2.33%** | ¥14.4 | ¥28.7 |
| 全模型，gap>10min（含冷启动） | 53 | 9,773,000 | 8,795,700 | 2.85% | ¥17.6 | ¥35.2 |
| 全模型，gap≥5min | 93 | 11,574,502 | 10,417,052 | 3.38% | ¥20.8 | ¥41.7 |
| 全模型，gap≥1min | 466 | 26,452,307 | 23,807,076 | 7.72% | ¥47.6 | ¥95.2 |
| ds，gap>10min | 47 | 9,444,875 | 8,500,388 | 2.76% | ¥17.0 | ¥34.0 |
| **ds 前缀稳定，gap>10min** | **21** | **1,659,906** | **1,493,915** | **0.48%** | **¥3.0** | **¥6.0** |
| ds 前缀稳定，gap≥1min | 343 | 11,473,960 | 10,326,564 | 3.35% | ¥20.7 | ¥41.3 |

（`ds` = `deepseek-v4.1-flash`，共 12,214 步；全模型 = 13,298 步，含 `hy4free` 等非缓存模型。）

### 2.4 反事实：如果这些事件和热步一样 96.23% 命中

热步（无注入、非空闲）命中率 96.23%（旧文档口径，`12,345 步`）。把事件步按 96.23% 重算：

| 口径 | 实际输入成本 | 反事实成本 | 差额（全价 token） | 占输入侧账单 | ¥2/M | ¥4/M |
|---|---:|---:|---:|---:|---:|---:|
| 旧文档口径（44 事件） | 8,304,264 | 1,511,455 | 6,792,809 | 2.20% | ¥13.6 | ¥27.2 |
| 全模型 gap>10（53） | 10,104,238 | 1,752,525 | 8,351,713 | 2.71% | ¥16.7 | ¥33.4 |
| ds 前缀稳定 gap>10（21） | 1,964,290 | 629,973 | 1,334,317 | **0.43%** | ¥2.7 | ¥5.3 |

含输出的总账单占比（以「全模型 gap>10」的 8,795,700 为例）：

| 输出单价假设 | 总账单 | 损失占比 |
|---|---:|---:|
| 不计输出（主口径） | 308,409,643 | 2.85% |
| ¥3/M（推断） | 342,043,186 | 2.57% |
| ¥8/M（DeepSeek 官方 4×，推断） | 398,099,091 | 2.21% |

### 2.5 单事件分布（为什么不能只看均值）

>10min 事件的 `prefix = input+cacheRead`：**p10=77,149，p50=226,685，p90=453,370，max=498,422**。
单事件损失中位数 156,830 全价 token。

即：**一次过期通常是「二十多万 token 重新按全价读一遍」**。这也解释了 §2.1 的金额为什么看起来「不大」——
单价低（¥2/M），22.7 万 token 的一次全价重读也就 ¥0.4～0.8，44 次合计 ¥14–29。**痛感在账单占比和延迟，不在绝对金额。**

### 2.6 决策点

- 想降这笔钱，**优先砍前缀改写**（26/33 的 dead 事件），不是买保活。
- 如果只看金额，**这笔钱小到可以接受**（¥14–35 / 210 个会话 / 约两个月）。真正值得治的是 §5 的「长会话首次回来要重读 20 万 token」带来的**首字延迟**，不是钱。
- 报数时务必说清分母：2.33%（旧口径）/ 2.85%（含冷启动）/ 0.48%（真 TTL）。**只报一个数会误导。**

---

## 3. DSH 侧有没有 TTL / 保活机制

### 3.1 结论

| 子问题 | 结论 | 证据强度 |
|---|---|---|
| 是否显式声明 TTL | **分 provider。** Anthropic 格式声明 `{type:"ephemeral"}`（默认 5min）；`cacheRetention:"long"` 且 provider 支持 1h 才加 `ttl:"1h"`。DeepSeek/OpenAI-compat **不声明任何东西** | 代码级 |
| 声明在哪个适配器 | `@earendil-works/pi-ai/dist/api/anthropic-messages.js` 的 `getCacheControl`；`.../api/openai-completions.js` 的 `getCompatCacheControl` | 代码级 |
| 是 5 分钟还是别的 | **默认 short = 5 分钟**（这是「客户端请求的」语义，不是「服务端保证」）；`long` = 1h | 代码级 + 官方文档 |
| 有没有保活/续期 | **没有。** 无定时 ping、无空回合复用、无「刷新缓存」调用 | 代码级（搜索否定） |
| cacheRead 从哪来 | **provider 原始 usage**。不是宿主估算 | 代码级 |
| 不同 provider TTL 是否不同 | 是。Anthropic 5m/1h；OpenAI 5–10min（`in_memory`）；DeepSeek 无 TTL（小时–天）。本机 workbuddy 系实际表现见 §1 | 官方文档 + 实测 |

### 3.2 证据（逐条，带文件与关键字）

**(a) Anthropic 格式：显式声明，默认 5 分钟**

`dsh/node_modules/@earendil-works/pi-ai/dist/api/anthropic-messages.js`，搜 `function getCacheControl`：

```js
function resolveCacheRetention(cacheRetention, env) {
  if (cacheRetention) return cacheRetention;
  if (getProviderEnvValue("PI_CACHE_RETENTION", env) === "long") return "long";
  return "short";                       // ← 默认 short
}
function getCacheControl(model, cacheRetention, env) {
  const retention = resolveCacheRetention(cacheRetention, env);
  if (retention === "none") return { retention };
  const ttl = retention === "long" && getAnthropicCompat(model).supportsLongCacheRetention ? "1h" : undefined;
  return { retention, cacheControl: { type: "ephemeral", ...(ttl && { ttl }) } };
}
```

`{type:"ephemeral"}` 不带 `ttl` 就是 Anthropic 的 5 分钟档（§4）。`supportsLongCacheRetention` 是 provider 声明位
（`compat-schema.js` 里有该字段；provider 数据里 `baseten`/`fireworks` 等明确写 `supportsLongCacheRetention:false`）。

**(b) OpenAI 兼容格式：本 provider 什么都不发**

同目录 `openai-completions.js`，搜 `function getCompatCacheControl`：

```js
function getCompatCacheControl(compat, cacheRetention) {
  if (compat.cacheControlFormat !== "anthropic" || cacheRetention === "none") return undefined;
  const ttl = cacheRetention === "long" && compat.supportsLongCacheRetention ? "1h" : undefined;
  return { type: "ephemeral", ...(ttl ? { ttl } : {}) };
}
```

而 `cacheControlFormat` 的来源（同文件搜 `const cacheControlFormat =`）：

```js
const cacheControlFormat = provider === "openrouter" && model.id.startsWith("anthropic/") ? "anthropic" : undefined;
```

`prompt_cache_key` 也只在两种情况下发（同文件搜 `prompt_cache_key:`）：
`model.baseUrl.includes("api.openai.com")`，或 `cacheRetention === "long" && supportsLongCacheRetention`。
本机 provider 的 `baseURL` 是 `http://127.0.0.1:3425/v1`，两条都不满足。**结论：请求体里没有缓存字段。**
会话日志侧交叉验证：抽样的 `request/header` 只有 `{config, tools}` 两个键，没有任何缓存字段。

**(c) 保活：没有**

- 全库搜 `keepalive` / `keep_alive` / `ping`：命中全部在传输层——`undici/lib/web/fetch/*`、`openai/realtime/websocket.js`、
  `@opentelemetry/otlp-exporter-base/*`。**没有一个在 `dsh-*` 的 LLM 调用路径上。**
- 搜 `setInterval` + 模型请求的组合：没有「按会话重发前缀」的路径。
- 设计上也没有这个接口：DeepSeek/OpenAI 都没有「刷新缓存」API；要续期只能重发整个前缀（也就是再做一次真实请求）。
  这一点直接决定了 §5.3 的经济性。

**(d) cacheRead 是 provider 原始 usage**

`openai-completions.js`，搜 `function parseChunkUsage`：

```js
const cacheReadTokens = rawUsage.prompt_tokens_details?.cached_tokens
  ?? rawUsage.prompt_cache_hit_tokens      // DeepSeek
  ?? rawUsage.cached_tokens                // Kimi
  ?? 0;
const cacheWriteTokens = rawUsage.prompt_tokens_details?.cache_write_tokens || 0;
const input = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);   // ← 关键
```

`inputTokens` 是**减掉缓存之后的**未缓存量，所以 `cacheRead/(input+cacheRead)` 就是真实命中率，
本文/旧脚本的算法是对的；这不是宿主估算。
Anthropic 路径在 `dsh-llm-deepseek/lib/index.js` 里搜 `cache_read_input_tokens`，映射 `cache_read_input_tokens → cacheReadTokens`、
`cache_creation_input_tokens → cacheWriteTokens`（那是 DeepSeek 的 Anthropic 兼容端点）。

**(e) 扫描到的「疑似关键字」其实都不是**

| 关键字 | 实际含义 | 与本问题关系 |
|---|---|---|
| `cacheHint` | MCP 结果缓存（`ttlMs` / `cacheScope`），`@modelcontextprotocol/client` | 无关（是 MCP 工具结果，不是 prompt） |
| `keepAlive` / `keepalive` | HTTP/WS 连接保活 | 无关（不刷新 KV cache） |
| `ttl` | Anthropic 的 `ttl:"1h"`；MCP `ttlMs`；JWK | 只有 Anthropic 那个与本问题有关 |
| `prompt_cache_key` | OpenAI 的缓存路由键 | 本 provider 不发 |
| `ephemeral` | Anthropic `cache_control` 的 type | 本 provider 不发 |

### 3.3 机制小结（因果链）

```
DSH 组装 prompt（system + tools + 历史）
  ├─ provider 是 anthropic-messages → 加 cache_control:{type:"ephemeral"}（+ttl:1h 若 long）
  └─ provider 是 openai-completions（本机）→ 什么都不加
        ↓
本地网关 127.0.0.1:3425 → 中转 → 上游
        ↓
上游自动前缀缓存（DeepSeek 语义：无 TTL、best-effort、闲置数小时后清）
        ↓
上游 usage 回传 prompt_cache_hit_tokens → DSH 记 cacheReadTokens
```

### 3.4 决策点

- 想「显式延长 TTL」：**当前 provider 无接口可调**。`cacheRetention: "long"` 只对声明了 `supportsLongCacheRetention` 的
  anthropic/openai 系 provider 生效；`workbuddy`（openai-completions + 本地网关）不在其列。
- 想「保活」：宿主没有现成开关，要自己在插件里定时发请求——经济性见 §5.3，结论是不划算。
- 想「减少前缀改写」：**宿主侧可控**，见 §5.1。

---

## 4. provider 侧的语义（官方文档）

| 维度 | DeepSeek | Anthropic | OpenAI |
|---|---|---|---|
| 是否要显式声明 | **不用**，默认对所有用户开启 | **要**，`cache_control:{type:"ephemeral"}` 打在 system / 最后一个 tool / 最后一条消息上 | 不用，自动（≥1024 token） |
| TTL / 过期规则 | **没有固定 TTL。**「不再使用后会自动清除，通常在几小时到几天内」；best-effort，不保证 100% 命中 | **默认 5 分钟**（每次使用后续期）；可选 **1 小时**（`ttl:"1h"`，需显式开启且加价） | `in_memory`：闲置 **5–10 分钟**；`24h`：最长 24 小时；GPT-5.6+ 默认 `ttl:"30m"`（最后写入/复用后至少 30 分钟） |
| 命中判定 | 完整匹配某个「缓存前缀单元」；A+B 命中过 A+B，A+C 不命中 A+B，但 A 会被单独持久化，A+D 可命中 A | 精确前缀匹配（含 tools、system、messages，按顺序）；最小可缓存长度随模型不同（约 1024–4096 token） | 前缀匹配，按 128 token 粒度；最小 1024（旧模型 2048） |
| 计量字段 | `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` | `cache_read_input_tokens` / `cache_creation_input_tokens` | `prompt_tokens_details.cached_tokens` |
| 价格关系 | 命中价约为未命中价的 1/20–1/50（V4.1-Flash：$0.006 vs $0.30 峰值） | 缓存写入 1.25×，读取 0.1×；1h 档写入 2× | 缓存读取通常 0.1×–0.5× |

**哪些是官方文档、哪些是社区经验：**

- DeepSeek 的「自动 / 无 TTL / 几小时到几天 / best-effort / 前缀单元匹配」——**官方文档**（`api-docs.deepseek.com/guides/kv_cache`）。
- Anthropic 的「5 分钟 / 1 小时 / 显式 cache_control / 前缀匹配」——**官方文档**，但本机所在区域访问 `platform.claude.com` 返回
  `app-unavailable-in-region`，未能直接抓取原文；此处结论同时被 **代码级** 证据支撑（DSH 的 `getCacheControl` 里
  `{type:"ephemeral"}` 与 `ttl:"1h"` 就是照这个语义实现的）。**标注为「官方文档（转述，未直接取证）+ 代码级」。**
- OpenAI 的「1024 token / 5–10 分钟 in_memory / 24h」——**官方文档**（`developers.openai.com/api/docs/guides/prompt-caching`），经搜索摘要核对。
- 「中转/网关会把缓存打散、粘性路由能提高命中」——**社区经验/推断**。厂商文档不会写这个，本文也没有网关侧证据。

**关键推论（推断）：** 本机 provider 的缓存语义**不可能是 DeepSeek 官方语义**——官方说「几小时到几天」，而实测 60 秒就有台阶。
所以中间那层（本地网关 / 中转 / 上游实例池）在 DeepSeek 之上又叠了一层更短的缓存或路由粘性。
这解释了为什么「换个 provider 命中率就不一样」（`workbuddy` 95.60%、`workbuddy-global` 96.35%、`workbuddy-ai` 97.70%，聚合口径）。

---

## 5. 能怎么办（只写方案，不实现）

### 5.1 排序（按性价比）

| 排名 | 方案 | 预期收益 | 副作用 | 要改宿主？ |
|---|---|---|---|---|
| **1** | **稳定 tools / system prompt**：别让 MCP 工具在回合间增删，别让 team/advisor 段反复开关 | 干掉 **78.8%** 的 >10min 掉缓存事件（26/33）；1–10min 段也能砍掉 5–18% | 需要克制装/卸 MCP；team 模式不要来回切 | 否（配置/使用习惯） |
| **2** | **长会话空闲后新开**（前缀 >2.7 万 token 时更便宜） | 单次回来省 ~8 倍 token（227k → 24k） | 丢历史，要重新交代背景；输出/人力成本可能更高 | 否 |
| **3** | **接受它** | 0 | 无 | 否 |
| 4 | 缩短前缀（compaction / 少塞大文件） | 直接按比例降低每次过期损失 | 丢上下文；compaction 剪历史可能改动前缀（但实测 `compaction/prune` 只有 4.3% 掉缓存，2/46，影响比想象小） | 否（双刃） |
| 5 | 显式延长 TTL | 当前 provider **无接口**；换 Anthropic 系可开 1h | 换 provider；1h 写入加价 | 是（换 provider） |
| 6 | 保活 ping | **负收益**（收益比 0.10–0.42） | 持续烧钱；空闲越久越亏 | 是（要写插件） |
| 7 | 预热（先发小 prompt） | **无效** | 小 prompt 是另一个前缀，不会恢复旧缓存 | 是 |

### 5.2 逐项算账

#### (1) 稳定 tools / system prompt —— 最高性价比

- 事实：>10min 的 26 个 dead 事件，**26/26** 都有 `request/header` 或 `system/message` 变化（`hdr+sys+toolReg` 三连最常见）。
- 机制：DSH 的 `developer/message` 里带 `tool-addition` / `tool-removal`（搜 `tool-addition`），
  请求体的 `tools` 数组随之变化；`tools` 或 system 文本一变，整个前缀哈希就变。
- 做法（不写代码）：① 常驻要用的 MCP，别用完就断；② 不要在一个长会话里反复 `team/mode`、装/卸 skill；
  ③ 换模型前先想清楚（`model/selection` 变更 9 次，8 次 dead）。
- 收益：把 78.8% 的 >10min 损失变成 0，同时改善 1–10min 段。**这是唯一「不花钱只改习惯」的杠杆。**

#### (2) 空闲后不续用旧会话 —— 要算清，不能拍脑袋

| 项 | 数值 | 来源 |
|---|---:|---|
| >10min 事件的 prefix 中位数 | 226,685 token | 实测 |
| 续用旧会话、过期一次的成本 | `226,685 × 1.0`（全价） | 口径 |
| 新开会话首请求 prompt 中位数 | 24,118 token | 实测，205 个会话 |
| 新开会话 p90 | 40,374 token | 实测 |
| 交叉点 | `0.9 × P > 24,118` → **P > 26,800 token** | 计算 |

**结论：前缀超过约 2.7 万 token 时，新开会话在「这一回合」上更便宜**（典型 22.7 万 → 便宜 8.5 倍）。
但代价是丢历史：你需要用一段话（几千 token）重新交代，且模型会失去之前的决策链。
**所以它不是普适优化，只适合「旧上下文已经没用、只是懒得关」的场景。**
注意别把它和「冷启动全价」混为一谈：冷启动确实 0 缓存，但它只读 2.4 万 token，而不是 22.7 万。

#### (3) 保活 ping —— 经济学上不成立

保活必须**重发同一前缀**（没有「刷新缓存」API），所以每次 ping 的成本 ≈ `0.1 × P`。
而一次过期只损失 `0.9 × P × q(T)`，q(T) 是「本来会掉」的概率。收益比：

| 空闲 T | q(dead) 实测 | 期望损失 | 保活成本（1 次/分） | 收益比 |
|---:|---:|---:|---:|---:|
| 2min | 24.4% | 49,729 | 45,337 | **1.10** |
| 5min | 23.5% | 48,004 | 113,343 | **0.42** |
| 10min | 33.3% | 68,006 | 226,685 | **0.30** |
| 30min | 45.5% | 92,735 | 680,055 | **0.14** |
| 60min | 66.7% | 136,011 | 1,360,110 | **0.10** |

（按 prefix=226,685 算；已假设 ping 一定命中、输出成本为 0——对保活最有利的假设。）

**只有「确定 2 分钟内就回来」才勉强不亏**，而那时本来也几乎不掉。**越长的空闲越亏，10 分钟就是 3 倍亏损。**
另外，60 秒台阶意味着 ping 间隔必须 <60s，成本只会更高。**明确结论：不值得做。**

#### (4) 延长 / 显式 TTL

- 当前 provider（openai-completions + 本地网关）：**没有可发的字段**。`cacheRetention` 只在 Anthropic 分支生效；
  `prompt_cache_key` 只对 `api.openai.com` 或 long-retention provider 生效。
- 若换 Anthropic 系 provider：`cacheRetention: "long"` → `ttl:"1h"`（需 `supportsLongCacheRetention`），
  能覆盖 1 小时内的空闲；代价是缓存写入 2× 价。
- 若换 OpenAI 系：OpenAI 官方提供 `prompt_cache_retention:"24h"`，**但当前 DSH 只发 `prompt_cache_key`，没有实现这个字段**——
  要用得改宿主（`openai-completions.js` 的请求组装处）。
- **对 DeepSeek 直连**：无字段可设，官方就是自动 + best-effort；换直连不一定更好（§4 的推断：中转可能才是短命的一环）。

#### (5) 预热 —— 不成立

「先发一个小 prompt 恢复缓存」的前提是**小 prompt 含有旧前缀**。若只发一小段，服务端会为它建一个**新**缓存项，
旧会话的 22.7 万 token 前缀仍然不在。要真正预热只能重发旧前缀，那正是你想避免的那次全价请求。**无效。**

#### (6) 接受它

按 §2：真·TTL 损失 **0.48% / ¥3–6**（210 个会话、约两个月）。金额上完全不值得治。
唯一值得在意的是**首字延迟**（22.7 万 token 重读）和 §1.3 的 prompt 抖动——而那两件事的解法都是 (1)，不是保活。

### 5.3 建议

1. **先做 (1)**：这是唯一「零成本、覆盖 78.8% 损失」的动作。观察一周，看 >10min 桶的 dead% 是否从 ~70% 降到 ~30%。
2. **(2) 只在明确场景用**：超长会话、且用户开场就是「新任务」时，建议新开而不是续。不要做成默认行为。
3. **(3)(5) 不做**；**(4) 不换 provider 就不动**。
4. **不要为这件事改宿主。** 宿主侧能改的只有「前缀稳定性」，而那属于使用/配置层。

---

## 6. 交叉验证：218 个 `cacheRead==0` 步，与「136 个中途未命中」

本节是对另一路并行调研的交叉验证。对方把 218 个 `cacheRead==0` 步拆成
「会话首步 68 + compaction 后 2 + usage 异常 11 + 真实回落 1 + 其它中途未命中 136」，
并推测那 136 步与 §1.3 的「前缀改写」是同一机制。**验证结果：不是。** 但那 136 步反过来把 §1.3 的结论**放大**了。

### 6.1 本节结论

| # | 结论 | 证据强度 |
|---|---|---|
| 1 | 136/137 与 §1.3 **不是同一机制**：前缀改写只占 **16/137 = 11.7%**（gap≤10min 口径 10/129 = 7.8%）。**75/137（54.7%）是 `hy4free`**，它 115 个「有 cacheRead」的步里命中率中位数只有 **0.4%**——是通道基本不缓存，不是过期 | 实测 |
| 2 | 218 冷步的主体**不是 TTL、不是 compaction**：`unknown` 107 步 / 13,745,837 token，占冷 token **67.2%**。三个候选里 **prefix 14.3% > TTL 11.3% >> compaction 0.6%** | 实测 |
| 3 | 把口径从「cr==0」放宽到「所有未命中步」，**prompt 抖动的总成本是 8.97%（183 死步）/ 10.03%（396 步）**，是严格 TTL 损失（0.68%）的 **13 倍**、宽松 TTL 口径（2.96%）的 **3 倍**。§1.3 方向对，但只统计了 >10min 那一小片 | 实测 |

**一句话：** 「136 中途未命中」不是 TTL 的补充证据，而是一面镜子——它照出冷步里最大的两块是
**「通道根本不缓存」（hy4free，3.04%）** 和 **「短间隔全灭，测不出来」（deepseek，1.43%）**，
而不是过期。真正的大钱在**会话中途改 prompt 前缀**（8.97%），那既不属于 TTL，也不属于「空闲」。

### 6.2 218 步的归类（互斥，按优先级）

归类规则（本节所有表共用，脚本 §6.7）：

```
1 usage-anomaly  : assistant/message 没有 usage 对象（input=0，无计量）
2 session-first  : 会话内第一条 assistant step
3 post-compaction: prev 与当前 step 之间有 compaction/*
4 prefix-change  : request/header 或 system/message 变 / tool-addition|removal /
                   team/mode / model/selection / working-directory / image/offload
5 true-ttl       : 以上都不是，且 gap >= 1min（§1 的经验拐点）
6 unknown        : 以上都不是，且 gap < 1min（解释不了 → "测不出来"）
```

先给两个口径：

- 218 个冷步合计 **20,457,344** 未缓存 token，占全部 input（112,157,150）的 **18.2%**；
  按 §2 的 0.9 口径折损 **18,411,610** 全价 token = 输入侧账单的 **5.97%**。
- 其中 **11 步根本没有 usage**（`input=0`），它们不是「未命中」而是「没计量」。
  **有效冷步 = 207**；这 11 步把步数虚增了 5%，但不贡献任何 token。

**全部 218 步（全模型）：**

| 类别 | 步数 | 未缓存 token | 占冷 token | 0.9× 占账单 | ¥2/M | ¥4/M |
|---|---:|---:|---:|---:|---:|---:|
| session-first | 68 | 1,336,745 | 6.5% | 0.39% | ¥2.4 | ¥4.8 |
| usage-anomaly | 11 | 0 | 0.0% | 0.00% | ¥0 | ¥0 |
| post-compaction | 2 | 124,834 | 0.6% | 0.04% | ¥0.2 | ¥0.4 |
| prefix-change | 16 | 2,935,113 | 14.3% | 0.86% | ¥5.3 | ¥10.6 |
| true-ttl | 14 | 2,314,815 | 11.3% | 0.68% | ¥4.2 | ¥8.3 |
| **unknown** | **107** | **13,745,837** | **67.2%** | **4.01%** | **¥24.7** | **¥49.5** |
| TOTAL | 218 | 20,457,344 | 100% | 5.97% | ¥36.8 | ¥73.6 |

**只取 `deepseek-v4.1-flash`（57 步）：** 三块比较均衡，`unknown` 仍然最大。

| 类别 | 步数 | 未缓存 token | 占冷 token | 0.9× 占账单 |
|---|---:|---:|---:|---:|
| session-first | 15 | 362,113 | 4.8% | 0.11% |
| usage-anomaly | 7 | 0 | 0.0% | 0.00% |
| post-compaction | 0 | 0 | 0.0% | 0.00% |
| prefix-change | 11 | 2,222,238 | 29.7% | 0.65% |
| true-ttl | 9 | 1,927,452 | 25.7% | 0.56% |
| unknown | 15 | 2,975,763 | 39.7% | 0.87% |
| TOTAL | 57 | 7,487,566 | 100% | 2.19% |

**排除 `hy4free`（143 步）：** 这是「把不缓存的通道拿掉」后的样子，更接近「正常缓存通道」的分布。

| 类别 | 步数 | 未缓存 token | 占冷 token | 0.9× 占账单 |
|---|---:|---:|---:|---:|
| session-first | 68 | 1,336,745 | 13.3% | 0.39% |
| usage-anomaly | 11 | 0 | 0.0% | 0.00% |
| post-compaction | 2 | 124,834 | 1.2% | 0.04% |
| prefix-change | 16 | 2,935,113 | 29.3% | 0.86% |
| true-ttl | 12 | 2,012,073 | 20.1% | 0.59% |
| unknown | 34 | 3,622,975 | 36.1% | 1.06% |
| TOTAL | 143 | 10,031,740 | 100% | 2.93% |

### 6.3 回答 Q1/Q2：136 步里有几步是前缀改写

**口径对账。** 对方 136 = 218 − 68（首步）− 11（usage）− 2（compaction）− 1（真实回落）。
本节的 `other` 组 = 218 − 68 − 11 − 2 = **137**（只去掉了首步/usage/compaction，没有人为挑那 1 步）。
两个分母差 1 步，对结论无影响。若再要求「既没有 >10min 空闲」（对方的描述），是 **129 步**。

| 口径 | n | 前缀改写步数 | 占比 |
|---|---:|---:|---:|
| 137（只去首步/usage/compaction） | 137 | 16 | **11.7%** |
| 129（再要求 gap ≤ 10min） | 129 | 10 | **7.8%** |

信号明细（n=137）：`request/header` 变 **14**，`system/message` 变 **10**，
`tool-addition/removal` **9**，`team/mode` **0**，`model/selection` **4**；四信号并集 = **16**。
（`agent/inbox/spliced` 的 removedCount 不算前缀改写，理由见 §1.3。）

**按模型拆（n=137）——这是「不是同一机制」的直接证据：**

| model | 步数 | 未缓存 token | 前缀改写 | 上一步也冷 | 0.9× 占账单 |
|---|---:|---:|---:|---:|---:|
| `hy4free` | 75 | 10,425,604 | **0/75** | 28 | 3.04% |
| `deepseek-v4.1-flash` | 35 | 7,125,453 | 11/35 | 2 | 2.08% |
| `gpt-6-astra` | 22 | 432,282 | 2/22 | **13** | 0.13% |
| `gpt-6.2-astra` | 3 | 921,478 | 2/3 | 0 | 0.27% |
| `claude-sonnet-5-5` / `claude-opus-5-5` | 2 | 90,948 | 1/2 | 0 | 0.03% |
| 合计 | 137 | 18,995,765 | 16 | 43 | 5.54% |

**Q2 的金额：**

| 口径 | 未缓存 token | 0.9× 折损 | 占输入侧账单 | ¥2/M（多付） | ¥4/M（多付） |
|---|---:|---:|---:|---:|---:|
| 137 步 | 18,995,765 | 17,096,189 | **5.54%** | ¥34.2 | ¥68.4 |
| 129 步（gap≤10min） | 17,273,125 | 15,545,813 | 5.04% | ¥31.1 | ¥62.2 |

（若按「未缓存 token × 全价」而不是「相对命中的多付」，把上表金额除以 0.9：
137 步为 ¥38.0 / ¥76.0，129 步为 ¥34.5 / ¥69.1。与 §2 同口径的是「多付」列。）

**三种形态，三种机制：**

1. **`hy4free` 75 步（54.7%，3.04%）——通道基本不缓存。**
   它全部 190 步里 75 步 `cacheRead==0`；另外 115 步虽然有 `cacheRead`，
   **命中率中位数只有 0.4%**，只有 22/115 超过 90%（聚合 29.96%）。
   这不是「过期」，是「这个免费通道的缓存极不稳定/基本不生效」。
   5 个会话里 4 个带 `parentSession`（subagent），与对方「集中在 hy4free 等子代理会话」一致。
2. **`gpt-6-astra` 22 步——连续冷步。** 13/22 的上一步也是 `cacheRead==0`，
   即「一冷一串」；而它有缓存的步命中率中位数 90.0%（聚合 87.61%）。
   这是中转路由型的间歇失效，**测不出来**具体原因。
3. **`deepseek-v4.1-flash` 35 步——11 步前缀改写 + 24 步短间隔全灭。**
   24 步 / 4,903,215 token / 1.43% 账单，prompt 4.3 万–43.9 万，只有 2 步的上一步也是冷。
   集中在 8 个会话：`session-1edae2e8` 10 步、`session-a1405b24` 5 步、`session-10537f78` 4 步、
   `session-01219537` / `05203545` / `cfb04eaa` / `8b3d8aa4` / `7e0619cd` 各 1 步。
   这 24 步里 **23 步 gap 0.05–3.14min**，另有 **1 步 gap=225.72min**（正是对方挑出的那个「无 compaction 的真实回落」）。
   **既没有空闲、也没有 compaction、前缀也没变** —— 这是「测不出来」的典型：
   可能是上游路由到了没有 KV 的实例，也可能是 40 万 token 的 cache 写入还没完成就来了下一跳
   （DeepSeek 官方说 cache 创建「takes seconds」，而这里 gap 最小 3 秒）。两种都无法用客户端日志区分。

**结论：136 不是 §1.3 的同一机制。** 它与 §1.3 唯一的重叠是 `deepseek` 那 11 步（前缀改写），
以及 7 个同时属于 §1「47 个 gap>10min」的步（见 §6.6）。

### 6.4 回答 Q3：冷启动的主体到底是 TTL、compaction，还是前缀改写

**先按「冷 token 份额」看（218 步，20,457,344 token）：**

```
unknown（通道不缓存 / 测不出来）  67.2%   ← 其中 hy4free 占 unknown 的 75.8%（10.43M / 13.75M）
prefix-change                     14.3%
true-ttl                          11.3%
session-first                      6.5%
compaction                         0.6%
usage-anomaly                      0.0%（11 步，input=0）
```

**答案分三层：**

1. **若只在三个候选里选：prefix 改写（14.3%）> TTL（11.3%）>> compaction（0.6%）。**
   所以「冷启动主要是 TTL 过期」是错的；「主要是 compaction」更是错的（只有 2 步 / 0.04%）。
2. **但真正的最大块是「测不出来」（67.2%），其中一半以上是 `hy4free` 这个基本不缓存的通道。**
   把它算成「TTL」或「前缀改写」都会歪掉归因。
3. **只看 deepseek：三块几乎三分天下**——unknown 39.7% / prefix 29.7% / TTL 25.7%。
   所以对主用模型而言，「前缀改写」和「TTL」都不小，且**前缀改写略大**。

**再按「所有未命中步」看（把口径从 cr==0 放宽到 hit<50%，13,298 步全量）：**

| 分解 | 步数 | 未缓存 input | 0.9× 占账单 |
|---|---:|---:|---:|
| prefix-changed & dead | 183 | 30,724,474 | **8.97%** |
| prefix-stable & dead | 512 | 57,291,944 | 16.72% |
| ├ 其中 `hy4free` | 156 | 20,779,964 | 6.06% |
| ├ 其中 `deepseek` | 245 | 33,755,234 | 9.85% |
| └ 其中 `deepseek` 且 gap≥1min | 64 | 10,133,611 | 2.96% |

**这张表才是全局：**

- **prompt 前缀抖动 = 8.97%**（只算真全灭的 183 步）或 **10.03%**（396 个 prefix-changed 步的 0.9×input）。
- **TTL 真损失 = 2.96%**（deepseek 稳定且 gap≥1min 的 64 个死步）或 **0.68%**（严格只算 218 冷步里的 true-ttl 14 步）。
- 抖动是 TTL 的 **3–13 倍**。§1.3 的结论方向完全正确，但当时只统计了 >10min 的 47 步；
  短间隔下的前缀抖动（7.67pp）完全没有被计入。

**三个容易混的口径，一次说清：**

1. **183 步 / 8.97%** 是「全量 dead（hit<50%）且前缀改写」，**不是 cr==0**；其中只有 16 步是 cr==0。
   不要把 8.97% 和 §6.2 表里的 0.86% 比——后者只统计完全没缓存的 16 步，前者还包括「部分命中但 <50%」的大步。
2. **§2 的「旧口径 2.33%」（44 个 >10min 事件）与本节「churn>10min 2.36%」几乎相等，不是巧合**：
   那 44 步里绝大部分同时是前缀改写步（§1.3：26/33 的 dead 是前缀改写）。§2 里真正对应 TTL 的是
   「ds 前缀稳定 0.48%」那行，不是 2.33%。
3. **0.68% 与 2.96% 不矛盾**：0.68% 只算 218 冷步里的 14 个 true-ttl（其中 ds 9 个）；2.96% 还包含 55 个
   「hit 在 0–50% 之间、gap≥1min、cr>0」的 deepseek 步。前者是下限，后者是含部分命中的上界。

### 6.5 回答 Q4：触发源、能否在会话内避免、代价多少

**触发源（全量 396 个 prefix-changed 步，按信号，允许重叠）：**

| 触发源 | 步数 | 未缓存 input | 0.9× 占账单 | 说明 |
|---|---:|---:|---:|---|
| `request/header` 变（含 tools 数组） | 163 | 22,273,462 | 6.50% | 工具集/配置变化 |
| `system/message` 变 | 162 | 20,556,605 | 6.00% | 模型名那一行、MCP resource 段、workflow 文档等 |
| `tool-addition/removal` | 152 | 20,357,038 | 5.94% | 见下表工具名 |
| `model/selection`（中途换模型） | 14 | 2,122,869 | 0.62% | 每次必全灭 |
| `team/mode` | 8 | 1,291,296 | 0.38% | 7/8 死 |
| `compaction/*` | 53 | 368,373 | 0.11% | 影响远小于预期 |
| `image/offload` | 106 | 5,654,840 | 1.65% | 图片被卸载成文本占位 |
| 并集 | **396** | **34,363,329** | **10.03%** | |

**具体在增删哪些工具（tool churn top，全量）：**

```
+ask_advisor ×18     -ask_advisor ×14      +net_guard_status ×17   -net_guard_status ×9
+bsk_assist/inspect/interact/page/session/tabs 各 ×12（-各 ×8）      ← bsk 浏览器 MCP
+team_task_create/get/list/update 各 ×8                              ← team 模式工具集
mcp__chrome__*（32 个工具）一次挂载                                  ← Chrome DevTools MCP
+context_compression_discard/probe/retrieve/shallow ×1（4 个）       ← 宿主上下文压缩工具束
+wait_agent/list_subagent_models/subagent/subagent_claude_code/subagent_codex/subagent_fork ×1（6 个） ← 子代理工具束
+asar_grep/asar_list ×1；-kimi_browser_*（11 个工具 / 8 次事件）；+toolset / -canvas_state/-chrome_bridge/... ×1
```

**谁在切 team / advisor：**

- `team/mode` 事件全量只有 **8 次**（7 次 dead，0.38% 账单），**在 218 个冷步里是 0 次**。
  所以 §1.3 里「Agent Teams/advisor 切换」这句要收窄：Agent Teams 的文本**确实**会出现在
  `system/message`（§3 的 diff 抓到过 “Agent Teams is available in this session”），
  但本次 16 个冷前缀改写步里没有 `team/mode` 事件；真正在动的是
  **`ask_advisor` 工具的注册/注销（+18/−14）** 和 **`team_task_*` 工具集（+8）**。
- 另一大来源是**中途换模型**（14 次）：`system/message` 里 “You are a coding agent powered by the
  **hy4free/dfmodel/gpt-6.2-astra** model” 这一行跟着变，前缀必全灭。

**能否在会话内避免：**

| 触发源 | 能否避免 | 怎么避免 | 代价 |
|---|---|---|---|
| 中途换模型 | **能** | 一个会话只用一个模型；要换就新开 | 放弃「先用便宜模型探路再换强模型」的玩法 |
| `ask_advisor` / `net_guard_status` / team 预设开关 | **能** | 会话开头定好，中途不切 | 中途想加顾问/开 team 就得付一次全价重读 |
| MCP 服务器（bsk / chrome / asar / kimi_browser） | **部分能** | 要么会话开头就连上，要么整场不用 | 懒加载型 MCP 在「第一次用」时必然挂载 → 必然一次全灭 |
| `context_compression_*` / `subagent_*` 工具束 | **不能**（宿主行为） | 需要改宿主 | — |
| `image/offload` | **不能**（宿主行为） | 需要改宿主 | — |
| `compaction/prune` | **能，但不建议** | 关掉压缩 | 丢历史；且它只占 0.11% |

**代价的定量：**

- 183 个「前缀改写且真全灭」的步，平均每次 **167,893 token** 的全价重读。
- 如果这些改动发生在**会话首请求**：首请求本来就要全价读一遍（§2 的 session-first 68 步只占 0.39%，
  且那是无法避免的），**边际成本 = 0**。
- 如果发生在会话中途：一次 16.8 万 token 的全价重读，按 ¥2/M ≈ **¥0.34/次**、¥4/M ≈ ¥0.67/次。
  金额不大，但**首字延迟**是实打实的一次 16.8 万 token 预填充。

**行动建议（只写方案）：**

1. **会话开头把模型 / MCP / 预设一次定好，中途不改。** 这是唯一「零边际成本」的杠杆，
   覆盖 8.97% 的 churn 损失，以及 78.8% 的 >10min 掉缓存步（26/33）。
2. **必须中途加工具时，一次加完**，别一个一个加——每次 add 都是一次全价重读。
3. **模型切换最不该在中途做**：14 次 = 0.62% 账单，而且它同时改 system 文本和 tools，双重触发。
4. **别为这个改宿主**：`context_compression_*`、`subagent_*`、`image/offload` 是宿主按需注入的，
   改了收益 1.65% + 少量，风险远大于收益。

### 6.6 重叠、告诫、以及「测不出来」

**重叠（Q5）：两把不同的刀，不是互斥分组。**

| 集合 | 定义 | 交集 |
|---|---|---|
| 218 | 所有 `cacheRead==0` 步 | — |
| 136/137 | 218 去掉首步/usage/compaction | 与 218 是子集关系 |
| §1 的 47 | `deepseek` 且 gap>10min（不看 cacheRead） | **与 218 交集 7**（7 个同时 cr==0 且 gap>10min） |
| 137 ∩ gap>10min | — | 8（7 个 ds + 1 个非 ds） |
| 137 ∩ §1 的 47 | — | **7** |

也就是说：**136 与 47 只在「ds + cr==0 + gap>10min」这 7 步上重叠**。
136 里其余 129 步没有 >10min 空闲：其中 107 步（unknown）的 gap **全部 <1min**
（48 步 <15s、59 步 15–60s），另外 22 步是 prefix-change / true-ttl，gap 可到 10min。
所以它们**不可能是 §1.3 那 47 步的一部分**，也不可能是「空闲过期」。

**两条必须保留的告诫（与 §0 相同）：**

- **210 个会话里 155 个带 `parentSession`**（fork/续会话/subagent）。同一组 `(gap, input, cacheRead)`
  会跨会话重复出现；本节所有 n 都是**步数**，不是独立实验次数。
  218 冷步里也有大量来自同一个 hy4free 会话的连续步（连续冷段 30 个，覆盖 74 步 / 7,322,690 token），
  因此「hy4free 75 步」等效独立样本远小于 75。
- **11 个 usage-anomaly 步没有 usage**（`input=0`），不应算进「未命中」，本节在百分比里给它们 0 贡献，
  但步数分母保留，以便与对方的 218 对齐。

**测不出来的（不要编）：**

| 问题 | 状态 |
|---|---|
| `hy4free` 到底是「不支持缓存」还是「缓存极不稳定」 | **测不出来**。有 22/115 步命中 >90%，说明不是完全没缓存；但中位数 0.4%，说明基本不生效。客户端日志无法区分「免费通道限流」与「随机路由」 |
| deepseek 的 23 步短间隔全灭（4.9M token，另 1 步是 225min）的成因 | **测不出来**。候选：上游实例无 KV / 40 万 token 的 cache 写入未完成 / 网关按请求换节点。需要网关或上游日志 |
| 几个「header 变了但 tools 没变」的冷步到底改了什么 | **测不出来**。header 的哈希变了但 `tools=[]`，可能是工具描述文本、顺序、或 `config` 里的别的字段；需要 DSH 的 header 组装日志 |
| `image/offload` 为什么会让 40% 的步全灭 | **推断**：图片被替换为文本占位，前缀字节变了；但 106 步里只有 43 步 dead，其余为何还能命中，未解释 |

### 6.7 复现

```powershell
node C:\Users\Lenovo\AppData\Local\Temp\zcm-research-ttl\sec6.mjs `
     "D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--"
```

输出即 §6.2–§6.6 的全部数字（三张归类表、137/129、按 model、churn 加性分解、工具 churn、重叠）。
脚本与附录 A 共用同一套多帧 zstd 解析；差异只在归类函数和第 3 张表。

```js
#!/usr/bin/env node
// sec6.mjs — 复现 §6 的全部数字
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const h = (x) => createHash('sha1').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex').slice(0, 12)
const readEvents = (file) => {
  const buf = readFileSync(file), st = []; let at = 0
  while ((at = buf.indexOf(MAGIC, at)) !== -1) { st.push(at); at += 4 }
  let t = ''
  for (let i = 0; i < st.length; i++) { const s = st[i], e = i + 1 < st.length ? st[i + 1] : buf.length
    try { t += zstdDecompressSync(buf.subarray(s, e)).toString('utf8') } catch {} }
  return t.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
}
const DIR = process.argv[2], rows = []
for (const entry of readdirSync(DIR)) {
  const f = join(DIR, entry, 'session.v4.jsonl.zstd'); if (!existsSync(f)) continue
  const evs = readEvents(f), meta = evs.find((e) => e.type === 'session')
  let ss = null, prev = null, hdr = null, sys = null
  let tr = 0, cp = 0, tm = 0, ms = 0, cwd = 0, img = 0, tl = []
  for (const e of evs) {
    if (e.type === 'step/start') ss = e.time
    if (e.type === 'request/header') hdr = h(e.data?.header)
    if (e.type === 'system/message') sys = h(e.data?.message)
    if (e.type === 'developer/message') {
      const c = e.data?.message?.content ?? []
      const a = c.filter((x) => x.type === 'tool-addition').map((x) => x.toolName)
      const r = c.filter((x) => x.type === 'tool-removal').map((x) => x.toolName)
      if (a.length || r.length) { tr++; tl.push({ a, r }) }
    }
    if (['compaction/prune', 'compaction/start', 'compaction/end'].includes(e.type)) cp++
    if (e.type === 'team/mode') tm++
    if (e.type === 'model/selection') ms++
    if (e.type === 'working-directory/change') cwd++
    if (e.type === 'image/offload') img++
    if (e.type === 'assistant/message') {
      const d = e.data ?? {}, u = d.usage
      const IN = u?.inputTokens ?? 0, CR = u?.cacheReadTokens ?? 0
      const t = ss ?? e.time, gap = prev ? (t - prev.t) / 60000 : null
      const r = { gap, in: IN, cr: CR, model: d.message?.source?.model ?? '',
        noUsage: u === undefined, first: prev === null,
        comp: prev ? cp - prev.cp > 0 : false, hdr: prev ? prev.hdr !== hdr : false,
        sys: prev ? prev.sys !== sys : false, tool: prev ? tr - prev.tr > 0 : false,
        team: prev ? tm - prev.tm > 0 : false, ms: prev ? ms - prev.ms > 0 : false,
        cwd: prev ? cwd - prev.cwd > 0 : false, img: prev ? img - prev.img > 0 : false,
        tools: prev && tr - prev.tr > 0 ? tl.slice(prev.tl) : [],
        prevCold: prev ? prev.cr === 0 : null, parent: !!meta?.parentSession }
      r.any = r.hdr || r.sys || r.tool || r.comp || r.team || r.ms || r.cwd || r.img
      rows.push(r); prev = { t, hdr, sys, tr, cp, tm, ms, cwd, img, tl: tl.length, cr: CR }
    }
  }
}
const S = (a, k) => a.reduce((s, x) => s + x[k], 0)
const BILL = S(rows, 'in') + 0.1 * S(rows, 'cr')
const cold = rows.filter((r) => r.cr === 0)
const cls = (r) => r.noUsage ? 'usage-anomaly' : r.first ? 'session-first' : r.comp ? 'post-compaction'
  : r.any ? 'prefix-change' : (r.gap !== null && r.gap >= 1) ? 'true-ttl' : 'unknown'
for (const r of cold) r.cls = cls(r)
const KS = ['session-first', 'usage-anomaly', 'post-compaction', 'prefix-change', 'true-ttl', 'unknown']
const y = (t) => `${(t * 0.9 / 1e6 * 2).toFixed(1)}/${(t * 0.9 / 1e6 * 4).toFixed(1)}`
console.log(`step=${rows.length} cacheRead==0=${cold.length} 账单=${Math.round(BILL)}`)
for (const [label, arr] of [['TOTAL-218', cold],
  ['DS-ONLY', cold.filter((r) => r.model === 'deepseek-v4.1-flash')],
  ['NO-HY4FREE', cold.filter((r) => r.model !== 'hy4free')]]) {
  const base = S(arr, 'in'); console.log(`\n[${label}] n=${arr.length} 未缓存=${base}`)
  for (const k of KS) { const rs = arr.filter((r) => r.cls === k), i = S(rs, 'in')
    console.log(`  ${k.padEnd(16)} ${String(rs.length).padStart(4)} ${String(i).padStart(12)} ${(i / base * 100).toFixed(1).padStart(6)}% bill=${(i * 0.9 / BILL * 100).toFixed(2)}% Y2/Y4=${y(i)}`) }
}
const other = cold.filter((r) => !r.noUsage && !r.first && !r.comp)
const o10 = other.filter((r) => !(r.gap !== null && r.gap > 10))
console.log(`\n[OTHER] 137: pc=${other.filter((r) => r.any).length}/137 (${(other.filter((r) => r.any).length / 137 * 100).toFixed(1)}%) 未缓存=${S(other, 'in')} 0.9x=${Math.round(S(other, 'in') * 0.9)} bill=${(S(other, 'in') * 0.9 / BILL * 100).toFixed(2)}% Y2/Y4=${y(S(other, 'in'))}`)
console.log(`[OTHER] 129(gap<=10): pc=${o10.filter((r) => r.any).length}/129 (${(o10.filter((r) => r.any).length / 129 * 100).toFixed(1)}%) 未缓存=${S(o10, 'in')} 0.9x=${Math.round(S(o10, 'in') * 0.9)} bill=${(S(o10, 'in') * 0.9 / BILL * 100).toFixed(2)}% Y2/Y4=${y(S(o10, 'in'))}`)
console.log(`信号: hdr=${other.filter((r) => r.hdr).length} sys=${other.filter((r) => r.sys).length} tool=${other.filter((r) => r.tool).length} team=${other.filter((r) => r.team).length} modelSel=${other.filter((r) => r.ms).length} 四信号union=${other.filter((r) => r.hdr || r.sys || r.tool || r.team).length}`)
console.log('\n按 model(n=137):')
for (const m of [...new Set(other.map((r) => r.model))]) {
  const rs = other.filter((r) => r.model === m)
  console.log(`  ${(m || '-').padEnd(22)} ${String(rs.length).padStart(3)} 未缓存=${String(S(rs, 'in')).padStart(9)} pc=${rs.filter((r) => r.any).length}/${rs.length} 上一步冷=${rs.filter((r) => r.prevCold).length} bill=${(S(rs, 'in') * 0.9 / BILL * 100).toFixed(2)}%`) }
const dead = rows.filter((r) => (r.in + r.cr ? r.cr / (r.in + r.cr) < 0.5 : true))
const dc = dead.filter((r) => r.any), dst = dead.filter((r) => !r.any), churn = rows.filter((r) => r.any)
console.log(`\n[CHURN] all=${churn.length}步 in=${S(churn, 'in')} 0.9x=${Math.round(S(churn, 'in') * 0.9)} bill=${(S(churn, 'in') * 0.9 / BILL * 100).toFixed(2)}% Y2/Y4=${y(S(churn, 'in'))}`)
console.log(`[CHURN] dead=${dc.length}步 in=${S(dc, 'in')} 0.9x=${Math.round(S(dc, 'in') * 0.9)} bill=${(S(dc, 'in') * 0.9 / BILL * 100).toFixed(2)}% Y2/Y4=${y(S(dc, 'in'))} 均值=${Math.round(S(dc, 'in') / dc.length)}token/步`)
console.log(`[STABLE-DEAD] ${dst.length}步 in=${S(dst, 'in')} 0.9x=${Math.round(S(dst, 'in') * 0.9)} bill=${(S(dst, 'in') * 0.9 / BILL * 100).toFixed(2)}%`)
console.log(`[STABLE-DEAD] hy4free ${dst.filter((r) => r.model === 'hy4free').length}步 in=${S(dst.filter((r) => r.model === 'hy4free'), 'in')} | ds ${dst.filter((r) => r.model === 'deepseek-v4.1-flash').length}步 in=${S(dst.filter((r) => r.model === 'deepseek-v4.1-flash'), 'in')} | ds&gap>=1 ${dst.filter((r) => r.model === 'deepseek-v4.1-flash' && r.gap >= 1).length}步 in=${S(dst.filter((r) => r.model === 'deepseek-v4.1-flash' && r.gap >= 1), 'in')}`)
const nm = {}
for (const r of churn) if (r.tool) for (const t of r.tools) {
  for (const n of t.a) nm['+' + n] = (nm['+' + n] || 0) + 1
  for (const n of t.r) nm['-' + n] = (nm['-' + n] || 0) + 1
}
console.log('[TOOLS]', Object.entries(nm).sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${k}x${v}`).join(' '))
const dsG10 = rows.filter((r) => r.model === 'deepseek-v4.1-flash' && r.gap !== null && r.gap > 10)
console.log(`\n[OVERLAP] ds gap>10=${dsG10.length} 其中 cr==0=${dsG10.filter((r) => r.cr === 0).length} | 218∩gap>10=${cold.filter((r) => r.gap !== null && r.gap > 10).length} | 137∩gap>10=${other.filter((r) => r.gap !== null && r.gap > 10).length}`)
```

---

## 附录 A：复现脚本

保存为任意文件名（本文用 `ttl-stats.mjs`，放在 `C:\Users\Lenovo\AppData\Local\Temp\zcm-research-ttl\`），零依赖、只读。

```powershell
node ttl-stats.mjs "D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--"
```

输出即本文 §1–§2、§5.2 的全部数字（基线、朴素分桶、前缀稳定分桶、>10min 归因、五组成本、反事实、分布、保活收益比）。

```js
#!/usr/bin/env node
// ttl-stats.mjs — 复现 ANALYSIS-cache-ttl-2026-12-06.md 的全部数字
// 关键口径：
//  1) 会话文件是多帧 zstd 拼接，必须按 magic 28 b5 2f fd 切帧逐帧解。
//  2) "前缀是否被改写" 用五个硬信号判：request/header 变、system/message 变、
//     developer/message 的 tool-addition/tool-removal、compaction、image/offload。
//     不把 agent/inbox/spliced(removedCount) 计入——那是 inbox 消费，不是 prompt 改写。
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const h = (x) => createHash('sha1').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex').slice(0, 12)

function readEvents(file) {
  const buf = readFileSync(file)
  const starts = []
  let at = 0
  while ((at = buf.indexOf(MAGIC, at)) !== -1) { starts.push(at); at += 4 }
  let text = ''
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i]
    const e = i + 1 < starts.length ? starts[i + 1] : buf.length
    try { text += zstdDecompressSync(buf.subarray(s, e)).toString('utf8') } catch {}
  }
  return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
}

const DIR = process.argv[2]
const steps = [], firsts = []
let nSess = 0, nFork = 0
for (const entry of readdirSync(DIR)) {
  const f = join(DIR, entry, 'session.v4.jsonl.zstd')
  if (!existsSync(f)) continue
  nSess++
  const evs = readEvents(f)
  const meta = evs.find((e) => e.type === 'session')
  if (meta?.parentSession) nFork++
  let ss = null, turn = 0, prev = null
  let hdr = null, sys = null, toolReg = 0, comp = 0, img = 0
  for (const e of evs) {
    if (e.type === 'step/start') { ss = e.time; turn = e.data?.turn ?? turn }
    if (e.type === 'request/header') hdr = h(e.data?.header)
    if (e.type === 'system/message') sys = h(e.data?.message)
    if (e.type === 'developer/message') {
      const c = e.data?.message?.content ?? []
      if (c.some((x) => x.type === 'tool-addition' || x.type === 'tool-removal')) toolReg++
    }
    if (['compaction/prune', 'compaction/start', 'compaction/end'].includes(e.type)) comp++
    if (e.type === 'image/offload') img++
    if (e.type === 'assistant/message') {
      const d = e.data ?? {}, u = d.usage ?? {}, model = d.message?.source?.model ?? ''
      const t = ss ?? e.time
      const IN = u.inputTokens ?? 0, CR = u.cacheReadTokens ?? 0, OUT = u.outputTokens ?? 0
      if (prev === null) firsts.push({ in: IN, cr: CR, total: IN + CR })
      steps.push({
        gap: prev ? (t - prev.t) / 60000 : null,
        in: IN, cr: CR, out: OUT, model,
        hard: prev ? (prev.hdr !== hdr || prev.sys !== sys || toolReg - prev.toolReg > 0
          || comp - prev.comp > 0 || img - prev.img > 0) : false,
        turnStart: prev ? turn !== prev.turn : true,
      })
      prev = { t, hdr, sys, toolReg, comp, img, turn }
    }
  }
}

const sum = (a, k) => a.reduce((s, x) => s + x[k], 0)
const pct = (k, n) => (n ? (k / n * 100).toFixed(1) : 'n/a')
const dead = (r) => (r.in + r.cr ? r.cr / (r.in + r.cr) < 0.5 : true)
const wilson = (k, n) => {
  if (!n) return [0, 0]
  const z = 1.96, p = k / n, d = 1 + z * z / n
  const c = (p + z * z / (2 * n)) / d
  const m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
  return [Math.max(0, (c - m) * 100), Math.min(100, (c + m) * 100)]
}
const bins = [
  ['0-15s', 0, 0.25], ['15-30s', 0.25, 0.5], ['30-45s', 0.5, 0.75], ['45-60s', 0.75, 1],
  ['1-1.5m', 1, 1.5], ['1.5-2m', 1.5, 2], ['2-3m', 2, 3], ['3-5m', 3, 5],
  ['5-10m', 5, 10], ['10-20m', 10, 20], ['20m+', 20, Infinity],
]

const ALL = { in: sum(steps, 'in'), cr: sum(steps, 'cr'), out: sum(steps, 'out') }
const inputBill = ALL.in + 0.1 * ALL.cr
console.log(`[0] 会话 ${nSess}（fork ${nFork}） step ${steps.length}`)
console.log(`    input=${ALL.in} cacheRead=${ALL.cr} out=${ALL.out} hit=${pct(ALL.cr, ALL.in + ALL.cr)}% bill=${Math.round(inputBill)}`)

const ds = steps.filter((s) => s.model === 'deepseek-v4.1-flash' && s.gap !== null)
const st = ds.filter((s) => !s.hard)

console.log('\n[1] 朴素分桶（ds, n=' + ds.length + '）')
console.log('bucket      n     aggHit%  medHit%  dead%')
for (const [name, lo, hi] of bins) {
  const rs = ds.filter((r) => r.gap >= lo && r.gap < hi)
  if (!rs.length) continue
  const hs = rs.map((r) => (r.in + r.cr ? r.cr / (r.in + r.cr) * 100 : 0)).sort((a, b) => a - b)
  console.log(`${name.padEnd(10)} ${String(rs.length).padStart(5)} ${pct(sum(rs,'cr'),sum(rs,'in')+sum(rs,'cr')).padStart(8)} ${hs[Math.floor(hs.length/2)].toFixed(1).padStart(8)} ${pct(rs.filter(dead).length,rs.length).padStart(6)}`)
}

console.log('\n[2] 前缀稳定子集（n=' + st.length + '）')
console.log('bucket      n     dead%   CI           turnStart%')
for (const [name, lo, hi] of bins) {
  const rs = st.filter((r) => r.gap >= lo && r.gap < hi)
  if (!rs.length) continue
  const k = rs.filter(dead).length, [a, b] = wilson(k, rs.length)
  console.log(`${name.padEnd(10)} ${String(rs.length).padStart(5)} ${pct(k,rs.length).padStart(6)} [${a.toFixed(1)},${b.toFixed(1)}] ${pct(rs.filter(r=>r.turnStart).length,rs.length).padStart(10)}`)
}
console.log('\n[2b] 前缀被改写占比')
for (const [name, lo, hi] of bins) {
  const rs = ds.filter((r) => r.gap >= lo && r.gap < hi)
  if (!rs.length) continue
  console.log(`  ${name.padEnd(10)} ${pct(rs.filter(r=>r.hard).length,rs.length)}  (${rs.filter(r=>r.hard).length}/${rs.length})`)
}

const g10 = ds.filter((r) => r.gap > 10), g10h = g10.filter((r) => r.hard)
console.log(`\n[3] >10min: n=${g10.length} 前缀改写=${g10h.length}(dead ${g10h.filter(dead).length}) 稳定=${g10.length-g10h.length}(dead ${g10.filter(r=>!r.hard).filter(dead).length})`)
console.log(`    dead 归因于前缀改写 = ${pct(g10h.filter(dead).length, g10.filter(dead).length)}%`)

function cost(label, arr, T) {
  const ev = T ? arr.filter((r) => r.gap >= T) : arr
  const i = sum(ev,'in'), c = sum(ev,'cr'), loss = 0.9*i
  const actual = i + 0.1*c, cf = (i+c)*(0.9623*0.1 + 0.0377)
  console.log(`\n[4] ${label} gap>=${T}min: 事件=${ev.length} in=${i} cacheRead=${c}`)
  console.log(`    loss=${Math.round(loss)} (${(loss/inputBill*100).toFixed(2)}%) Y2=${(loss/1e6*2).toFixed(1)} Y4=${(loss/1e6*4).toFixed(1)}`)
  console.log(`    counterfactual diff=${Math.round(actual-cf)} (${((actual-cf)/inputBill*100).toFixed(2)}%)`)
}
const allPrev = steps.filter((s) => s.gap !== null)
cost('旧口径(全模型,cr>0,gap>10)', allPrev.filter((s) => s.cr > 0 && s.gap > 10), 0)
cost('全模型 gap>10', allPrev, 10)
cost('全模型 gap>=5', allPrev, 5)
cost('全模型 gap>=1', allPrev, 1)
cost('ds gap>10', ds, 10)
cost('ds 前缀稳定 gap>10', st, 10)
cost('ds 前缀稳定 gap>=1', st, 1)

const evp = allPrev.filter((s) => s.gap > 10).map((s) => s.in + s.cr).sort((a, b) => a - b)
const evLoss = allPrev.filter((s) => s.gap > 10).map((s) => Math.round(0.9 * s.in)).sort((a, b) => a - b)
const cold = firsts.map((x) => x.total).sort((a, b) => a - b)
console.log(`\n[5] >10min prefix p10/p50/p90/max = ${evp[Math.floor(evp.length*.1)]}/${evp[Math.floor(evp.length*.5)]}/${evp[Math.floor(evp.length*.9)]}/${evp.at(-1)}`)
console.log(`    >10min 单事件损失 p50 = ${evLoss[Math.floor(evLoss.length*.5)]}`)
console.log(`    会话首请求 prompt p10/p50/p90 = ${cold[Math.floor(cold.length*.1)]}/${cold[Math.floor(cold.length*.5)]}/${cold[Math.floor(cold.length*.9)]}  cr>0: ${firsts.filter(x=>x.cr>0).length}/${firsts.length}`)

const P = 226685
console.log('\n[6] 保活经济性 (prefix=' + P + ')')
for (const T of [2, 5, 10, 30, 60]) {
  const seg = st.filter((r) => r.gap >= T)
  const q = seg.filter(dead).length / seg.length
  console.log(`    T=${T}min q=${(q*100).toFixed(1)}% 期望损失=${Math.round(0.9*P*q)} 成本=${Math.round(0.1*P*T)} 收益比=${(0.9*P*q/(0.1*P*T)).toFixed(2)}`)
}
```

脚本要点（改它之前务必读）：

- **多帧 zstd**：按 magic `28 b5 2f fd` 切帧。整体解 `zstdDecompressSync(整个文件)` 只出第一帧。
- **归因顺序**：先判「前缀是否被改写」，再判 gap。顺序反了，78.8% 的账会算到 TTL 头上。
- **分母**：报「命中率」时必须说清是「聚合」还是「单步中位数」还是「dead%」。三者能差 30 个百分点。

## 附录 B：相关文档与源码位置

- `ANALYSIS-runtime-context-2026-12-06.md` — 同仓库，注入开销分析；本文 §1.3 修正了它「空闲 >10min」的归因
- `tools/audit-runtime-context.mjs` — 旧审计脚本（只读，零依赖）；本文复用了它的 zstd 切帧与归因顺序
- `D:\DeepSeek-DSH\settings.yaml` — provider 配置（`llm-pi-ai.providers.magpie`，`api: openai-completions`）
- `D:\Programs\DeepSeek-Harness\resources\app.asar` → `dsh/node_modules/@earendil-works/pi-ai/dist/api/anthropic-messages.js`
  （搜 `function getCacheControl`、`resolveCacheRetention`）
- 同上 → `.../dist/api/openai-completions.js`
  （搜 `getCompatCacheControl`、`const cacheControlFormat =`、`parseChunkUsage`、`prompt_cache_key:`）
- 同上 → `.../dist/providers/compat-schema.js`（搜 `cacheControlFormat`、`supportsLongCacheRetention`）
- 同上 → `dsh/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js`（搜 `cache_read_input_tokens`）
- 官方文档：
  - DeepSeek Context Caching — https://api-docs.deepseek.com/guides/kv_cache
  - DeepSeek Models & Pricing — https://api-docs.deepseek.com/quick_start/pricing/
  - Anthropic Prompt Caching — https://platform.claude.com/docs/en/build-with-claude/prompt-caching （本机区域受限，未直接抓取）
  - OpenAI Prompt Caching — https://developers.openai.com/api/docs/guides/prompt-caching

## 附录 C：测不出来的东西（不要编）

| 问题 | 状态 | 缺什么 |
|---|---|---|
| 60 秒台阶到底是哪一跳造成的（网关连接池 / 中转粘性 / 上游实例回收） | **测不出来** | 网关侧日志、`127.0.0.1:3425` 的连接复用配置、中转的会话亲和策略 |
| 「TTL 是从最后一次使用算，还是从写入算」 | **本机数据无法区分** | 需要 provider 侧埋点。经验上 DeepSeek 是「使用后续期」，Anthropic 是「每次命中都续期」 |
| 不同中转 provider 的命中率差异是否由 TTL 造成 | **只能算聚合，不能归因** | 各 provider 的会话/任务分布不同（`hy4free` 21.75M input 仅 18.22% 命中，更像模型/代理不缓存，**推断**，不是 TTL） |
| 前缀改写里有多少是「DSH 主动改」vs「MCP 自己上下线」 | **部分可测**：`developer/message` 的 `tool-addition/removal` 是 MCP 侧；`system/message` 里的 Agent Teams/advisor 段是 DSH 侧 | 需要 DSH 的 system prompt 组装日志 |
| 保活 ping 的「输出成本」 | **按 0 算的**（对保活最有利），真实会更高 | 最小输出也是几十 token |
