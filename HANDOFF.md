# HANDOFF — dsh-zcode-memory

> 交接文档。最后更新：2026-12-05（第四轮：主动记忆 autoRemember + 查看器/工作区补齐）。状态：读取/写入主通路达到 ZCode 水平；v0.4.1 已装 headless / dsh-tui，desktop 手动接入待重启。

## 1. 项目是什么

一个 **DeepSeek Harness（DSH）插件**，让 DSH 直接读写 **ZCode / WorkBuddy 的文件式长期记忆**。

- 插件目录：`D:\DeepSeek-Workspace\dsh-zcode-memory`
- 记忆真源：`~/.zcode/cli/memories/`（ZCode 自己的目录，不复制、不迁移）
- 零依赖、纯 ESM、无构建步骤
- 已装进 DSH 的 `headless` profile（symlink，改代码即生效）

目标不是"再造一套记忆"，而是**复用 ZCode 的 Markdown 文件协议**，让两个 harness 共享同一份记忆。

## 2. 当前状态

| 能力 | 状态 | 说明 |
|---|---|---|
| 索引注入 | ✅ | `MEMORY.md` 注入 `systemPrompt.section`（order 8900、`interpolate:false`） |
| 按名打开 | ✅ | `memory_read`：索引里点名的条目直接读（精确/部分/近似建议），对齐 ZCode 主通路 |
| 按需召回 | ✅ | `memory_recall`：分词 + 同义词 + 标题加权 + 命中位置取窗口 |
| 项目定位 | ✅ | `projects/*-<hash16>` 后缀匹配，子目录向上回溯，`fallbackCwd` 兜底 |
| 写入 | ✅ | `memory_save / update / delete`：原子写 + 目录锁 + 索引同步；经三轮审查 + 终验，可日常使用 |
| 生命周期 | ✅ 基础 | 删除只归档 `_archive/`；索引自愈 + 近重复报告（`memory_reindex`，dry-run 默认） |
| 查询/诊断 | ✅ | `memory_list` / `memory_status`（文件数、索引行、断链） |
| 交互命令 | ✅ | `/memory list / search / read / status`：不经过模型、不花 token；TUI/桌面可用 |
| 陈旧提醒 | ✅ | 召回/打开时 `ageDays`/`stale`：>30 天提示"当时的事实，引用前验证" |
| 当前日期 | ✅ | 注入段带本地日期（`今天是 YYYY-MM-DD`），保存记忆时相对时间可正确换算；2026-12-05 实跑发现并修复 |
| 自动抽取 | ✅ 指令级 | 与 ZCode 相同：注入段写清保存时机（可复用/durable、先查重、绝对日期、[[link]]），模型主动 `memory_save`；无后台抽取器（ZCode 也没有） |
| 主动记忆 | ✅ 工具后提示 | `tools/post-execute` 追加一次模型可见的“检查是否值得记忆”（`autoRemember`，每会话 60s 一次）；不需要用户说“记住”；实测环境事实主动保存，一次性任务不误存 |
| 设置 UI | ❌ | DSH 只从原生 Schemastery `Config` 自动生成表单，零依赖插件无法导出；只能改 profile config |
| 语义检索 | ❌ | 关键词 + 同义词，不是向量；主通路是"索引标题 → memory_read"，口语直查靠模型改写查询兜底 |
| 会话去重 | ❌ | 同一 query 可重复召回（结果确定但费 token） |

**判定（第二轮）**：ZCode 记忆的主通路是「索引常驻 → 模型点名读文件 → 需要时保存」，本插件已逐项对齐，且 headless 实测模型确实走 `memory_read("索引标题")`。剩余 ❌ 中，设置页与向量检索都不是 ZCode 记忆具备的能力，不构成"达到 ZCode 水平"的缺口；会话去重是可选优化。

## 3. 架构与文件

```
dsh-zcode-memory/
├── index.js          # 全部逻辑（读 + 写 + 自愈），约 1450 行，零依赖
├── cordis.patch.yml  # 插件注册：id=zcode-memory, name=dsh-zcode-memory
├── package.json      # dsh.bundle.patch 指向 cordis.patch.yml
├── README.md         # 用户向文档
└── LICENSE           # MIT
```

`index.js` 内部分区：

| 区块 | 关键函数 |
|---|---|
| 路径/哈希 | `normalizeCwd` `projectHash` `fpcName` `findDirByHash` `findProjectDir` |
| 读取 | `readText`（UTF-8/GBK/BOM）`parseMemory` `indexTitles` `walkMd` `collect` |
| 召回 | `tokenize`（Intl.Segmenter + 2-gram + 同义词）`scoreOf` `pick` `clipBody` |
| 按名打开 | `resolveByName`（精确 > 名字包含 > 标题包含 > 描述包含） |
| 注入 | `apply` 内 `ctx.systemPrompt.section` |
| 写入 | `slugify` `renderMemory` `upsertIndexLine` `atomicWrite` `withLock` `resolveWriteDir` |
| 自愈 | `memory_reindex` + `displayTitle` `dice` `renderReindex` |
| 工具 | `memory_read` `memory_recall` + `registerWriteTools`（save/update/delete/list/status/reindex） |
| 交互命令 | `registerMemoryCommand`：`/memory list/search/read/status`（`ctx.commands`，不经过模型） |
| 主动记忆 | `registerAutoRemember`：`tools/post-execute` 追加模型可见检查上下文（60s 节流） |
| 工作区树 | `listWorkspaces`：`/memory projects [工作区]` + 跨工作区 `read <工作区>/<标题>` |

## 4. 关键设计决策（都踩过坑）

1. **ZCode 项目目录不是固定 `zcode-` 前缀**
   `projects/<basename 经 fpc 处理>-<sha256(cwd)[:16]>`。`D:\zcode文件` 恰好 slug 成 `zcode`，所以看起来像固定前缀。定位必须按 `*-<hash>` 后缀扫描。

2. **哈希规则**
   Windows：路径小写 + 反斜杠 + 保留根分隔符（`C:\` 不是 `c:`）。
   POSIX：**保留原大小写**（`zcode.cjs` 只在 win32 小写）。根 `/` 保留。

3. **cordis 必须声明注入**
   `export const inject = ["systemPrompt", "tools"]`，否则访问 `ctx.systemPrompt` 直接抛 `cannot get property ... without inject`。

4. **必须 `interpolate: false`**
   `dsh-system-prompt` 默认对 section 做 `{{var}}` 插值；MEMORY.md 是用户数据，含 `{{...}}` 时会让**整个 prompt 组装抛错**。

5. **零依赖是刻意的**
   `pnpm link` 安装是 symlink，插件裸 `import "@deepseek-ai/*"` 会从真实路径向上解析而失败。所以不 import `defineTool`/`schemastery`，直接 `ctx.tools.register` 裸 definition（只要 `name` / `parameters`(JSON Schema) / `output{schema,render}` / `execute`）。

6. **索引去 `.md` 链接、按行截断、项目优先**
   原始索引 8.5k 字符含 1.9k 无用的文件名；去链接后 68 条只需 ~6.7k，预算 12k 可全量。项目索引优先分配预算，避免 global 变大后把项目挤掉。

7. **写入协议对齐 ZCode**
   一个事实一个 `.md` + MEMORY.md 一行 `- [标题](slug.md) — hook`；frontmatter `name/description/metadata.type/originSessionId`；更新保留原 `originSessionId` 与中文索引标题；删除移入 `_archive/` 不硬删。

8. **frontmatter 一律 JSON 双引号串**
   JSON 字符串是合法 YAML 标量，绕开 `: # ? -` 等解析歧义；`unquote` 对双引号值走 `JSON.parse`。

9. **主召回通路是"索引 → memory_read"，不是关键词搜索**
   ZCode 的模型是看着 MEMORY.md 里的中文标题直接 Read 文件；关键词打分只是兜底。所以注入段先教 `memory_read`，`memory_recall` 用于"不确定名字"。headless 实测模型会直接调 `memory_read("GitHub 推送网络绕行")`，一次读对。

10. **自动抽取 = 指令，不是后台服务**
    ZCode 本身没有 `turn/end` 抽取器，靠 system prompt 指令让模型主动保存。DSH 的 `turn/end` 是 SessionEvent（挂在 `ctx.on("session/event")` 里过滤），`agent/turn-stopping` 还能 `agent.steer()` 强制再走一步——但做成后台抽取会多花每轮 token、且偏离 ZCode 行为，故不做。注入段只写"何时该存、先查重、绝对日期、[[link]]"。

11. **设置页被零依赖约束挡住**
    DSH 的 `SettingsForms` 只从插件导出的**原生 Schemastery `Config`** 生成（`isNativeConfigSchema`：`Symbol.for("schemastery")` + `type` + `meta`）。`link:` 安装是 symlink，裸 `import "@deepseek-ai/schemastery"` 会从真实路径解析而失败。要么放弃零依赖，要么没有表单——目前选后者。

12. **索引自愈默认 dry-run，且写路径不用 fallback**
    外部手写 / 别的工具改过文件后，`memory_reindex` 能补缺行、删悬空行、报近重复（2-gram Dice：短标题 0.85 / 长标题 0.8）。默认只报告；分析在目录锁内重新读文件，写入也在锁内；`scopesStrict()` 保证项目目录只从 cwd 解析——`fallbackCwd` 只用于读，不能把索引写进别的项目。`writeEnabled=false` 或 `enabled=false` 时绝不落盘。近重复只提示，不自动合并。

## 5. 已踩的坑（按严重性）

| 级别 | 坑 | 后果 | 修法 |
|---|---|---|---|
| P0 | Windows 大小写不敏感，`update({name:"MEMORY"})` 命中索引 | 整份索引被重写/清空 | `isIndexPath` + 保留名 `memory` 拒绝 |
| P1 | update 重写 frontmatter 不传 sessionId | `originSessionId` 丢失 | 解析并回传 |
| P1 | update 用 frontmatter name 当标题 | 中文索引标题变英文 slug | `indexTitles` 取原标题 |
| P1 | description 折行只读首行 | 23 条描述被截断 | YAML 折行续接 + JSON 转义 |
| P1 | `String.replace(re, line)` 的 `$&`/`$'` | 索引行被复制/断行 | 函数替换 `() => line` |
| P1 | `_archive/` 仍被递归扫描 | 删除后仍被召回，update 会"复活" | `walkMd` 跳过 |
| P1 | `statSync` 跟随 symlink | 可读目录外文件 | `lstatSync` + `isSymbolicLink()` 拒绝 |
| P2 | 锁等待 3s < stale 10s | 慢写者被误伤；锁可能被误删 | 等待 10s + 锁内 pid 归属校验 |
| P2 | `existsSync` 在锁外 | 并发同名 save 互相覆盖 | 检查移入锁内 |
| P2 | 新建目录用 `slugify` 而非 ZCode 的 `fpc` | 插件写入 ZCode 看不到 | 复刻 `fpc`（保留 `.` `_`、丢弃中文） |
| P2 | `fallbackCwd` 用于写入 | 记忆写进别的项目 | 仅读取使用 |
| P0 | reindex 用 `scopes()`，fallback 项目也被当成可写目标 | cwd 与 ZCode 项目不同名时默认改真实库 | 新增 `scopesStrict()`：写路径只认 cwd |
| P0 | `resolveByName` 无长度下限，单字母命中全部条目并返回 3 条无关正文 | 模型拿错记忆作答 | 含 CJK 至少 2 字、英文至少 3 字才做子串；tier≤2 只给候选名不返回正文 |
| P1 | reindex 在锁外读 MEMORY.md 快照，锁内写回 | 并发 save 的索引行被覆盖 | `analyze()` 移入 `withLock` 内重新读 |
| P1 | reindex 索引行用 basename 当 slug | 子目录文件写成根路径链接，永远修不好 | 用 `rel` 去 `.md` |
| P1 | reindex 把非 `.md` 链接（图片/越界）当悬空删除 | 手工索引行静默丢失 | 只收 `.md`，跳过 http/绝对/`..`；按 resolve 后 `existsSync` 判定 |
| P1 | `memory_read` 无总量上限（3×20000） | 一次误调用吃掉几万 token | 单条默认 8000 + 共用 `max(recallTotalChars,12000)` |
| P2 | `upsert/removeIndexLine` 正则无 `g` | 重复索引行修不干净 | 加 `g` |
| P2 | Dice 0.7 对短标题误报（差一个数字/反义） | 建议合并互相矛盾的记忆 | <8 字要求 0.85，否则 0.8；描述 0.85 |
| P2 | `collect` 去重键只有 rel | 全局同名记忆被项目版覆盖、不可见 | 键改为 `scope + \0 + rel` |
| P2 | `upsertIndexLine` 加 `g` 只是"每行都替换成同一行" | 重复索引行不收敛 | 只保留第一条，其余删除；reindex 再加一道 `dedupeIndexLines` |
| P2 | `_archive/*.md` 真实存在，`existsSync` 判不悬空 | 注入段留死条目、read 打不开 | 目标路径含 `_archive` 段即视为悬空并删行 |
| P2 | `maxChars:null` / `""` 经 `Number()` 变 0 | 误判"不限"、一次返回全文 | 只认 `typeof === "number"`；`0` 才不限，下限 200 |
| P2 | Dice 0.8 误杀长标题真重复（AzukiReader 0.75） | 近重复漏报 | 长标题 0.70–0.80 单列"弱相似（仅提示）" |

## 6. 测试与审查流程（重要）

**所有测试、召回评估、代码审查都交给子代理执行，主会话只接收结论**，避免长上下文。

### 测试脚本（临时目录，不入库）

| 脚本 | 用途 |
|---|---|
| `C:\Users\Lenovo\AppData\Local\Temp\zc-e2e\wtest.mjs` | 写入层：save/update/delete/list/status、frontmatter、索引同步、归档、断链、开关（工具数断言已改成 8） |
| `C:\Users\Lenovo\AppData\Local\Temp\zcs-shmoke2.mjs` | 读取回归：索引全量、子目录、screencap、{{}}、配置边界、N1–N6 |
| `C:\Users\Lenovo\AppData\Local\Temp\zc-e2e\eval-recall.mjs` | 召回评测：7 个失败样本 + 8 个正常样本，输出 top1/top3 |
| `C:\Users\Lenovo\AppData\Local\Temp\zc-e2e\run-round1.sh` | 4 个真实 headless 场景，事件流落 `zc-e2e/round1/` |
| `C:\Users\Lenovo\AppData\Local\Temp\schema-check.mjs` | **必跑**：用 dsh-tools 的 `validateJsonSchemaValue` / `assertSupportedJsonSchema` 验 8 个工具的输入输出 schema |
| `C:\Users\Lenovo\AppData\Local\Temp\reindex-test.mjs` | memory_reindex：dry-run/写入/开关/近重复，沙箱目录 |
| `C:\Users\Lenovo\AppData\Local\Temp\mr-test.mjs` | memory_read：精确名/中文标题/.md/部分匹配/不存在建议 |
| `C:\Users\Lenovo\AppData\Local\Temp\short-q.mjs` | 2 字中文查询抽查 |
| `C:\Users\Lenovo\AppData\Local\Temp\fixcheck.mjs` | 子目录链接、非 md 保留、重复行、幂等、短名、预算、fallback 隔离 |
| `C:\Users\Lenovo\AppData\Local\Temp\finalcheck.mjs` | `_archive` 残留、缩进重复行收敛、maxChars 类型边界、update/delete 缩进行 |
| `C:\Users\Lenovo\AppData\Local\Temp\indent5.mjs` | 缩进索引行不重复追加 |

复跑：
```bash
node --check "D:/DeepSeek-Workspace/dsh-zcode-memory/index.js"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-e2e/wtest.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zcs-shmoke2.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-e2e/eval-recall.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/schema-check.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/reindex-test.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/mr-test.mjs"
```

### 子代理复用规则

- 审查子代理**同一迭代内复用 2–3 次**：第一次给问题清单 → 主会话修 → `SendMessage` 回同一 agent 做增量复核（附改动清单，让它只验修复与回归）。
- 复用省掉重复读代码的 token，且它记得自己提过什么，能判断"改对没有、有没有改出新问题"。
- **何时重开**：上下文已被压缩、跨大版本、任务性质变了。
- 运行分析同理：同一批事件流改动前后各分析一次，让同一 agent 对比基线。
- 给复用的 agent 的增量消息要包含：改了哪些函数、diff 摘要、测试结果。

### 真实闭环的注意点

- 测试文件放在 `Temp/zc-e2e/`，但 DSH 能读全盘——首轮实测模型**读到了测试脚本和上一轮会话**，结论被污染。做盲测时要在任务里明确"不要读 zc-e2e / 历史会话"。
- `c-long` 用例（"kimicu 计划模式"）在记忆库中**不存在**，无正确答案，需换一条真实长记忆（如 `kimi-cu-wechat.md`）。

## 7. 基线数据（2026-12-04）

| 指标 | 值 |
|---|---|
| 记忆条数 | 69（随使用增长） |
| 索引注入 | 6,813 字符 / 69 条全量；去链接省 ~23% |
| 索引 tokens | ≈3.1k（×0.464 口径），占无记忆基线 ~30% |
| 召回（合成） | 失败样本 top1 6/7、top3 7/7；正常样本 top1 7/8、top3 8/8 |
| 召回（真实会话） | 模型按索引直接 `memory_read` 命中 3/3；改写查询后 recall 5/5 top-1 |
| 端到端（headless） | 3 个真实场景答案细节全对（微信方块、GitHub 绕行、KimiCU 微信）；"记住 pnpm" 主动保存且结构合规 |
| 单次 recall | 默认 topK=3、单条 4000、总量 10000；`memory_read` 单条 8000、多条共用 max(recallTotalChars,12000)，`maxChars:0` 才不限 |
| 缓存 | 同轮稳态 96–98%；写入记忆时整个 system 前缀失效（索引在第 121 字符处） |

## 8. 未完成 / 路线图

**已完成（第二轮，2026-12-04）**
- ✅ `memory_read`：索引 → 点名读正文（ZCode 主通路）
- ✅ 自动抽取（指令级）：注入段写清保存时机、先查重、绝对日期、`[[link]]`；实测模型会主动保存
- ✅ 索引自愈 `memory_reindex`：补缺行、删悬空行、近重复报告、dry-run
- ✅ 年龄警告：`ageDays`/`stale`，>30 天提示"当时的事实，需验证"
- ✅ 中文 2 字查询：Segmenter 单字权重 + 2-gram 兜底，抽查 10 个 2 字词全部有命中
- ✅ 同义词扩展：失败样本 top1 4/7→6/7、top3 6/7→7/7

**v0.4（2026-12-05，主动记忆）**
- ✅ `autoRemember`：工具结果后追加一次模型可见的记忆检查；实测 `py -3.9`/`python` 指向这类事实被主动保存，列目录不误存
- ✅ `/memory projects` 工作区树 + `/memory read <工作区>/<标题>` 跨工作区读取

**v0.3（可选）**
- ✅ `/memory list/search/read/status` 人类命令；`memory_update`/`memory_delete` 按索引标题定位（v0.3.0，2026-12-05）
- 会话内去重：同 query 结果缓存，结果标注"已返回过"（收益有限：ZCode 也不去重）
- 语义 selector：DSH 的 `ctx.llm` 可调用小模型做 JSON 选择，但要多一次调用成本；当前"索引 + memory_read"已够
- 设置页：需要放弃零依赖或等 DSH 提供非 Schemastery 的配置声明方式

**明确不做**
- 不 fork memory-palace 另起 schema（会与 ZCode 协议永久分叉）
- 不硬删记忆（只归档）
- 不做 `turn/end` 后台抽取器（ZCode 没有，且每轮多花 token）

## 9. 发布路径（已执行，2026-12-05）

1. ✅ `git init` + `.gitignore` + `.gitattributes` + 补 `repository/keywords` + README 徽章
2. ✅ 仓库：https://github.com/sssdex/dsh-zcode-memory（public，默认分支 `main`）
   - 本机 github.com:443 被掐，`gh repo create` 走 api 正常；push 用 `pinhole_proxy.py 8082 140.82.113.3 443` + `git -c http.proxy=http://127.0.0.1:8082 push`
3. ✅ topics：`dsh-plugin`、`deepseek-harness`、`dsh`、`memory`、`zcode`、`workbuddy`
4. ✅ dsh-market 收录：PR https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/21118（新增 `data/plugins/sssdex__dsh-zcode-memory.yml`，category `memory`）；fork 走 api 同步 + Contents API 提交，不需要本地 clone
5. ⏸ npm 发布：未做（需要 `npm whoami` 且无 OTP；市场收录不依赖 npm）
6. 本地提交：v0.2.1 `d68d5bb`（日期注入）、v0.3.0 `90051e7`（/memory + 按标题更新/删除）、v0.4.0/0.4.1（主动记忆 + 工作区树 + HTML 查看器，见 `git log`）；**均未 push**。

## 10. 命令速查

```bash
# 安装到 profile
dsh plugin --profile headless add D:/DeepSeek-Workspace/dsh-zcode-memory

# profile 配置覆盖（示例）
# - id: zcode-memory
#   config:
#     fallbackCwd: D:/zcode文件
#     recallTopK: 5

# 语法检查
node --check D:/DeepSeek-Workspace/dsh-zcode-memory/index.js

# 真实单次会话
dsh --profile headless --json "根据 ZCode 记忆回答：..."
```

## 11. 终验结论（2026-12-04 / 05）

**第一轮（写入层）**：三轮子代理审查（同一 agent 复用）后终验 6 项全 PASS，回归全绿，无新引入问题。

| 项 | 结果 |
|---|---|
| `memory_recall` 输出 schema（走 `validateJsonSchemaValue`，与 DSH `createSuccessResult` 同一层） | PASS，4 种返回全过，无 `originSessionId` |
| 折行 description 续行（`  D:\...`） | PASS，69 条空更新零丢失；唯一 diff 是旧 YAML 把 ` #20569` 当注释、新解析补全（改善） |
| fpc 目录名（CJK / 48 截断） | PASS，与 `zcode.cjs` 一致 |
| `memory_status` 认 `*` 索引行 | PASS |
| `memory_update` 非法 type | PASS，报错且不落盘、锁释放 |
| `originSessionId` 补/留 | PASS，缺失补当前会话、已有保留 |

**第二轮（读取层对齐 ZCode）**：子代理审查发现 2 P0 + 4 P1 + 9 P2，全部修复；增量复核（同一 agent）12 项修复全 PASS、无 P0/P1；复核新增 7 个 P2 也已修掉：

| 项 | 结果 |
|---|---|
| P0 fallbackCwd 不再作为 reindex 写目标（`scopesStrict`） | PASS，fallback 项目内容/mtime 不变 |
| P0 短名（`a`/`e`）不再命中全部条目 | PASS，`hit:false` + 候选列表 |
| P1 reindex 锁内重读，并发 save 索引行不丢 | PASS，确定性复现通过 |
| P1 子目录 slug / 非 md 链接 / read 预算 | PASS |
| P2 重复行收敛（`g` + 只留第一条 + reindex dedupe） | PASS，update 后 1 行 |
| P2 `_archive` 残留索引行清理 | PASS |
| P2 `maxChars` 类型强转（null/""/字符串） | PASS，回退 8000；`1` → 200 下限 |
| P2 弱相似分级（0.70–0.80 长标题仅提示） | PASS，真实库恢复 AzukiReader 一对，短标题不误报 |

回归：`schema-check` 8 工具 ALL PASS、`wtest` 17/17、`smoke` 24/24、召回失败样本 6/7·7/7、正常 7/8·8/8；`reindex-test` / `fixcheck` / `finalcheck` / `indent5` 全过；真实库干跑 +0/-0/1 组弱相似。

**结论：读取层与写入层均达到 ZCode 记忆的主通路水平，可以发布。**

## 12. 新会话如何接手

1. 先读本文件 + `README.md`，再看 `index.js` 顶部注释。
2. 代码在 `D:\DeepSeek-Workspace\dsh-zcode-memory`，已 symlink 装进 headless profile，改文件即生效。
3. 跑基线（路径见 §6）：`wtest.mjs`、`zcs-shmoke2.mjs`、`eval-recall.mjs`。注意这三个脚本**直接调 execute()，会绕过 DSH 的输出 schema 校验**——改 output 后必须另用 `validateJsonSchemaValue` 验一遍（这是曾经漏掉 P0 的地方）。
4. 下一优先级：自动抽取（先确认 DSH 是否暴露 `turn/end` hook）→ 语义 selector → 设置页 → 会话去重。
5. 发布前：`git init`、补 `package.json` 的 repository/keywords、README 徽章、建仓、topics、dsh-market 收录（§9）。
6. 测试与审查一律交子代理，同一迭代复用 2–3 次，主会话只收结论（§6）。

## 13. 交付清单

- [x] 读取层（索引注入 + memory_read + recall + 项目定位 + 子目录 + wikilink + GBK）
- [x] 写入层（save/update/delete/list/status + 原子写 + 锁 + 索引同步 + 归档）
- [x] 索引自愈 + 近重复报告（memory_reindex，dry-run 默认）
- [x] 年龄标记（ageDays/stale）
- [x] 自动抽取（指令级，与 ZCode 同构）
- [x] 三轮子代理审查 + 终验通过（第一轮）
- [x] 第二轮端到端验证（headless 3 场景 + 主动保存 1 场景）
- [x] 第二轮审查 + 修复 + 增量复核（12 项 PASS，无 P0/P1）
- [x] `/memory` 人类命令（list/search/read/status）
- [x] 主动记忆 `autoRemember`（工具结果后检查，无需用户说“记住”）
- [x] `/memory projects` 工作区树 + 跨工作区 read
- [x] `/memory export` 静态 HTML 查看器（截图验收）
- [x] `memory_update`/`memory_delete` 按索引标题定位 + 歧义候选
- [x] 安装到 headless + dsh-tui；desktop 手动接入（待重启）
- [x] HANDOFF.md / README.md / LICENSE
- [x] git 仓库与 GitHub 发布（sssdex/dsh-zcode-memory，main）
- [x] dsh-market 收录 PR（awesome-dsh-plugin #21118，待合并）
- [ ] 可选：会话去重 / 语义 selector / 设置页

## 14. 第三轮：真实 headless 运行（2026-12-05）

目标：不再只跑单元测试，用真实 DSH headless 会话检查是否达到 ZCode 记忆主通路。全部在 `D:\zcode文件`（真实项目记忆目录）执行，事件流落在 `C:\Users\Lenovo\AppData\Local\Temp\zc-e2e\round2\`。

### 14.1 结果

| 场景 | 提示 | 实际行为 | 判定 |
|---|---|---|---|
| 索引注入 | 不调工具，列索引前 3 条 | 正确列出「豆包输入法安装自动化 / AnySearch MCP setup / MinerU MCP setup」 | PASS |
| 按名打开 | WebGL 卡顿根因与修法 | `memory_read("双显卡笔电与 Chrome 集显")`，答案含 RTX 4050 / Iris Xe、`UserGpuPreferences`、`GpuPreference=2`，并额外核对了注册表 | PASS |
| 口语召回 | 听书时书架自己跳 | `memory_read("书架×听书播放冲突")`，机制（500ms 写表→全量重建→focus 取整）与三层修法全对 | PASS |
| 负样本 | Kubernetes 部署记录在哪 | 先 `memory_recall` 无命中，随后做了有界磁盘核查，明确回答"没有记录"，未编造；耗时 123s | PASS（诚实，但有额外搜索成本） |
| 主动保存 | 记住 pnpm vitest 约定 | `memory_save` 建文件 + 索引行 + frontmatter，随后 `memory_read` 自检 | PASS |
| 去重 | 再说一遍同样的约定 | 直接 `memory_read` 已有条目，回答"无需重复写入"，未新建文件 | PASS |
| 更新 | 命令改为 `--reporter=dot` | `memory_update`，保留 `originSessionId` 与索引标题，索引行同步 | PASS |
| 删除 | 删掉测试记忆 | `memory_delete` 归档 + 移除索引行，`memory_status`/`memory_reindex` 复核 | PASS |
| 跨会话读取 | 新会话问测试命令 | 直接从注入索引回答（hook 已含答案），未新建/未丢索引 | PASS |
| 陈旧提醒 | 沙箱里 45 天前的记忆 | `memory_read` 返回「已 45 天未更新」，模型明确说"不可靠、引用前验证"并实测路径不存在 | PASS |

### 14.2 发现并修复

**P1：DSH 不注入当前日期，保存的记忆写错日期。**
- 现象：第一轮保存「pnpm vitest」时，正文写「2026-12-04 用户明确要求记住」，实际当天是 2026-12-05。DSH 的 system prompt 里没有 `Today's date`；ZCode 有。
- 修法：`index.js` 的写入指令段增加 `今天是 ${localDate(Date.now())}`，并保留"相对时间一律换算成绝对日期"。
- 验证：不调工具的会话回答 `2026-12-05`；保存测试正文首行写 `记录日期：2026-12-05`。

**P2：负样本会做全盘递归搜索。**
- 现象：记忆明确无命中后，模型仍可能 `glob/grep/pwsh` 扫描 `D:\zcode文件` 等目录；一次 120s 递归扫描被后台化，整轮 6 分钟以上。
- 修法：注入段把"明确返回空"改成"索引和 `memory_recall` 都没有时，直接说明记忆里没有，不要用 glob/grep/pwsh 递归扫描磁盘去找记忆"。
- 验证：同题重跑 123s 完成，未再出现失控的长时间递归扫描；仍会做有界的 `glob/grep` 核查（这是模型行为，不是插件缺陷）。

### 14.3 回归

- `wtest` 17/17、`zcs-shmoke2` 24/24、`eval-recall` 失败样本 top1 6/7·top3 7/7、正常 7/8·8/8、`schema-check` 8 工具全过、`reindex-test` / `mr-test` 全过。
- N4 的断言阈值从 12,500 调到 13,000：注入段新增日期/约束行后，section 总长 12,545；索引预算本身仍是 12,000（预算只算索引，不含固定指令）。
- 真实库：69 条记忆 / 69 行索引 / 2 个断链（`[[fix-antigravity 代理包装器]]`、`[[computer-use-plugin]]`，是历史引用，非索引断链）、1 组弱相似（AzukiReader 两条，已知且刻意保留）。

### 14.4 结论

ZCode 记忆主通路（索引常驻 → 模型点名 `memory_read` → 需要时保存/更新）在真实 headless 会话中全部走通；日期错误已修。剩余差异是模型层面的"负样本会额外查磁盘"，已用注入约束压低成本，不属于插件协议缺陷。

### 14.5 第三轮增强（v0.3.0，2026-12-05）

在"功能已通"之后补使用体验，目标是贴近 ZCode 的记忆查看器与日常交互：

1. **`/memory` 人类命令**：`ctx.commands.register`，支持 `list / search <词> / read <名字或标题> / status`，不经过模型、不花 token。零依赖直接注册；`inject` 增加 `"commands"`（headless/dsh-tui/desktop 的 base 都有该服务）。
2. **更新/删除按索引标题**：`findMemoryFile` 在 slug / frontmatter name 之后增加索引标题精确/唯一部分匹配；模型看到标题就能 `memory_update`/`memory_delete`，不再先 `memory_list` 找 slug。多条标题匹配只报候选、不动文件。实测更新从 5 步降到 3 步。
3. **日期带星期**：`localWeekday` 注入 `今天是 2026-12-05（周六）`；此前模型会自己推星期，实测把周六说成周五。
4. **写入质量约束**：注入段要求标题不带路径/日期、正文 5–15 行、不写寒暄/称呼/过程流水账。
5. **profile 接入**：
   - `headless`：已有 symlink，v0.3.0 直接生效。
   - `dsh-tui`：`dsh plugin --profile dsh-tui add ...` 成功；短启动 12s 无崩溃（超时退出属正常）。
   - `desktop`：CLI 明确拒绝（Electron 独占）；手动在 `profiles/desktop/package.json` 的 dependencies + bundles 加 `dsh-zcode-memory`，`pnpm install --ignore-scripts` 建好 symlink。备份：`profiles/desktop/package.json.bak-zcode-memory-20261205`。**需重启桌面版才会加载**；若启动异常，恢复备份并 `pnpm install` 即可回退。
6. **回归**：wtest / smoke / eval-recall / schema-check / reindex-test / mr-test 全过；`/memory` 四种用法、按标题更新/删除、歧义候选、headless 日期+星期均实测通过。

**仍与 ZCode 有差距的地方**：ZCode 桌面设置里有图形化记忆查看器（工作区树 + 文件预览 + 搜索），插件目前只有 `/memory` 文本命令；设置页受零依赖 + Schemastery 限制仍无法提供。这是 UI 层差距，不影响 agent 的读写主通路。

## 15. 第四轮：主动记忆 + 查看器补齐（v0.4.0，2026-12-05）

目标：让 DSH **自己决定记什么**，不靠用户说“记住”；同时把上一轮列出的查看器差距尽量补掉。

### 15.1 主动记忆 autoRemember

**机制**（`registerAutoRemember`）：
- 监听 `tools/post-execute` waterfall；只对可能带出事实的工具生效：`pwsh/bash/read/grep/glob/web_search/web_fetch/webfetch/fetch/write/edit/apply_patch`，排除 `memory_*`。
- 每次调用后 `next()` 取默认决策；若是 `accept`，往 `additionalContexts` 追加一条 **模型可见、用户不可见** 的 user 消息：
  > `[memory] 这轮工具执行可能发现了值得长期记住的非显然事实……结束前检查：索引已有就 memory_update，没有就 memory_save；没有就忽略本条，不要向用户复述。`
- 每会话 60s 最多一次（`WeakMap<session, timestamp>`），避免每步加 token；`autoRemember:false` 可关。
- 不另跑 LLM 抽取器：模型在正常回合里自己判断，和 ZCode 的“memory guidance”一致，但用工具结果后的上下文保证它一定会看到提示。

**实测（沙箱复制真实记忆，避免污染）**：
| 步骤 | 结果 |
|---|---|
| 无 hook，查 `py -3.9`/`python` 指向 | 0 次 `memory_save`（模型只回答） |
| 仅加强注入指令，同上 | 仍 0 次（指令不够） |
| 加 `autoRemember` hook，同上 | ✅ 主动 `memory_save`「本机 Python 环境指向」，正文 8 行、标题短、frontmatter/index 合规 |
| 列根目录文件名（一次性任务） | ✅ 没有误存，只回答 |

这说明“不需要人说”已落地，且对一次性任务不过度保存。

### 15.2 查看器/工作区补齐

- `listWorkspaces` 扫描 `memoriesRoot/projects/*/memory`，返回 label（去掉 `-<hash16>`）、id、文件数、最近更新。
- `/memory projects`：列出所有工作区；`/memory projects <工作区>`：列出该工作区文件树。
- `/memory read <工作区>/<标题>`：跨工作区读取；`/memory read <标题>` 仍是当前工作区。
- `/memory export`：生成静态 HTML 查看器（所有工作区 + 全局；左侧列表/搜索，右侧正文）；Chrome headless 截图验收布局正常。
- 只读、拒绝 symlink、路径限制在 `memoriesRoot/projects` 下。

### 15.3 安装面

- `headless`：symlink 已在，v0.4.0 直接生效。
- `dsh-tui`：`dsh plugin --profile dsh-tui add ...` 已装，短启动无崩溃。
- `desktop`：CLI 拒绝（Electron 独占），已手动改 `profiles/desktop/package.json`（dependencies + bundles）+ `pnpm install --ignore-scripts`；备份 `package.json.bak-zcode-memory-20261205`。**桌面版需重启才加载**；异常则恢复备份 + `pnpm install`。

### 15.4 回归

- wtest 17/17、smoke 24/24、eval-recall 失败样本 top1 6/7·top3 7/7、正常 7/8·8/8、schema-check 8 工具全过、reindex-test / mr-test 全过。
- `/memory` list/search/read/status/projects/export、跨工作区 read、按标题更新/删除、歧义候选全过；`export` 生成的 HTML 用 Chrome headless 截图验收（69 条，左侧列表/搜索 + 右侧正文）。
- `node --check` 通过；`autoRemember` 的单测用 fake ctx（无 `ctx.on`）时自动跳过，不影响旧测试。

### 15.5 仍差的 UI 层

| 差距 | 现状 | 建议 |
|---|---|---|
| 图形化记忆查看器 | `/memory export` 生成静态 HTML（左侧工作区/搜索 + 右侧正文），已截图验收；不是内嵌设置页 | 若要内嵌，需单独的 DSH client UI 插件 |
| 设置页开关 | 仍是 profile config | 等 DSH 提供非 Schemastery 的配置声明，或做 client UI |
| 桌面版验证 | 已接入未重启 | 重启桌面版后看插件是否加载；有备份可回退 |

**结论**：插件层能补的差距（主动记忆、工作区树、跨工作区读取、静态 HTML 查看器、标题定位、交互命令）已补齐；剩下的只有内嵌设置页/GUI 面板，属于 DSH 客户端 UI 工程，不是记忆协议本身的问题。
