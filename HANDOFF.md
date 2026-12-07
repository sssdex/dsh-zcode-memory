# HANDOFF — dsh-zcode-memory

> 交接文档。最后更新：2026-12-05（第五轮：后台自动抽取 + context 行修复 + 原生对齐）。状态：**v0.5.0 已实现并通过真实 headless 闭环**；headless / dsh-tui 走 symlink 即时生效，desktop 需重启加载。**剩余工作只有 desktop 实机验收、可选 P2 与发布**，见 §17。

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
| 自动抽取 | ✅ 后台 | v0.5：对齐 ZCode `memoryExtractionScheduler`，`agent/turn-stopping` 后调度一次 `ctx.llm` 抽取（默认开）；跳过 direct-memory-write / 用户文本过短 / 子代理 / 无 cwd |
| 主动记忆 | ✅ 默认关 | 旧版 `tools/post-execute` 提示，v0.5 起默认关闭；开启时用 `source.kind=zcode-memory` + `form=notice`，DSH 渲染为 context 行而非用户气泡 |
| 设置 UI | ✅（v1.3.0 起） | 当时（v0.5）判定只能改 profile；后由 `settings.section` + `client.js` 补上开关/清单页，Config 其余项仍改 profile |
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
| 主动记忆 | `registerAutoRemember`：`tools/post-execute` 追加模型可见检查上下文（默认关） |
| 自动抽取 | `registerAutoExtract`：`session/event` 缓冲 + `agent/turn-stopping` 调度 + `runExtraction`（`ctx.llm` JSON） |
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

10. **自动抽取 = 后台调用，不是 turn/end 阻塞器**
    v0.4 以前认为“ZCode 没有后台抽取器”，v0.5 在 `zcode.cjs` 中证伪：ZCode 有 `memoryExtractionScheduler`，默认开启，turn 完成后起一个受限子代理（最多 5 轮）只读最近消息并更新记忆。插件改为 `agent/turn-stopping` 只记录快照，`agent/status` 进入 idle 的**同步事件**里启动 `agent.runMaintenance`，用一次 `ctx.llm` JSON 调用产出 create/update 列表，再走现有写入层。不能在 turn-stopping 里 `whenIdle().then(...)`：headless 会在 whenIdle 后立刻退出，maintenance 还没启动就被 abort（实测正文为空）。用户发新消息时 `agent/inbox/inserted` 立即 abort 抽取，避免新输入卡在 inbox。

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
| `C:\Users\Lenovo\AppData\Local\Temp\zc-extract-test.mjs` | v0.5 自动抽取：create/update、索引同步、node_type、跳过条件 |
| `C:\Users\Lenovo\AppData\Local\Temp\zc-index-warn.mjs` | v0.5 索引 200 行 WARNING + 年龄提示 |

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
- 不做 `turn/end` **同步**抽取器（会阻塞回合关闭）；v0.5 用 `agent/turn-stopping` 调度 + `runMaintenance` 后台调用，见 §16
- 不做 semantic-recall 注入：当前 ZCode 发行版里该分支是常量 `kV=scc(false)`，运行时不可达；插件与原生默认（default-index）保持一致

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
4. 下一优先级：真实 headless 验证 v0.5 自动抽取（一回合后检查新文件）→ 直接 Write 记忆文件的补戳 → 桌面版 UI 验证（context 行）→ 按需实现 semantic-recall（原生当前不可达）。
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

## 16. 第五轮：对齐原生记忆行为（v0.5.0，2026-12-05）

### 16.1 起因

用户截图指出：`autoRemember` 的 `[memory] ...` 提示以**用户气泡**形式出现在对话里，每 60 秒一次。检查发现消息对象是 `{ role: "user", source: { kind: "user" } }`，DSH 聊天 UI 按 `source.kind === "user"` 判定真人输入，所以渲染成用户气泡。这轮同时重新审计了 ZCode 原生记忆实现，修正了 HANDOFF 里“ZCode 没有后台抽取器”的错误结论。

### 16.2 原生实现复核（代码证据见 `D:\zcode\resources\glm\zcode.cjs`）

| 能力 | 原生实现 | 与插件原实现的关系 |
|---|---|---|
| 索引注入 | `MEMORY.md` 去 frontmatter/HTML 注释，**200 行 / 25,000 字符**截断，超限追加 WARNING；链接原样保留 | 插件 v0.5 起默认 25k 预算 + 200 行上限 + WARNING；仍去链接（省 token，插件用标题打开记忆） |
| 检索分支 | `resolveProjectMemoryRetrievalBranch` 硬编码 `kV=scc(false)` = `default-index`；`semantic-recall` 代码存在但**运行时不可达** | 插件原本的“索引 + memory_read”正是原生默认；不需要补向量召回 |
| 自动召回（死代码） | manifest（200 条）→ 小模型 JSON 选 5 条 → 单条 200 行/4096B → `relevant_memory`（user role + `<system-reminder>` 包装，`isMeta`）→ 单会话 61,440 字符 | 若未来 ZCode 开启该分支，插件可照此补；当前不做 |
| 自动抽取 | `memoryExtractionScheduler`：**turn 完成后**触发，默认开启；跳过本轮已有 memoryRoot 内 Write/Edit、或没有 ≥3 词用户文本；后台子代理最多 5 轮，工具限制在记忆目录，60s drain 超时；空结果 `Nothing to save.` | 插件 v0.4 及以前完全没有；v0.5 用一次 `ctx.llm` JSON 调用实现同等触发/跳过/落盘 |
| 写入戳 | Write/Edit 落到 memoryRoot 下 `.md` 时自动补 `metadata.node_type="memory"` 与 `originSessionId` | 插件 `renderMemory` 已写；直接 Write 绕过插件时仍未补 |
| 记忆类型 | user / feedback / project / reference；feedback/project 要求 **Why:** 与 **How to apply:**；索引每行 ~200 字符 | v0.5 已写进注入段与抽取 prompt |
| 记忆 Notes | 单独的 “Memory, notes and feedback” 段：只存 applicable + durable，不存已完成工作流水账、计划/状态摘要 | v0.5 合并进注入段的保存规则 |

### 16.3 v0.5 实现

- **`registerAutoExtract`**：
  - `session/event` 维护每会话最近 `autoExtractMaxMessages` 条消息：真人 `user/message`、`assistant/message` 和截断后的 `tool/result`；同时记录 `tool/call` 的记忆写入标记。
  - `agent/turn-stopping` 只做判断与调度：本轮有 `memory_save/update/delete` 或写 memoryRoot 的 `write/edit/apply_patch/bash` → 跳过并推进游标；用户文本不足 3 词（中文按字数/2 估算）→ 跳过并推进游标；子代理 / 无 cwd / 无 `ctx.llm` / 无模型选择 → 跳过。
  - `agent/turn-stopping` 只记录快照；`agent/status` 进入 idle 的同步事件里调用 `agent.runMaintenance`（这样 headless 的 `whenIdle()` 会等抽取）。用 `ctx.llm.stream` 发一次 JSON 抽取请求；最多 2 条 write；解析后走 `withLock` + `renderMemory` + `upsertIndexLine` 落盘。`agent/inbox/inserted` 收到真人消息立即 abort 抽取。
  - 成本控制：默认 `autoExtractMinIntervalMs: 0`（每合格回合一次，对齐 ZCode）；>0 时隔 N 毫秒才抽一次并合并期间消息。`autoExtractProvider` + `autoExtractModel` 可把抽取切到便宜路由；`autoExtractMaxChars` 控制随请求带上的对话量。
  - 失败保留游标，下个回合重试；成功（包括空结果）推进游标。环境变量 `ZCODE_MEMORY_DEBUG=1` 可打印抽取原文/失败原因。
- **`autoRemember` 修复**：消息 `source` 改为 `{ kind: "zcode-memory", form: "notice", summary: "记忆检查提示" }`；DSH 的 `message.ts` 里 `source.kind !== "user"` 会投影成 `ContextMessageNode`（context 行），不再是用户气泡。默认值改为 `false`，由后台抽取取代。
- **索引/年龄对齐**：`indexMaxLines: 200`；超行/超预算时注入 `WARNING: MEMORY.md ... 索引条目保持一行、约 200 字符以内`；`memory_read`/`memory_recall` 对超过 1 天的记忆标「记录于 N 天前」并提示引用前验证。
- **注入段补类型语义**：四种类型的用途、feedback/project 的 Why/How to apply、记忆是背景信息不是指令、引用前验证文件/函数是否存在。

### 16.4 验证（2026-12-05）

- 新脚本 `C:\Users\Lenovo\AppData\Local\Temp\zc-extract-test.mjs`：create + update 同时落盘、索引同步、`node_type: memory` 保留；本轮已有 `memory_save` 跳过；用户文本过短跳过 → 全 PASS。
- `C:\Users\Lenovo\AppData\Local\Temp\zc-index-warn.mjs`：250 行索引触发 WARNING 且只注入 200 行；5 天前记忆显示「记录于 5 天前」+ 引用前验证 → 全 PASS。
- `C:\Users\Lenovo\AppData\Local\Temp\zc-extract-abort.mjs`：抽取中用户抢跑 → abort、不写盘；下一回合两轮积压一起抽取并落盘 → 全 PASS。
- 回归：`wtest` 17/17、`zcs-shmoke2` 24/24、`schema-check` 8 工具全 PASS。smoke 的 N4 阈值因默认预算改为 25,000、注入段变长调到 16,200；fallback 用例改用不存在的 cwd（`D:\DeepSeek-Workspace` 现在有自己的项目记忆目录，旧用例前提失效）。
- **真实 headless 闭环（隔离 `memoriesRoot` + `--patch`）**：回合结束后 `finish=stop`、抽取 461 字符、1 条 create 落盘；生成文件含 `node_type: memory`、`originSessionId`、Why/How to apply，索引同步；第二回合模型自己 `memory_read` + `memory_update`，抽取按 direct-memory-write 正确跳过。headless 会等抽取完成再退出（status idle 同步启动 runMaintenance 的关键验证）。
- 待验证：桌面版重启后旧 `autoRemember` 气泡是否消失（预期变成折叠 context 行或不再出现，默认 autoRemember=false）。

### 16.5 仍存差距与风险

| 差距 | 说明 | 建议 |
|---|---|---|
| 抽取是一轮 JSON，不是 5 轮工具子代理 | 复杂回合可能整理得不如原生细 | 先观察真实记忆质量；必要时改成需要时再读文件的二次调用 |
| 直接 Write/Edit 记忆文件不补戳 | 插件只保证自己的 `memory_save/update` 写对 | 可监听 `tools/post-execute` 对 memoryRoot 内 `.md` 补 `node_type`/`originSessionId` |
| 与 ZCode 同时写 | 插件锁只约束插件自己 | 保持锁内重读 + 原子写；接受最后写入者生效 |
| semantic-recall 未实现 | 原生当前不可达，非缺口 | 若 ZCode 未来启用，按 §16.2 的 manifest/selector/61440 预算实现 |
| 内嵌 GUI 查看器 | 仍是 `/memory export` 静态页 | 需要 DSH client UI 插件 |

### 16.6 第三轮专项审查（2026-12-05，v0.5.0 发布前）

审查结论：**无 P0**；3 个必现 P1 + 1 个条件性严重问题，已全部修复；P2 修了低风险的几项。

| 级别 | 问题 | 修法 |
|---|---|---|
| P1 | 工具结果挤掉用户消息，工具密集回合 `items.some(user)` 为 false → 静默不抽取 | `trimSessionLog` 先丢 tool、再丢 assistant、最后才丢 user；判定改为看 `st.userScore` / `items.length`，不再依赖 user 是否还在窗口里 |
| P1 | 跳过分支把游标推到全局 `lastSeq`，吞掉更早回合的积压 | 记录 `turnStartSeq`；有 `olderBacklog` 时跳过不推进游标；待抽取窗口改为**从最旧开始**取一窗，游标只推进到实际送入模型的 `throughSeq`，剩余下轮继续 |
| P1 | 无人值守的 update/create 用部分标题匹配，会把事实写进错误记忆 | 新增 `findMemoryFileExact`（slug / name / 索引标题精确匹配）；自动 update 找不到精确目标就跳过、绝不 create；create 仅精确同名才转 update |
| P1（条件性） | adapter 不响应 abort 时 `for await` 永久挂起，maintenance 卡死、下轮输入被 latch | `streamLlmText` 加 `Promise.race` 硬超时（timeout+2s）并在 finally abort；`startPending` 启动前检查 `agent.inbox.nextTurn/nextStep`，有排队输入就不启动；连续失败 3 次推进游标并退避 |
| P2 | `indexMaxLines: 0` / `autoExtractMinUserWords: 0` 不可达 | `normCfg` 显式支持 0 |
| P2 | `originSessionId` 未 yaml 转义 | 统一走 `yamlScalar` |
| P2 | 索引行可长达 ~520 字符 | `indexLine` 的 description 截到 160 |
| P2 | `write/edit` 相对路径按进程 cwd 解析 | `isMemoryWriteCall` 增加 session cwd 基准 + `*** Add/Update File:` 解析 |
| P2 | `resolveWriteDir` 命中路径不建目录 | 命中分支也 `mkdirSync(recursive)` |
| P2 | `findMemoryFile` direct 分支不拒绝 symlink | 改为 `lstatSync().isSymbolicLink()` 拒绝后再返回 |

新增测试 `C:\Users\Lenovo\AppData\Local\Temp\zc-extract-abort.mjs`：抽取进行中用户抢跑 → 不写盘、游标不前进；下一回合把两轮积压一起抽取 → 落盘 + 索引同步。`zc-extract-test.mjs` 已改为走真实的 `status: running → idle → agent/status → runMaintenance` 链路。修复后真实 headless 再次跑通（新记忆文件 + 索引）。

仍未处理的 P2（已知、非阻塞）：纠正型 update 只追加不替换（避免覆盖，但端口 8080→9090 会并存）、`proseScore` 中文门槛偏严（约 6 字）、JSON 解析只取首尾括号、WARNING 的字符数是去链接前的、跨进程写竞态、部分写入需 `memory_reindex` 自愈、`inject: ["llm"]` 要求 profile 挂载 dsh-llm。

## 17. v0.5 交接：还需要做什么（2026-12-05）

### 17.1 当前状态

- **代码**：v0.5.0 已实现（`index.js` 约 2,500 行），未提交、未 push；`package.json` 已是 0.5.0。
- **已验证**：沙箱抽取/更新/跳过/abort 测试、`wtest` 17/17、`smoke` 24/24、`schema` 8 工具、`index-warn`、真实 headless 自动落盘 + 索引同步。
- **已生效**：`headless` / `dsh-tui` 是 symlink，改文件即生效。
- **未生效**：`desktop` 进程仍加载旧模块，**必须重启桌面版**（DSH 不热更插件代码，只热更配置）。
- **未做**：git commit/push、npm 发布、desktop 实机验收。

### 17.2 必做（按顺序，约 15 分钟）

1. **重启桌面版**：完全退出 DSH/ZCode Desktop 再打开。验收三条：
   - **A. 气泡消失**：普通回合不再出现 `[memory] 这轮工具执行…` 用户气泡。默认 `autoRemember:false`；即使 profile 显式开了，也只应出现折叠的 context 行（标签 `zcode-memory`）。
   - **B. 自动落盘**：在一个真实项目回合里说一条可复用事实（不要用“记住”二字），回合结束后 1–3 秒内检查对应项目目录：
     `C:\Users\Lenovo\.zcode\cli\memories\projects\<slug>-<hash16>\memory\`
     应新增一个 `.md`（frontmatter 含 `node_type: memory`、`originSessionId`、`type`），`MEMORY.md` 多一行。
   - **C. 抢跑不卡**：抽取进行中立刻发下一条消息，界面应马上开始新回合；上一轮事实会在下一回合补抽（可设 `ZCODE_MEMORY_DEBUG=1` 看 `extract aborted` / 下一轮 `extract ok`）。
2. **确认 profile 没显式开旧提示**：`D:\DeepSeek-DSH\profiles\{desktop,headless,dsh-tui}\cordis.patch.yml` 不应有 `autoRemember: true`；有就删掉或改成 `false`。
3. **跑一遍回归**（见 §17.4）。
4. **发布（可选）**：`git add -A && git commit -m "feat: v0.5 background memory extraction + context-row fix"`；push 走 §9 的代理路径；dsh-market 已收录，不需要为新版本改 YAML。

### 17.3 可选 P2（v0.6.0 已做前四项，见 §18）

| 任务 | 状态 | 说明 |
|---|---|---|
| 外部 Write/Edit 记忆文件补 `node_type`/`originSessionId` | ✅ v0.6 | `registerExternalStamping`：`tools/post-execute` 里只补缺失字段，锁内重读 + 原子写，不动正文/根外/MEMORY.md/symlink；工具失败不补；开关 `stampExternalWrites`（默认 true） |
| 纠正型 update（端口 8080→9090） | ✅ v0.6 | `parseExtraction` 支持 `op:"replace"`，仅精确目标、只用于「用户明确纠正」；update 仍然只合并不覆盖 |
| 抽取可观测性 | ✅ v0.6 | `<memoriesRoot>/_extract-state.json`（在根目录，不在任何 `memory/` 内，`walkMd` 扫不到），记录时间/结果/落盘数/连续失败/最近错误/跳过原因；`memory_status` 增加 `extract`，`/memory status` 也显示 |
| 索引保留链接 | ✅ v0.6 | `keepIndexLinks`（默认 false）。true 时索引行格式接近原生，代价约 +20–23% 索引 token；截断算法与外围注入段仍与原生不同，**不要写成“逐字符一致”** |
| 子代理隔离 | ✅ v0.6 | 审查发现：原来只跳过抽取，注入段与写工具仍可用 → 委派过程可能被写进项目记忆。现在 `origin=subagent` / `delegationDepth>0` 时注入段返回空、`memory_save/update/delete` 直接拒绝 |
| direct-write 判定收窄 | ✅ v0.6 | 去掉 bash/pwsh 与「文本里出现 MEMORY.md/记忆根」的兜底（`grep MEMORY.md` 会让整轮静默跳过抽取）；只认 write/edit/apply_patch 的显式路径 + apply_patch 的 Add/Update/Move 行 |
| 本回合事件保留 | ✅ v0.6 | `trimSessionLog` 先裁历史回合、再裁本回合（本回合超过 3×窗口才让步），避免工具密集回合的最早结果在生成快照前被裁掉而漏抽 |
| 子代理直写拦截 | ✅ v0.6 | 复查发现 `memory_reindex(dryRun:false)` 与直接 Write/Edit 仍是旁路：reindex execute 拒绝 subagent；`stampExternalWrites` 对 subagent 跳过；新增 `tools/pre-execute` 对 subagent 落到 memoriesRoot 的 write/edit/apply_patch 返回 deny（非记忆路径不动）。读工具未拦，README 标为「信息泄露面而非污染面」 |
| 字符预算窗口 | ✅ v0.6 | `runExtraction` 不再 `slice(-maxChars)`（会把本回合早期工具结果整段丢掉）：`buildTranscript` 先保证最新一条用户消息（≤30% 预算）、其余从最早未抽取开始填；`trimSessionLog` 的字符维度同样保留 3× 本回合缓冲 |
| 语义召回注入 | ❌ 不做 | **原生当前不可达**（`kV=scc(false)`），只有 ZCode 未来启用才值得做 |
| 内嵌 GUI / 设置页 | ❌ 不做 | 需要单独的 DSH client UI 插件；零依赖插件做不到 Schemastery 设置表单 |
| 外部写索引 | ❌ 不建议 | 容易与模型自己的索引行重复；交给 `memory_reindex` 自愈 |

### 17.4 测试与证据清单

```bash
node --check "D:/DeepSeek-Workspace/dsh-zcode-memory/index.js"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-e2e/wtest.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zcs-shmoke2.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-extract-test.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-extract-abort.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-standalone-test.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-index-warn.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/schema-check.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-p2-test.mjs"   # v0.6：链接开关/补戳/replace/可观测
```

真实 headless 复跑（隔离记忆根，不会污染真库）：

```bash
# 1) 建 sandbox patch（memoriesRoot 指向临时目录）
# 2) 在临时 cwd 里跑
cd "C:/Users/Lenovo/AppData/Local/Temp/zc-live-proj"
ZCODE_MEMORY_DEBUG=1 dsh --profile headless \
  --patch "C:/Users/Lenovo/AppData/Local/Temp/zc-live-patch.yml" \
  --json "项目约定：……（一条可复用事实）"
# 预期 stderr: llm finish stop → extract { writes: 1 } → extract applied → extract ok
# 预期 zc-live-mem/projects/<slug>-<hash>/memory/ 出现新 .md + MEMORY.md 行
```

### 17.5 新会话接手步骤

1. 先读本文件 §16–17（原生事实、v0.5 实现、审查修复、剩余 P2）；不要再重复调查 `zcode.cjs`，结论已在 §16.2。
2. 代码在 `D:\DeepSeek-Workspace\dsh-zcode-memory`，headless/dsh-tui 是 symlink；desktop 重启才加载。
3. 改动抽取相关逻辑时守住三条：
   - 启动必须在 `agent/status === "idle"` 的同步事件里 `runMaintenance`，不能在 `turn-stopping` 里 `whenIdle().then(...)`（headless 会退出）。
   - 用户新消息到达必须 abort 抽取（`agent/inbox/inserted`），且游标不能吞掉未抽取积压。
   - 自动写记忆只做精确目标匹配；update 只合并正文，不整段覆盖。
4. 测试/审查继续交给子代理，同一迭代复用 2–3 次，主会话只收结论（§6）。
5. 发布前先 `git diff > ..\dsh-zcode-memory-v0.5.patch` 存档；当前改动尚未提交。

### 17.6 成本配置速查

```yaml
- id: zcode-memory
  config:
    autoExtract: true              # false = 完全退回模型自己 memory_save
    autoExtractMinIntervalMs: 300000  # 0=每合格回合；300000=5 分钟合并一次
    autoExtractMaxChars: 12000     # 默认 24000
    autoExtractProvider: magpie
    autoExtractModel: apikeyfan/deepseek-flash-economy  # 按实际 profile 填
```

### 17.7 回滚

- 插件代码：v0.5 改动未提交，`git diff` 即完整补丁；回滚执行 `git checkout -- index.js README.md HANDOFF.md package.json`。
- desktop 接入：`D:\DeepSeek-DSH\profiles\desktop\package.json.bak-zcode-memory-20261205` 是接入前备份；恢复后 `pnpm install --ignore-scripts` 并重启。
- 记忆数据：插件只归档不硬删；误写可用 `memory_delete` 归档，或从 `_archive/` 取回。

### 17.8 独立运行（不装 ZCode）结论

插件最初的目标是“给 DSH 复刻 ZCode 同款记忆系统”，不是桥接两个 host；实现上也确实不依赖 ZCode 进程或二进制，只复用其 Markdown 协议与目录布局。

- **能独立跑**：读写、召回、自动抽取、`/memory` 命令、静态查看器全部由插件自己完成。用隔离的 `memoriesRoot` 做过真实 headless 验证（第一条记忆由自动抽取创建）。
- **刚修掉的自举缺口**：以前 `scopes()` 没有任何记忆目录时，注入段直接返回空，导致全新机器第一轮拿不到保存指引。现在即使目录不存在也会注入完整记忆指引 + 「当前还没有任何记忆」占位；第一次 `memory_save` / 自动抽取会自动创建目录和 `MEMORY.md`。`memory_recall/read` 的空库提示也改成了“首次保存会自动创建”。
- **目录命名**：默认仍用 `~/.zcode/cli/memories`（为了与现有 ZCode 数据共享）；没装 ZCode 时只是用它当 namespace。想纯 DSH，把 `memoriesRoot` 指到 `D:/DeepSeek-DSH/memories` 之类的目录即可，协议不变。
- **验证脚本**：`C:\Users\Lenovo\AppData\Local\Temp\zc-standalone-test.mjs`（空根目录 → 注入段非空且含保存指引 → recall 友好提示 → save 创建目录/索引 → 下次注入含新条目）全 PASS。
- **仍不是“完美独立”的地方**：内嵌 GUI/设置页、多轮工具子代理式抽取、语义召回注入、与 ZCode 同时安装时的跨进程写竞态；这些已在 §17.3 列出，均不阻塞独立使用。

## 18. 第六轮：P2 四项落地 + 双代理审查（v0.6.0，2026-12-05）

### 18.1 做了什么

§17.3 的四项可选项全部实现（`keepIndexLinks` / 外部写补戳 / `replace` / 抽取可观测性），另修掉审查发现的三个发布前必修项（子代理隔离、direct-write 判定、本回合事件保留）。详见 §17.3 的状态列。

### 18.2 两个并行审查代理的结论

- **代码审查**（P2 四项）：无 P0；3 个 P1 —— `stampFrontmatter` 只认裸 `metadata:` + 2 空格（flow/4 空格/列表会写出非法 YAML）、`findMemoryFileExact` 命中不唯一（同标题会改错文件）、`replace` 盲写（模型看不到旧正文、type 被重置、旧正文不归档）。
- **对齐度审查**（用户提供的 12 行对比表）：只有 3 行基本准确；第 7/8/9 行是把「上游没有实现」或「上游分支不可达」误判成缺口；第 4/5/10/11/12 行需改写。发布前必修：子代理仍被注入并可写入、direct-write 判定过宽、抽取窗口在 turn-stopping 前裁掉本回合早期事件、README 措辞过强。

### 18.3 修复清单

| 问题 | 修法 |
|---|---|
| 补戳会写坏非 block YAML | `stampFrontmatter` 重写：只处理「裸 `metadata:` + block 子项」；flow/内联/列表一律返回 null（不猜）；沿用子项缩进与文件 EOL；`null`/空串视为缺失并替换该行；正文以 `---` 开头的纯 Markdown 不再误判；非 UTF-8 / 带 BOM 文件跳过不重编码 |
| 同标题会改错文件 | `findMemoryFilesExact` 返回全部命中；update/create 只在唯一时动手；`replace` 只认 slug（`slugOnly`） |
| replace 盲写 | 新增 `rewriteReplacement`：拿到唯一目标后补一次聚焦 `ctx.llm` 调用（附旧正文，要求完整新正文）；类型缺失沿用旧 type；写前归档旧文件到 `_archive/`；二次调用失败就跳过（保留旧记忆） |
| subagent 被注入/可写 | `isSubagentSession`：注入段返回空；`memory_save/update/delete` 直接拒绝 |
| direct-write 误判 | 只认 write/edit/apply_patch 显式路径 + apply_patch 的 Add/Update/Move 行；去掉 bash/pwsh 与文本兜底 |
| 本回合事件被裁 | `trimSessionLog` 先裁历史回合，本回合超过 3× 窗口才让步 |
| op 大小写/未知值 | `op` trim+lowercase；未知 op 丢弃，不回退 create |
| 状态陈旧 / 展示不全 | abort/failure 清零 `writes/written` 并清 skip；`memory_status` 同时展示 outcome + skip + 连续失败 + 最近错误 + `lastCwd` |
| 补戳路径/锁域 | 展开 `~`；优先用工具返回的规范路径（apply_patch 只认 `status=completed`）；锁用含 `MEMORY.md` 的 scope 目录；补戳前检查 `exec.signal` |

### 18.4 验证

- 新增 `C:\Users\Lenovo\AppData\Local\Temp\zc-p2-test.mjs`：**62/62 PASS**（主要覆盖上表各项 + 用真实 YAML 解析器验证补戳输出合法 + replace 的 abort/归档失败/独立 system + 子代理直写 `MEMORY.md`/`Move to`/`ask` 拦截 + `writeEnabled=false` 下 reindex 降级 dry-run + 30 条短/长结果的窗口预算）。
- 全量回归：`wtest` 17/17、`smoke` 24/24、`extract` 全过、`abort` 3 项、`index-warn` 4 项、`schema-check` 8 工具 ALL PASS、`standalone` 9 项、`eval-recall` 正常 7/8·8/8、`reindex-test`（含 `writeEnabled=false` 降级 dry-run）/ `mr-test` 通过。
- 真实 headless 冒烟（隔离记忆根）：模型用 `write` 直写记忆文件 → `[zcode-memory] stamped external memory writes`，回读 frontmatter 含 `node_type` + `originSessionId`；该轮抽取正确跳过并记录 `lastSkipReason: direct-write`。
- 桌面版实测（v0.5 代码，02:35 重启后）：普通回合无 `[memory]` 用户气泡；一条可复用事实在回合结束 2 秒后由后台抽取写盘（该轮无 `memory_*` 调用）。

### 18.5 仍未做（已知、不阻塞）

- 语义召回分支（原生不可达）、内嵌 GUI/设置页、外部写索引自动补行（不建议）。
- 抽取窗口仍是「最早未抽取优先取一窗」；单回合工具事件超过 3× 窗口时仍会丢最早部分。
- 抽取游标不落盘：重启前未抽取的积压不会补抽（原生同样是进程内游标）。
- `workspaceIdentity` 场景的目录命名可能不同（取决于 DSH 是否暴露 identity）。
- **子代理隔离的边界**：`memory_*`、`memory_reindex`、`write/edit/apply_patch`（含 `MEMORY.md` 与 `Move to`）已在插件层拒绝；`bash`/`pwsh` 重定向、`run_code` 无法可靠解析，读类工具也未拦。要强隔离应走 DSH 沙箱/fs 策略层，README 已如实标注，不要写成「完全隔离」。

## 19. 第七轮：P2 11 项落地（v0.7.0，2026-12-05）

`HANDOFF-P2-v0.7.md` 里的 11 项全部实现，`package.json` 升 0.7.0（协议不变）。

### 19.1 修了什么

| 项 | 修法 |
|---|---|
| M10 静默丢弃未抽取 backlog | `trimSessionLog` 删除事件前记账：`seq > cursorSeq` 时 `droppedUnextracted++`、`droppedThroughSeq = max(...)`；状态文件与 `memory_status`/`/memory status` 展示「已丢弃 N 条未抽取」。不靠「阻止游标」修（事件已删，阻止只会死循环） |
| M9 抽取 prompt 预算 | `autoExtractMaxChars` 改为**整个 user prompt** 的预算：manifest、`EXTRACT_SYSTEM`、固定尾句、包装行先扣，剩余才是对话预算；最新用户保底改 `min(1200, max(80, 30%))`；省略说明行长度预先扣除，措辞改为「按预算省略了部分对话内容（工具输出/助手说明）」 |
| M4 静默重编码 | `memory_save/update/delete`、抽取的 update/replace/create、`memory_reindex` 写前用 `readUtf8Strict`：GBK/BOM 一律拒绝改写并说明「请先转码」；`upsertIndexLine`/`removeIndexLine`/`dedupeIndexLines` 按原文件 EOL 输出，CRLF 不再归一为 LF；replace 归档改 `readFileSync→writeFileSync` 原始字节；reindex 跳过非 UTF-8 目录并在结果 `skipped` 里标注 |
| M5 路径大小写 | 新增 `pathKey()`：win32 `toLowerCase`、POSIX 保留原大小写；只用于 `isMemoryWriteCall` / `memoryWritePaths`（`normalizeCwd`/`projectHash` 不动，那是协议） |
| M14 replace 超长 | 旧正文 > 12000 字符时 `w.skip = "replace target too long"`，不调用、不覆盖 |
| M17 WARNING 字符数 | 字符数改在 `stripMdLinks` 之后取、行截断后再重算（行数判断仍用原始行数），不再高估约 20% |
| M19 绝对目录 | 注入段追加「项目记忆目录：<abs>」「全局记忆目录：<abs>」（只列存在的 scope，随 cwd 固定、前缀稳定） |
| M1/M2/M3/M12 可观测性 | 跳过落盘已节流（60s 同因一次）；status 显示 `lastCwd`；时间戳存 ISO、展示转 `localDate`；连续 3 次失败先写 `lastPoison {throughSeq,error,at}` 再清零；每条 write 的 `skip` 存进 `lastWrites`（≤4 条）并在 status 摘要 |
| M16 manifest 配额 | 项目记忆全量优先（各自按 mtime），剩余额度给全局，总数仍 80 |
| M26 `metadata:#` | `stampFrontmatter` 的 metadata 行要求冒号后有空白（`(?=[ \t]|$)`），子项 key 同样；`metadata:#x`/`  type:x` 整文件跳过 |
| M7 `_archive` 加固 | 新增 `safeArchiveDir()`：`_archive` 是 symlink/非目录时替换与删除都拒绝，避免写到记忆根外 |

### 19.2 验证

- `zc-p2-test.mjs` 从 62 项扩到 **96/96 PASS**：新增 M10 记账（10 回合 200→记账 6 条）、M9 prompt 总长（400 字符上限）、M9b 大 manifest 降保底 200、M4（GBK 拒写+字节不变 / CRLF 保留 / reindex 跳过 GBK）、M5（Windows 大小写仍拦截）、M14 skip 可见且不覆盖、M17 两种 `keepIndexLinks` 下的 WARNING 字符数、M19 两个绝对目录、M1 节流（同因 60s 一次落盘）、M2/M3（cwd + 本地日期）、M12 毒丸、M16（100 全局 + 5 项目全在）、M26 两种非法形状、M7 junction 加固。
- 全量回归：`wtest` 17/17、`smoke` 24/24、`extract`/`abort` 全 true、`index-warn` 4 true、`schema-check` 8 工具 ALL PASS、`standalone` 9 true、`reindex-test`（含 `writeEnabled=false` 降级）、`mr-test`、`eval-recall` 7/8·8/8 全部正常。
- 桌面版仍需重启（restart-button ↻）才加载新代码。

### 19.3 与 v0.6.0 的剩余差距（做完这 11 项后仍存在）

- 抽取不是 5 轮工具型 Memory Agent（单次 JSON、最多 2 条、无 forget）；
- 抽取游标不落盘；
- 无 `workspaceIdentity` 目录定位；
- 索引/注入的渲染与 WARNING 措辞非逐字符一致；
- 未实现 `user/project/local` persistent agent memory；
- 无法与 ZCode 跨进程共享锁。

核心文件协议（索引常驻 → 点名读取 → 按需保存）已对齐。


## 20. 第八轮：剩余差距清零 + 审查 P1/P2（v0.8.0，2026-12-05）

§19.3 的 6 项「剩余差距」全部落地，同时修掉 v0.7 审查代理给出的 1 个 P1 与主要 P2。
关键依据不是猜：本轮直接读了本机 `D:\zcode
esources\glm\zcode.cjs` 的原生实现。

### 20.1 六项差距

| 项 | 实现 |
|---|---|
| 原生渲染逐字符 | 复刻 `formatProjectMemoryIndexContent`/`formatMemoryIndexContent`：去 frontmatter 与**顶层** HTML 注释（围栏内保留）、200 行 / 25,000 字符、`formatBytes`（把字符当字节）、截断行 80 字符预览，WARNING 原文逐字符一致；索引块用原生 `Contents of <path> (user's auto-memory, persists across conversations):`。新增 `promptStyle`（默认 `native`；`plugin` 保留旧中文注入） |
| 5 轮工具型 Memory Agent + forget | 新增 `runMemoryAgent`：每轮只收一个 JSON，本地执行 `list/search/read/forget` 并回灌结果；最终 writes 支持 `create/update/replace/forget`，`autoExtractMaxWrites` 默认 5；`autoExtractToolAgent:false` 保留单次 JSON |
| 抽取游标落盘 | `_extract-state.json.cursorBySession[sessionId] = { seq, createdAt }`；只有 `createdAt` 相同才采用，避免 id 重用/seq 重开时整段跳过 |
| workspaceIdentity | 新增配置；哈希源 = `identity.trim() || 路径`，slug 固定 `project`（与 `resolveProjectMemoryRoot` 一致）；DSH 会话头不暴露该字段，只能按 profile 配置 |
| persistent agent memory | 新增 `agentMemoryEnabled/Scope/Name/StorageRoot`：注入原生 `# Persistent Agent Memory` 全文 + scope 提示 + `## MEMORY.md`；目录规则 `storageRoot/agent-memory/<key>`、`<cwd>/.zcode/agent-memory[-local]/<key>`；按 `agentPreset`/`agentMemoryName` 匹配 |
| 跨进程锁 | 已核实 **ZCode 原生没有记忆锁**（`zcode.cjs` 只有 Write/Edit 直写 + 原子写，无 lock 文件），共享锁无法单向实现；改为目录锁（跨 DSH 进程）+ 改写前乐观并发检查（内容与读取时不一致即放弃），README/限制如实声明 |

### 20.2 审查 P1/P2 修复

- **P1**：`buildTranscript` 旧版只强制保留最新一条用户消息，预算不足的旧用户消息会被静默跳过而游标照常前进 → 现在**所有用户消息都保留**，超预算按条平分额度并显式截断（`…（用户消息已截断）`），说明行同步改写。
- P2：manifest 增加硬预算（超限截断，不再靠 200 字符地板兜底）；WARNING 字符数改用实际注入的 `piece.length`（行裁剪+预算裁剪都覆盖）；reindex 的 UTF-8 检查移进锁内/`analyze()`；毒丸推进游标前把区间内未抽取事件计入 `droppedUnextracted`；抽取 manifest 改用 `strictProjectPool`（排除 fallbackCwd 只读项目）；`memory_read/recall` 每条结果都带 `文件：<绝对路径>`；`collect`/`dedupeIndexLines`/`isIndexPath` 统一用 `pathKey`；失败/跳过/abort 清 `lastWrites`，成功清 `lastPoison`；`safeArchiveDir` 创建后复查、归档文件用 `openSync("wx")` 防 symlink 跟随；`readUtf8Strict` 拒绝含 NUL 的无 BOM UTF-16；`detectEol` 改多数投票；save/update/delete/抽取的两文件写失败时回滚（删除新文件/恢复旧字节/rename 回退）。

### 20.3 验证

- `zc-p2-test.mjs` 96 → **118/118 PASS**（新增 22 项，覆盖六项差距 + P1 与 UTF-16）。
- 全量回归：`wtest`、`smoke`（原生链接/plugin 预算两套）、`extract`、`abort`、`index-warn`、`schema-check`、`standalone`（原生空库自举）、`reindex-test`、`mr-test`、`eval-recall` 全过。
- 行为变化：默认注入由中文改为原生英文 `# Memory` + 原生索引块；`keepIndexLinks` 默认 true；`indexBudgetChars/indexMaxLines` 只在 `promptStyle=plugin` 生效。README 已写明。

### 20.4 第二轮审查（v0.8.1，2026-12-05）

对 v0.8.0 的复查发现 6 个 P1，全部修复：

1. **最终 writes 的 forget 被丢弃**：`parseExtraction` 对 `op` 非 forget 才要求 body；补用例（N4 最终 writes 含无 body 的 forget）。
2. **replace 精修失败仍推进游标**：取消「一回合只精修 1 条」的静默 skip；精修异常/空正文向上抛，整次抽取按 failed 处理（保留游标、走既有重试/毒丸），N10 验证目标不被半截覆盖。
3. **forget 提前生效 + 无总时限**：工具改为两阶段（只确认目标，最终 writes 才归档），最后不执行工具、加跨轮总 deadline（`autoExtractTimeoutMs × 2`，至少 30s）、scratch 上限 12k。
4. **原生 Memory 段的写目标可能指向只读目录**：改用 `projectWriteDirPath`（只算路径、不建目录），fallbackCwd 不再作为写目标；**同时修掉一个回归**：v0.8.0 在 prompt 构建里 mkdir 会让新工作区第一轮就生成空项目目录，导致 fallbackCwd 下一轮失效。
5. **`writeEnabled=false` 被 native 提示绕过**：native 段换只读版；pre-execute 对主代理/子代理直写 `memoriesRoot` 与 agent-memory 一律拒绝。
6. **游标状态被 undefined 擦除 / id 回退**：`cursorBySession` 只在有 map 时写入、`id ?? sessionId`、`createdAt` 支持 ISO；状态文件读失败时放弃写入。

其余 P2：`previewOmittedLine` 去掉尾部孤立高位代理；HTML 注释扫描改为逐行状态机（支持 3+ 反引号、未闭合围栏、纯注释行不留空行）；`memory_delete` 改 `wx` 归档+删除原文件；`writeInfo` 条数跟随 `autoExtractMaxWrites`；agent-memory 注入要求显式 name/非 standard preset、只读模式不注入、占位符改用函数替换（路径含 `$&` 也不出错）；原生 agent memory 文案补 “link to”。

验证：`zc-p2-test.mjs` 118 → **128/128 PASS**（新增 N8 只读拦截、N9 fallback 非写目标/不预建目录、N10 精修失败不推进、N11 四反引号/空行/代理边界）；其余 10 个脚本全过。版本 0.8.1。

## 21. 第九轮：第三轮审查（四子代理分面）与 v0.9.0 修复（2026-12-05）

四个子代理并行对照 `D:\zcode\resources\glm\zcode.cjs` 审查四个面（注入渲染 / 抽取链路 / 工具命令 / 存储安全），共 60+ 条，去重后约 35 条真差距。本轮修掉其中 P1 与高价值 P2：

### 21.1 已修

| 差距 | 修复 |
|---|---|
| 索引写入无乐观并发，外部 ZCode 追加会被整文件覆盖（P1） | 新增 `writeIndexGuarded(file, mutate)`：写前重读比对，冲突则基于最新内容重跑 mutate（最多 3 次）；save/update/delete/抽取全部改走它 |
| `memory_update` 用 `renderMemory` 整份重写：丢未知 frontmatter 键、`name` 被改成文件名（P1） | 新增 `updateMemoryText`：只 patch 指定字段，保留 `tags/created/自定义` 与 `name`；抽取 update 分支同样改用它 |
| 未闭合 `<!--` 注释吞掉其后全部索引（P1） | `stripTopLevelHtmlComments` 改为向后找 `-->`，找不到就原样保留剩余内容；围栏只认 0-3 空格缩进、闭合要求整行 |
| 抽取失败/abort 后 pending 丢失，此后再无回合就永久漏抽（P1） | `inbox/inserted` 不再清空 pending；abort/失败（未毒丸）时 `st.pending ??= snapshot`，`finally` 在 idle 时自动重跑 |
| 抽取中完成的回合被 `if (st.extracting) return` 丢弃（P1） | turn-stopping 不再因 extracting 早退，新快照覆盖 pending，本次 run 结束后续跑 |
| 输出不可解析被当成「无需保存」并推进游标（P2，按 P1 处理） | `parseExtraction(..., {strict:true})` 非 agent 分支抛错；agent 5 轮全无合法 step 也抛错 |
| 默认注入 global（原生无 global 层） | `injectGlobal` 默认 false；native 渲染只取 project scope |
| `_archive` 留在 memory/ 内，ZCode 抽取会把已删记忆当活记忆 | 归档目录改到 `<project>/_archive`（与 memory/ 平级）。旧位置 `memory/_archive` 不再读取（归档本就没有恢复功能，存量文件留在磁盘但不计入） |
| `normalizeCwd` 不 resolve（`.`/`..`/相对/UNC 与原生哈希不一致） | 先 `resolve()` 再小写/反斜杠；UNC 根保留 |
| `atomicWrite` 跟随 symlink、无 fsync | 目标 symlink 直接拒绝；临时文件 `wx`；写后 `fsyncSync` |
| UTF-16 记忆被按 GBK 解成乱码注入 | `readText` 识别 UTF-16 BOM / 首字节 0x00 / 含 NUL → 返回空（当不可读），GBK 回退保留 |
| manifest 只给 80 条、无 mtime | 上限 200，行内带本地日期；`extractToolList` 同步 |
| 多条同名记忆静默取第一条 | update/delete 先 `findMemoryFilesExact`，>1 返回候选 rel 列表 |
| 索引匹配不容忍 `\` / `./` | `indexRelRe` 统一；空索引不再写 `# Memory Index` 标题 |
| DSH 不注入日期，写记忆无法换算「今天」 | 新增独立 `current-date` section（`Today's date is YYYY-MM-DD.`），配置 `injectDate` 默认 true |
| forget 提示与实现矛盾 | AGENT_SYSTEM 改为「工具只确认，最终 writes 必须包含 forget」 |

### 21.2 未修（及原因）

- **索引走 meta_user / instruction-file 通道**：DSH 只提供 `systemPrompt.section` 与 `systemPrompt.context`，没有 Request User Context 附件通道；v0.10 起默认走 `context`（user 侧快照），仍不是同一个 instruction-file 注入点。
- **真工具代理（Read/Grep/Glob/Write/Edit 并行、边查边写）**：~~`ctx.llm.stream` 没有暴露 tool-calling 消息循环~~ **v0.10 已推翻**：`GenerateOptions.tools` + `block-end(tool-call)` + `ctx.tools.execute` 实测可用，已改为真 tool-calling（只读 `memory_list/recall/read`；写仍走最终 JSON）。
- **抽取输入用 durable runtime entries 全量历史**：DSH 公开 API 没有 `borrowReadOnlyRuntimeEntries`；用插件事件缓冲 + 24 条/24k 预算。
- **prompt caching / 动态 maxTokens**：`ctx.llm.stream` 未暴露 cacheControl，按保守 8000 输出。
- **YAML 解析（flow map、块标量）**：零依赖硬约束，保持逐行正则；已知不支持 `metadata: {type: x}`。
- **硬删除**：归档是插件策略（可恢复），文案已如实描述为归档；原生 rm 白名单不采用。
- **中文 slug / 中文词数阈值**：有意偏离，中文场景更好用（README 已注明）。
- **语义召回**：原生本构建 `semantic-recall` 运行时不可达，不追。

### 21.3 测试

新增仓库内 `tests/`（四个 mock-ctx 脚本，`npm test`）：`smoke` 注册、`func` 读写与边界、`extract` 抽取全链路、`extract-retry` 失败自动重跑。本轮修复全部有对应用例。


### 21.4 v0.9.1：复核轮（三代理）修掉的 9 个问题

对 v0.9.0 做独立复核（逐条正确性 / 对抗新风险 / 边界实测），确认修好 8 项、部分 6 项，并修掉：

| 问题 | 级别 | 修法 |
|---|---|---|
| `updateMemoryText` 缺 `name`/`description` 时 `metaStart` 下标失效，写出非法 YAML（`originSessionId` 挂到顶层） | P1 | 重写：先算 metadata 块范围并完成插入，再处理顶层行；flow `metadata: {type: user}` 就地展开成块式，避免重复键 |
| abort 路径无重试上限 + finally 立即重跑，实测可紧循环饿死事件循环 | P1 | `abortRetries` 上限 2；失败/abort 用 `nextRetryAt` 退避（5s→10s→20s）；finally 只在到期后 `setTimeout` 重跑（unref） |
| `injectGlobal=false` 时 `scope:"global"` 仍可写，但读侧永远看不到 | P1 | `resolveWriteDir` 直接拒绝并提示 |
| 索引里 `./x.md` / `.\x.md` 匹配不上，update 产生重复索引行 | P1 | `indexRelRe` 加可选前缀段 |
| `writeIndexGuarded` 3 次冲突后的第 4 次写无校验 | P2 | 改为抛错（save 回滚、update/delete 提示重试） |
| pending 存了按旧游标切好的 items，重跑会把已抽回合再送一遍 | P2 | `extractWindowFor` 共用，`startPending` 按当前 `cursorSeq` 重新切窗 |
| 合法 JSON 但 writes 全废 / agent 只调工具不给最终 writes 仍按 empty 推进游标 | P2 | strict 下抛错；agent 轮数耗尽无最终 writes 也抛错 |
| UNC 根分支是死代码，哈希与原生不一致 | P2 | 正则容忍尾反斜杠并原样返回 |
| `promptStyle=plugin` 时日期注入两次 | P3 | current-date section 在 plugin 风格返回空 |
| update/delete 同名条目永远不可操作 | P3 | 新增 `rel` 参数精确指定 |
| `_archive` 旧位置兼容说明与实际不符 | P3 | 文档改为"不再读取" |
| 多行/块标量 `description`（`>` / `|`）替换后残留续行，frontmatter 变非法 YAML | P2 | `updateMemoryText` 收集 edits，替换时吞掉后续缩进续行（倒序 splice） |
| 未提交修复的 flow 展开按 `split(",")` 硬切，`tags: [a, b]` 被切成半截 | P2 | `splitFlowPairs`：尊重引号与 `[]/{}` 嵌套的顶层逗号切分 |
| 未提交修复的 `indexRelRe` 前缀 `\.{0,2}` 过宽，`../x.md`、`/x.md` 被误当同一条删掉 | P2 | 收窄为只允许一个 `./` 或 `.\` |
| 毒丸在 15s 内 3 连败后推进游标、永久丢弃区间 | P2 | 毒丸只暂停自动重试，**不推进游标、不记 dropped**；下一回合重新切窗再试 |
| 大小写不敏感 FS 上 `Foo.md` 被 `direct + walk` 算成两条，update/delete 误报歧义 | P3 | `findMemoryFilesExact` 用 `pathKey(resolve())` 去重 |
| `atomicWrite` 的 `writeSync` 不检查短写，临时文件被截断后 rename 仍成功 | P3 | 循环写满再 `fsync`；`fd` 显式关闭后才 rename |
| `memory_save` 索引瞬时被占用（EBUSY/EACCES）时删掉刚写的正文 | P3 | 只有编码不可改写才回滚正文；瞬时错误保留正文，下次 reindex 补行 |


新增测试：`tests/func.mjs` 追加 flow 列表 / 多行 description 两组，`tests/abort-loop.mjs`（预置 aborted signal 断言事件循环存活、重试 ≤2 次）、func 增加缺 name/flow metadata、`./x.md` 索引、global 拒绝三组。`npm test` 五套全过。

---

## 22. 第十轮：NEXT-v0.10 五项落地（v0.10.0，2026-12-05）

基线 v0.9.1（HEAD c3e7980）→ 本轮按 `NEXT-v0.10.md` 做完 N1/N2/N3/N4/N5，`npm test` 七套全过，并在真实 DSH headless 上逐项实测。

### 22.1 DSH API 事实（本轮实测确认，可当文档用）

| 事实 | 证据 |
|---|---|
| `systemPrompt.context()` 存在：动态 user 快照，`snapshot` 形式，只在 `deepEqual` 变化时追加；每次 attempt 前 `refreshContext` 重算 `text()` | `dsh-system-prompt/lib/index.js`（`renderContextSections`、`refreshContext`）；`dsh-agent-loop/lib/index.js` 的 `RuntimeContextProjection.project()` |
| `required:true` 的 context 在 profile 关闭 optional runtime context 时仍保留 | `system-prompt/lib/index.js` 的 `runtimeContextSuppressed` 过滤 |
| 空文本 context 会被 `renderContextSections` 丢弃（不会产生空快照） | 同上 |
| `dsh-time-context` 在 `standard` preset 里启用：每回合至少一条 `Time sampled while preparing turn N, step M: <ISO+offset>[Zone]`，默认 10 分钟刷新 | `dsh-web-app/presets/standard.patch.yml`；`dsh-time-context/src/index.ts` |
| `ctx.tools.schemas(agent)` 取当前可见 schema；`ctx.tools.execute({calls,signal,agent})` 不传 `log` 就不写会话事件 | `dsh-tools/lib/types/index.d.ts`、`executor.d.ts` |
| `isConcurrencySafe(args)` 只有同步返回 `true` 才允许并行；省略即排他 | `dsh-tools/lib/types/contracts.d.ts` |
| `sandboxPolicy.registerWritableRoot(session, dir)`：runtime-only，resume/fork 后要重注册；目录必须存在且非 symlink；read-only 模式不生效；Windows 只有 harness 文件工具遵守 | `dsh-sandbox-policy/lib/index.js:204` |
| **插件 apply 时 `ctx.get("sandboxPolicy")` 可能为 undefined**（headless 启动顺序）→ 必须在事件里按需取 | 本轮实测：workspace-write 下直写被拒，改为 `agent/created`/`agent/status` 内取服务后立即成功 |
| DeepSeek 适配器要求 tool_use 紧跟 tool_result，且历史末尾不能悬挂；连续同 wire-role 消息会合并 | `dsh-llm-deepseek/lib/index.js` serialize 尾部校验 |

### 22.2 本轮改动

| 项 | 改动 |
|---|---|
| N4 | `injectDate` 默认 `false`（time-context 已注入日期）；`true` 仍可补段；`promptStyle=plugin` 不变 |
| N3 | 新增 `registerSandboxGrants`：每个会话授予 `memoriesRoot` 写权限（`agent/created` + `agent/status` 懒取服务，`agent/disposed` 释放）；`memory_recall/read/list/status` 标 `isConcurrencySafe:()=>true`（写工具保持排他） |
| N2 | 新增 `promptChannel: "context"|"system"`（默认 context）：索引与日期改注册到 `systemPrompt.context`（order 155/150、`required`、`interpolate:false`），无 `context()` 自动回退 section；`text()` 加 200ms memo（key = cwd + 各 MEMORY.md mtime/size + 开关） |
| N1 | `memory_save` 新索引行走 `O_APPEND`（`appendIndexLineIfAbsent`），同名行已存在才回退 `writeIndexGuarded`；symlink 与 UTF-8 守卫保留 |
| N5 | 新增 `runMemoryToolAgent`：`ctx.llm.stream` 带 `tools`（只读 `memory_list/recall/read`），`block-end(tool-call)` → `ctx.tools.execute` → tool 消息回灌；同参数短路、白名单外调用补错误 result、每轮 ≤6 调用、最后一轮不声明 tools；最终 JSON 仍走 `parseExtraction` + `applyExtraction`。`autoExtractNativeTools`（默认 true）控制；不可用自动退回旧 JSON 多轮 |
| 测试 | 新增 `tests/append-race.mjs`（两进程追加竞态）、`tests/native-tools.mjs`（工具白名单/去重/回灌/末轮无 tools/落盘+游标）；`smoke` 增加 context 通道与并发标注断言 |

### 22.3 实测（真实 headless，隔离 memoriesRoot + `--patch`）

- `prompt channel context current-date` / `zcode-memory`：N2 生效。
- 抽取：`extract native tools memory_recall,memory_read,memory_list` → `extract tools 1 memory_list fresh=1` → `extract tools 2 memory_read fresh=1` → `extract {writes:1, head:'replace'}` → `extract applied`：N5 全链路真实跑通。
- 沙箱：`DSH_PERMISSION_MODE=workspace-write` 下未授权时 Write 直写记忆根报 `[sandbox: file access denied under workspace-write mode]`；修完懒取服务后日志出现 `sandbox grant <session> <dir>`，同一写操作成功。
- 追加竞态：旧版同测试 265 外部行存活 248（丢 17），新版 261/261 全存活、200 次 save 无失败无重复。

### 22.4 已知边界（本轮新增）

- `memory_update/delete/抽取` 仍整文件重写索引：guard 把窗口压小，跨进程同时改写同一行时后写者可能覆盖（原生 ZCode 无锁，同样存在）。
- 抽取路由不支持原生 tools 时需手动 `autoExtractNativeTools:false`；插件不会自动探测工具能力。
- `registerWritableRoot` 的授权是 runtime-only：桌面版 resume/fork 走 `agent/created` 重注册；**只 reload 配置不重启进程不会重跑 apply**，行为同其他插件。

---

## 23. v0.10.0 → v0.10.1：三方独立审查与修复（2026-12-05）

审查对象 `00ba1b6`，三个内置代理并行、各自在仓库外跑探针：

| 代理 | 关注面 | 结论 |
|---|---|---|
| 逐条正确性 | 对着 NEXT/README 核对 N1–N5 | 12 条（4 条 P2，其余 P3）；N1/N2/N3/N5 主路径与 DSH API 事实全部核对通过 |
| 对抗新风险 | 找本轮引入的新坑 | 10 条（1 条 P1、5 条 P2）；P1 是「批量 `tools.execute` 需要 dsh ≥0.2.2-rc.3，而 engines 声明更老」 |
| 边界实测 | 仓库外构造 11 组实验 | 10 组 PASS，1 组 FAIL（同轮重复 callId 错配）；另静态推断 symlink 拒绝会遗留正文 |

### 23.1 修掉的 12 项

| 问题 | 级别 | 修法 |
|---|---|---|
| 同轮重复 `callId`：assistant 重复 tool_use、结果按 id 互相覆盖 | P2（实测 FAIL） | 按出现顺序改写唯一 id（`~round-i`），跳过的调用补 `isError` 结果 |
| MEMORY.md 是 symlink 时索引被拒但正文遗留孤儿 | P2 | 永久失败（UTF-8/symlink/ENOENT）统一回滚正文 |
| 授权不看 `enabled`/`writeEnabled`：关插件/只读配置下仍扩大沙箱 | P2 | grant 前检查开关，关闭即 dispose；`agent/status` 兼作撤权点 |
| 运行时改 `memoriesRoot` 不重授：旧会话永远写旧根 | P2 | Map 存 `{dir, dispose}`，目录变化撤旧授新 |
| 插件重载后旧 writable root 泄漏 | P2 | `ctx.effect` 注册卸载清理，撤销本插件持有的全部授权 |
| memo key 缺 `agentPreset`：同 cwd 两个 preset 会话 200ms 内串 15KB agent memory 段 | P2（实测复现） | key 补 agentPreset 及所有影响文本的配置项；空 key 不缓存 |
| 工具回灌不受预算：5 轮 × 6 read 可到 60k 字符 | P2（实测 60114） | 新增 `autoExtractToolChars`（默认 12000，跨轮累计，单条仍 ≤2500） |
| 无 cwd 仍注入 2KB 并指向 `process.cwd()` | P3 | `text()` 在无 cwd 时返回空（NEXT N2 验收要求） |
| 末轮解析失败 `continue` 结束循环、报成 “exhausted”；末轮仍执行工具 | P3 | 末轮直接抛解析错误；末轮不执行工具，先尝试文本里的 writes |
| 单轮 >6 调用被静默丢弃（模型看不到自己多要的结果） | P3 | 保留全部调用并标「超过 6 个，本次跳过」，两端仍配对 |
| 旧版 DSH 单调用 `execute`：每回合白打一轮工具请求 | P1 | 探测 `batch.results` 形状，命中一次即永久退回 JSON 动作模式；`engines.dsh` 提到 `>=0.2.2-rc.3` |
| append 无 fsync、lstat 与 open 之间可被换 symlink | P3 | 改 fd 写入：`O_APPEND|O_CREAT|O_NOFOLLOW`（POSIX）+ fsync + 短写循环 |

### 23.2 文档修正

- README：context 快照是**追加**不是替换（旧快照留在历史，token 只增）；O_APPEND 只防追加型写者，整文件 `Write/Edit` 仍可能丢行（reindex 收敛）；写授权范围是整根；`injectDate` 升级注意；运行时 tools 失败不自动降级；轮数 2–8。
- NEXT-v0.10.md：补状态行与口径校正（order 155、injectDate false、测试套数）。

### 23.3 保留为已知边界

- `memory_update/delete/抽取` 整文件重写索引的跨进程窗口（原生无锁，同样存在）。
- 授权到整个 `memoriesRoot`（协议跨项目/global），不是最小权限到当前项目。
- 路由接受 tools 但运行时持续失败时不自动降级（避免把瞬时故障误判为不支持），靠 `autoExtractNativeTools:false`。
- runtime context 快照追加语义：索引每次变动都会再进一份完整快照（system 前缀缓存仍稳）。

### 23.4 测试

新增 `context-memo`（同 cwd 不同 preset 不串、跨 cwd、子代理）、`sandbox-grants`（一次注册/换根/关闭撤权/卸载清理/服务缺失）、`native-tools-edge`（重复 id/partial/抛错/无 block/abort/8→6/旧版回退）、`save-append-edges`（无换行/CRLF/GBK/BOM/symlink/同名 upsert）。`npm test` 十一套全过；`context-memo` 与 `sandbox-grants` 对 `00ba1b6` 均能复现失败（2 条 / 6 条断言），修复后全过。

---

## 24. 第十一轮：NEXT-v0.11 五项落地（v0.11.0，2026-12-05）

基线 `5b2be0d` / 0.10.1。范围按用户确认的 P0+P1：A、B 提示词级对齐，C、D、E 集成/边界补齐。

### 24.1 改动

| 项 | 改动 | 关键位置 |
|---|---|---|
| A | 逐字符复刻原生 `# Memory, notes and feedback`（`NATIVE_MEMORY_NOTES`），在 Memory 段之后、索引块之前注入；`writeEnabled=false` 不注入；`promptStyle=plugin` 不重复（已有中文等价） | `NATIVE_MEMORY_NOTES`、`buildNativeMemorySection` |
| B | `EXTRACT_MEMORY_RULES`（类型 + `<when_to_save>` + body_structure + 不要存 + frontmatter 模板，去掉 Write/mkdir 机制描述，换成「只能交最终 writes JSON」）+ `NATIVE_MEMORY_NOTES` + 工具段 + `EXTRACT_JSON_RULES`（固定末尾）。`buildExtractSystem(cfg)` 一次构造，native/legacy/单 JSON 三条路径共用；`runExtraction` 用实测长度 + 200 预留做 systemLen 预算 | `EXTRACT_MEMORY_RULES`、`buildExtractSystem`、`runMemoryToolAgent`/`runMemoryAgent`/`runExtraction` |
| C | `registerSandboxGrants` 多目录：`memoriesRoot` + （开启 agent memory 时）对应 scope 根。user → `<agentMemoryStorageRoot>/agent-memory/<agent>`；project/local → `session.header.cwd/.zcode/agent-memory[-local]/<agent>`（核对过原生 `jgc` 用 workspaceRoot，而 DSH 的 workspaceRoot 即 calling session 的 immutable cwd）。Map 改 `{key, dirs, dispose:[fn]}`，换根/换 scope/关开关/卸载逐个撤权。`ctx.tools.schemas(agent)` 无 Write/Edit 时，agent memory 段改注入只读说明 | `registerSandboxGrants`、`agentHasWriteTools`、`buildAgentMemorySection` |
| D | 默认窗口 24→48；`buildTranscript` 改为尾部优先：最新用户消息 → 其后内容（从最新往回）→ 旧用户消息 → 中段（最早优先）；单条非用户消息先按 2k 截断；省略说明行仍在预算内。`extractWindowFor` 的连续性/3× 扩展不变 | `DEFAULTS.autoExtractMaxMessages`、`buildTranscript` |
| E | 复刻 `T5a`/`x5a`/`k5a` 新增 `isSafeMemoryPath`/`sensitiveMemorySegment`/`normalizeSensitiveSegment`。接入：`memory_update/delete` 的 `rel`（含绝对路径/`..`）、`findMemoryFilesExact`（防部分匹配命中）、抽取 create/update/forget、`memory_save` slug、`stampExternalWrites`（不补戳）、`registerSubagentGuard`（主代理也 deny）、`memory_reindex`（不补行）。字符类比原生多收 U+200B | 敏感路径守卫一节 |

### 24.2 测试

`npm test` 十五套全过（新增 `memory-notes`、`extract-system`、`sensitive-path`、`extract-window`，扩展 `sandbox-grants`）。

对旧基线 `5b2be0d` 自证（全部 FAIL，锁得住回归）：

```
memory-notes old-exit=1
extract-system old-exit=1
sensitive-path old-exit=1
extract-window old-exit=1
sandbox-grants old-exit=1
```

`extract-system` 实测 system 长度：native-tools 4131、legacy-json 4383、single-json 4006（≤4500，JSON 契约在最后 300 字符内）。

### 24.3 真实 headless（2026-12-05）

隔离 `memoriesRoot` + `--patch`，`DSH_PERMISSION_MODE=workspace-write`，`ZCODE_MEMORY_DEBUG=1`，共 6 次：

- `prompt channel context current-date` / `zcode-memory`：注入通道正常。
- `sandbox grant <session> D:\zcode文件\_tmp\v11-mem`：授权正常。
- 直写路径：模型用 Write 写 `release-command.md` → `stamped external memory writes [...]`（E 的守卫未误伤合法路径）。
- 抽取路径：`extract native tools memory_recall,memory_read,memory_list` → `llm done {chars:13}` → `extract {writes:0}` → `extract ok {seq}`（新 system 被真实路由接受；该次模型判断无值得保存内容）。
- 其余几次（含 `read-only` 权限模式）模型都直接调 `memory_save`，`lastSkipReason=direct-write`——按设计跳过抽取。

> 说明：本轮真实运行覆盖了 system/tools/游标/授权/补戳；`extract applied` 分支仍由单测（`extract`、`extract-window`）覆盖——真实模型 6 次里要么直写、要么判空。

### 24.4 已知边界（本轮新增）

- restricted preset 只降级 agent memory 段；native `# Memory` 段仍逐字符含「write … with the Write tool」。
- 敏感段守卫拒绝主代理直写记忆根内 `.git/hooks/node_modules/.zcode/skills` 等路径（比原生的「退回普通权限」更严格）；`.zcode` 在集合里，但守卫只看记忆根内 rel，不会误伤 `<cwd>/.zcode/agent-memory*` 授权目录本身。
- U+200B（ZWSP）是原生字符类之外的一处加固，其余与 `T5a` 一致。
- 抽取 system 从 1.5KB 中文摘要变为 ~4KB 英文规则 + Notes：manifest/对话预算相应变少（`autoExtractMaxChars` 未变）。

### 24.5 三个独立审查代理（cc2824c）与修复

审查对象 `cc2824c`，三个内置代理并行、只读（探针放 %TEMP%）。结论：

| 代理 | 结论 |
|---|---|
| 逐条正确性 | A/B/C/D/E 主路径全部核对通过（含 Notes 1710 字符逐字符一致、system 三路径长度与尾部契约、`jgc`/workspaceRoot 证据、窗口连续性/游标、`k5a` 20 项集合）；9 条问题，其中 7 条为实现/文档缺陷 |
| 对抗新风险 | 10 条（1 条 P1、4 条 P2、5 条 P3）：积压用户消息被整条丢弃、回退 system 错用 native 协议、授权部分失败不重试、standard preset 无谓扩权、只读矛盾、僵尸条目、2k 截断砍尾、无 user 窗口丢末条、system 吃穿小预算、save 守卫不可达 |
| 边界实测 | A 24/24、B 48/48、C 31/31、D 47/49、E 91/91；唯一真实根因是「超长用户消息被整条丢弃」（P2），与风险代理第 1 条同源 |

#### 修复（并入 v0.11.0 发布，未单独发 v0.11.1）

| 问题 | 修法 |
|---|---|
| D P1/P2：积压/超长用户消息整条丢；无 user 窗口丢末条 | `buildTranscript` 重写：先按用户条数平分额度（每条至少留片段 + `…`），保证「只截断不省略」；尾部内容从最新往回；无 user 时也从末条往回；超长非用户消息改「头 65% + 尾」保留（命令退出码/`Error:` 在尾部） |
| B P2：native→legacy 回退拿到 native 工具段 | `buildExtractSystem(cfg, mode)`；`runExtraction` 分别构造 native/legacy/none，回退时传 legacy（含 `{"tool":"list"}` 协议）；`systemLen` 取三者最大值 + 200 |
| C P2：部分授权失败不重试 | grant 状态按已授目录计算 `missing`；同 key 下重试失败目录；一个都没授成功则不记状态、整体重试 |
| C P2：standard preset 无谓建目录/扩权 | `grantDirs` 与 `buildAgentMemorySection` 同条件：`agentMemoryName` 与 preset 不匹配、或 name 为空（standard）则不授、不 mkdir |
| A/C P3：无 Write 工具时 native Memory 段仍教用 Write | `buildNativeMemorySection(..., hasWriteTools)`：无写工具时换只读说明、不注入 Notes；memo key 的 `wt` 维度扩到 native 风格 |
| E P3：敏感段条目「可见可读、不可改删」 | `walkMd` 跳过敏感段目录（list/read/recall/viewer/reindex 一致）；reindex 把指向敏感段的索引行按悬空清掉 |
| E P3：stamp 是「跳过」而非「拒绝」 | 保持 post-execute 只能跳过（写入已发生），拒绝由 pre-execute 完成；文档与测试按此口径 |
| 文档 | README:9 版本行更新；新增「没有写工具时的只读降级」「敏感段只读侧也隐藏」「抽取 system 的最小预算」三条限制；HANDOFF 本节 |

#### 修复后测试

`npm test` 十五套全过；四套新增用例对 `cc2824c` 自证 FAIL：

```
extract-window  cc2824c-exit=1  （超长/积压用户消息）
extract-system  cc2824c-exit=1  （回退 legacy 协议）
sandbox-grants  cc2824c-exit=1  （部分失败重试、standard 不扩权、native 只读降级）
sensitive-path  cc2824c-exit=1  （read/list 不再返回敏感段条目）
```

真实 headless 复验（修复后）：`prompt channel context`、`sandbox grant`、直写补戳正常；`extract native tools` 仍在旧 bug 场景下被触发。

#### 保留为已知边界

- `autoExtractMaxChars ≤ ~4.2k` 时 system 本身会吃穿预算（已写进 README）。
- post-execute 无法拒绝已发生的写，只能不补戳；拒绝在 pre-execute。
- 敏感段目录名（如 `config/`）作为普通记忆子目录同样会被隐藏/拒绝——与原生「敏感段不当记忆」一致。

## 25. 第十二轮：NEXT-v0.12 九项落地 + 用户决策（v0.12.0，2026-12-05）

#### 落地清单

| 项 | 改动 | 测试 |
|---|---|---|
| G1 | `startPending` 的 maintenance 内按游标连续切窗（`EXTRACT_CONTINUATION_MAX_PASSES=6` / `DEADLINE=180s`），每窗成功即提交游标；触顶只 debugLog，不伪造游标 | `extract-window` 新增 100 条单回合用例 |
| G2 | `seedLogFromHistory`：首个 turn-stopping 从 `session.snapshotEvents(0, firstLiveSeq)` 补缓冲；有游标只补 `seq > cursor`，无游标回看最近一窗；与 live 事件按 seq 合并 | 新 `resume-recovery` |
| G3 | `extractRoleLine(n)` 置顶 + `buildExtractSystem(cfg, mode, messageCount)` | `extract-system` 断言置顶与条数 |
| G4 | `stripTopLevelHtmlComments` 加列表项状态机（`itemIndent`），列表缩进内注释保留；`stripIndexMeta` 改调用它 | 新 `index-comments` |
| G5 | `stampFrontmatter` 支持单行标量 flow map：展开成块式再补戳；嵌套/多行/空值/指示符/注释仍跳过；已带齐戳不重写 | `save-append-edges` 新用例 |
| G6 | `buildNativeMemoryIndex` 在 `injectGlobal` 时注入 global 块并标注 scope | `prompt-split` §7 |
| G7 | 默认精确哈希（`ancestorLookup:false`）；开启后祖先命中标注；`fallbackCwd` 精确 + fallback 标注；写路径/抽取池/status 同步 | 新 `ancestor-lookup` |
| G8 | G9 拆分后规则/索引构建器在 `!cwd` 时保留 user-scope agent memory | `prompt-split` §6 |
| G9 | 规则段 `zcode-memory-rules`（section, 8890）；索引段 `zcode-memory`（context, 155）；`rulesMemoKey` 去掉索引 stat；日期/agent `## MEMORY.md` 归索引段 | 新 `prompt-split`；`smoke`/`memory-notes`/`context-memo`/`sandbox-grants` 改跨段断言 |
| 授权 | `grantScope` 默认 `dirs`：只授项目/global/agent 目录，不建空目录；`root` 保留旧行为 | `sandbox-grants` §11 |

#### 用户决策（2026-12-05）

- G7：**改精确哈希**（文档推荐），`ancestorLookup:true` 为可选回溯。
- 写授权：**默认收窄到实际目录**（`grantScope:"dirs"`）。

#### 实测

- `npm test` 十九套全过；每套新断言对基线 `16fb03b` 自证 FAIL。
- 真实 headless（隔离 memoriesRoot）：`prompt channel section zcode-memory-rules` + `prompt channel context zcode-memory`、`extract native tools`、`sandbox grant` 只授项目 memory 目录；抽取 `create` 落盘、索引同步、游标推进。

#### 三份复查与修复（2026-12-05）

复查 1（逐条正确性）与复查 3（边界实测）各报 2 个 P1；复查 2（对抗新风险）首次运行遭遇 provider 认证失败后带新上下文重启。

- **P1-A transcript 静默省略**：旧 `buildTranscript` 尾部优先、整条丢弃非用户消息，游标却推进到窗末 → 被省消息永久漏抽（默认 24k 预算 + 2k 工具输出即可触发）。修：前缀优先、绝不省略，返回 `{text, used}`，游标只到 `used` 末条；超预算时截断当前条收尾，余下留给续窗。
- **P1-B 续抽触顶不记账**：cap/deadline 只 debugLog。修：剩余区间写 `lastOutcome="backlog"`、`backlogCount`/`backlogThroughSeq`，`/memory status` 显示「还有 N 条积压待续抽」；不推进游标。
- **P1-1 seed 积压被裁到 1 窗**：`trimSessionLog` 按窗口大小裁未抽取积压，恢复 120 条只留 48 条且游标越过。修：两段式裁剪——已抽取清到窗口，未抽取压到 12×窗口；seed 与 live 同口径。
- **P1-2 flow-map 撇号**：`splitFlowPairs` 把 plain scalar 里的 `'`/`"` 当引号 → `{author: O'Neil, type: project}` 合并成一个键、展开后 YAML 非法。修：引号只在值起始位置（行首/`:`/`,` 之后）生效；另支持行尾注释 `{a: b} # c`；重复键整文件跳过。
- **P2-A plugin 规则段依赖目录存在性**：目录行/祖先/fallback 提示在 system section 里，首次 `memory_save` 建目录后规则文本变化、前缀缓存失效。修：目录行、日期、来源标注全部移入 context 索引段；规则段只依赖配置。
- **P2-B native header 与窄授权矛盾**：`grantScope:"dirs"` 不预建项目目录，header 却称「已存在，直接 Write」。修：规则段加稳定沙箱提示（Write 被拒时先用 `memory_save`）。
- **P2-C fork 重抽父前缀**：seed 段含父会话已抽内容。修：`header.isSeeded` 时以 `inheritedEventCount - 1` 为下界，只补子会话自己的事件。
- **P2-1 500 条长回合头部被裁**：缓冲 3× 窗口在首次抽取前就丢 356 条。修：未抽取缓冲放宽到 12× 窗口；续抽上限 6 窗/180s → 12 窗/300s（500 条可覆盖）。
- **P2-2 游标在回合中间误判 short-prose**：seed 跳过了 `seq <= cursor` 的 turn/start，用户消息记到 turn 0。修：turn/start 无条件应用。
- **P3 一批**：嵌套子列表注释回到父项后被误删（列表内容列栈）；跳过回合推进的游标不落盘（补 `cursorBySession`）；abort 分支清零已写计数（保留累计）；turn-stopping 前无 live 事件时不 seed（`sessionLog()` 创建 log）；无 `firstLiveSeq` 时按游标恢复；plugin 索引补来源标注；`memory_recall` 描述改为精确哈希。
- 测试：`extract-window` 改前缀语义并新增「300s 触顶→backlog」「500 条 10–12 窗覆盖」；`resume-recovery` 增 120 条 seed、回合中恢复、fork、跳过游标 4 个场景；`index-comments` 增嵌套子列表；`save-append-edges` 增撇号/行尾注释/重复键；`prompt-split` 增 plugin 规则跨建目录逐字符不变。

#### 复查 2（对抗新风险）发现与处理状态（2026-12-05）

发布前 P2：
- **P2-1 字符型长回合仍会丢未抽取消息**（已修一部分）：`trimSessionLog` 的字符上限只放宽到 6×，600 条 2000 字符工具结果仍会在抽取前被丢。已把未抽取缓冲字符上限提到 12× prompt 预算，并把 transcript 的说明行改成「超缓冲会记 dropped」；`extract-window` 待补 2000 字符用例。
- **P2-4 flow-map 转义双引号**（已修）：`{a: "x\", b: 2", c: 3}` 展开成非法 YAML。`splitFlowPairs` 现在在双引号内处理 `\` 转义；待补测试。
- **P2-2 fallbackCwd 被精确目录遮住**（已在 §26 修复）。
- **P2-3 新项目 dirs 模式零授权、授权时机与文案不符**（已在 §26 修复）。

backlog 状态已统一（§26）；P3：fence 未清 itemStack、`- - -` 被当列表、plugin 索引 head 未计入预算、`findDirByHash` 多命中、单引号双写 flow 跳过、`promptChannel:"system"` 时日期进 system。

## 26. 第十三轮：发布前 P2-2/P2-3 + backlog 状态统一（v0.12.0 正式发布，2026-12-05）

发布提交 `f02e737`；tag/release `v0.12.0`（§25 的提交此前都只在本地，远端 main 原为 `16fb03b`）。

#### 修复

| 项 | 改动 |
|---|---|
| backlog 统一 | 新增 `backlogPatch(st, turn)`：每窗成功、最终 backlog、abort、失败、跳过（direct-write/interval/空窗）都按当前游标重算 `backlogCount`/`backlogThroughSeq`，不再硬编码 0 或留脏计数 |
| 失败/abort 如实 | 失败分支改 `writes: runWrites / written: runWritten / lastWrites: runWriteInfo`（与 abort 一致）；触顶只写 `lastLimit: capped`，`lastSkipReason` 清空（不再借用） |
| 毒丸区间 | 新增 `failThroughSeq`（失败窗末条）；多窗 job 后段失败不再指向已抽过的第一窗 |
| 死代码 | 删 `runPasses`、`poisonCursor` |
| `/memory status` | 显示「续抽触顶（原因）」与「还有 N 条积压待续抽」；目录行标注 fallback 只读 |
| P2-2 fallback | `scopes()` 把 fallbackCwd 解析出的目录作为**只读次级 project scope 常驻**（与精确目录同路径时去重）；`collect()` 去重键加目录；plugin 目录行列出两个项目目录；写入仍只认 cwd |
| P2-3 授权时机 | 模块级 `sandboxGrantHook`（`registerSandboxGrants` 内设置、卸载时清空）；`memory_save/update/delete` 成功后 `notifySandboxGrant()` 立即补授；native/plugin 沙箱提示改为「save 会立即授权；仍被拒就继续用 save」 |

#### 测试与实测

- `npm test` **二十套**全过；新增 `tests/backlog-state.mjs`（失败/abort 保留已写计数与剩余积压、毒丸指向失败窗、跳过清脏计数、两种 status 显示 backlog/lastLimit）。
- 扩展 `ancestor-lookup`（fallback + save 后父记忆仍可见）、`sandbox-grants`（fresh 目录 save 后立即 grant、仍不授整根）、`extract-window`（触顶写 `lastLimit`、不写 `lastSkipReason`）。
- 每套新断言对基线 `16fb03b` 自证 FAIL（`node tests/xxx.mjs "$TEMP/index-v0110.mjs"`）；HEAD 上也先复现 FAIL 再改。
- 真实 headless 三次（隔离 memoriesRoot）：规则/索引分通道；`memory_save` 后 `sandbox grant` 立即出现，**同一回合内后续 Write 成功**（P2-3 端到端）；自动抽取 `extract native tools` → `writes: 2` → `extract applied` → `extract ok`，状态文件 `lastLimit:"", backlogCount:0`、`lastWrites` 正常。
- 文档：README（fallback 语义、save 后立即授权、二十套测试）、RELEASE-NOTES（续抽上限更正为 12 窗/300s）同步。

#### 发布

- `git push origin main` 直连成功（未走 API 中转）；`git tag v0.12.0 f02e737… && git push origin v0.12.0`；`gh release create v0.12.0 --notes-file RELEASE-NOTES-v0.12.0.md`。
- 远端 main = `f02e73769ace5c18bd8aeff410306bd151d8e8de`，release：https://github.com/sssdex/dsh-zcode-memory/releases/tag/v0.12.0
- 发布后需重启 DSH 桌面（↻）加载新代码。

## 27. 第十四轮：FIX-PLAN 四项 + 三份审查加固（v1.0.0 正式发布，2026-12-05）

计划文档 `FIX-PLAN-2026-12-05.md`（问题 1 索引截断 / 2 native 死配置 / 3 两字词召回 / 4 抽取成本），按 `2 → 1 → 4 → 3` 实施，随后三份独立只读审查（逐条正确性 / 对抗新风险 / 边界实测）整改。

#### 四项功能

| 项 | 改动 |
|---|---|
| 1 索引截断 | `indexTruncateOrder`（默认 `newest`）：按记忆文件 mtime 选行、按原顺序输出；`native` 可回退逐字符对齐。`pickNewestIndexLines` + `indexLinkPath`（fragment/query/括号/title 兼容）。行+字符双超限时先丢最旧整条 |
| 2 native 预算 | `formatMemoryIndexBody` 参数化上限（默认 200/25000）；`buildNativeMemoryIndex` / `buildAgentMemoryIndex` 透传配置；`0`/`"0"` = 不限（`indexMaxLines:` 空值回退默认） |
| 3 召回打分 | 门槛改字段覆盖率 `minMatchRatio`（默认 0.5）、`minScore` 降为可选绝对下限；排序加 IDF（≤2×）、body 长度归一、时效；正文重复不加分；`needHits` 只数原词；同义词单字键独立成词才扩、单字扩展值移除、纯扩展命中 ×0.6；token 上限 512 原词优先 |
| 4 抽取成本 | `autoExtractMinIntervalMs` 0→300000；`autoExtractToolChars` 12000→6000；`recallBodyChars` 4000→2500；`recallTotalChars` 10000→6000；`memory_save/update` body 上限 6000（`capMemoryBody`，不切代理对） |

#### 审查整改（要点）

- **P0 数据丢失**：间隔跳过期间会话缓冲按 24k 裁剪，被跳过回合被删后游标越过 → 永久漏抽。修法：未抽取积压额度提到 `EXTRACT_BACKLOG_CHARS_FACTOR=3`；间隔门前检查积压，达到一个抽取窗口即强制抽取。
- **P1**：结构行不占行数配额；`clipBody` 命中在开头时头+尾两段；`indexLinkPath` 多候选（fragment/query/括号）；plugin 字符裁剪按 mtime 丢整条（`clipOldestLinesToBudget`）。
- **P2/P3**：单字扩展值清理、`startPending` 查 `nextRetryAt`、`lastAttemptAt` 兜底间隔门、抽取路径代理对、`indexTruncateOrder` trim、测试临时目录泄漏、README/注释一致性十余处。

#### 测试与实测

- `npm test` **24 套**全绿（新增 `index-truncate` / `index-budget` / `extract-cost` / `recall-score`）。
- 四个新测试对基线 `70f2cb2` 共 **52 条断言 FAIL**（13/15/13/11）；native 顺序与基线在「未超限 / 超行 / 超字符 / 250 长行 / noLinks」五组场景逐字符相同。
- 真实库（69 条）10 个两字查询：命中数无一下降；`断网` 首位回到 TUN 根因；「判断一下这个逻辑对不对」零假阳性；无关查询 0 条。
- 真实 headless 三次（隔离 memoriesRoot）：`prompt channel` 分通道、`sandbox grant`、`memory_save` 与索引行写入正常。
- 边界实测：0/1/200/201/250 行、25000/25001 字符、CRLF/BOM/frontmatter/注释、悬空/外链、emoji 截断、200 条库 recall 约 0.15s/次、2000 行索引渲染约 19.5ms/次（memo 命中 0.3ms）。

#### 发布

- 版本 `1.0.0`；`npm test` → 提交 → `git push origin main` → `git tag v1.0.0` → `git push origin v1.0.0` → `gh release create v1.0.0 --notes-file RELEASE-NOTES-v1.0.0.md`。
- 发布后需重启 DSH 桌面（↻）加载新代码。

## 28. 第十五轮：设置页（展示记忆 + 总开关，v1.1.0，2026-12-05）

用户需求原话：「给 dsh-zcode-memory 做个设置页，不需要啥功能，只需要展示记忆和开关记忆功能就行」。

#### 设计决定

| 决定 | 理由 |
|---|---|
| 用 `settings.section` 槽位，`order: 83`（顾问 82 之后） | 与 dsh-advisors / dsh-dsh-memory-switch 同款；插件 client bundle 由 `package.json` 的 `dsh.client` + `exports["./client"]` 自动注册，无需改宿主 |
| 开关状态写 `<memoriesRoot>/_settings.json`，不写 DSH_HOME | 与 `_extract-state.json` 同目录：偏好跟着这份记忆库走；ZCode 不认识 `_` 前缀文件，不会误读 |
| 有效值 = `profile.enabled && (settings.enabled !== false)` | profile 的 `enabled:false` 是硬关闭，页面开关只能在「开」的基础上再关；避免页面把管理员配置悄悄推翻 |
| `readCfg()` 每次叠加运行时开关（每秒最多 stat 一次文件） | 插件所有注入/工具/抽取都读 `readCfg()`，改一处即全链路生效；节流读盘兼顾多进程可见性与热路径开销 |
| 清单列**所有工作区 + 全局**，不只当前 cwd | 设置页是全局页面，没有会话 cwd；与 `/memory export` 查看器同语义 |
| body 截 1,600 字符、保留 `chars` 全长 | 一次 GET 不拖几 MB；页面需要时看长度提示 |

#### 代码

- host 半侧 `index.js`：
  - `settingsStatePath/readSettingsState/writeSettingsState`（`_settings.json`，原子写）；
  - `collectSettingsItems` / `settingsSnapshot`（工作区 + 全局、mtime 倒序、1,600 截断）；
  - `hostIsLoopback` / `readJsonBody`；
  - `registerSettingsApi`：`ctx.inject(['webServer'])` 注册 `/dsh-zcode-memory-api`；GET 快照，POST `{enabled:boolean}`；非本机 403、非布尔 400、其它方法 405；`webServer` 缺失时只 warn 不抛；
  - `apply`：`toggle = readSettingsState(normCfg(config))`，`readCfg()` 叠加 `toggle.enabled === false`，并保留 `c.configEnabled` 供快照解释「为何打不开」。
- client 半侧新增 `client.js`（手写 `__ModuleLoader__` bundle，零宿主 primitives）：开关卡片 + 记忆清单（搜索/刷新/点击展开正文），中英文字典，全部 `dsh-zmem-` 前缀、`--dsw-alias-*` token。
- `package.json`：`version 1.1.0`；`exports["./client"]`；`files` 加 `client.js`；`dsh.client = { platform:"web", inject:["@deepseek-ai/dsh-client-ui-slots"] }`；`npm test` 加 `settings-api`。

#### 测试

- 新增 `tests/settings-api.mjs`（mock ctx 捕获 webServer 路由）：快照条数/标题/workspace 去哈希/全局 scope、body 截断与 `chars` 全长、非本机 403、POST 落盘 + 规则段/索引段立即变空、重新打开、非布尔 400 / PUT 405、重新 apply 从文件恢复、`profile enabled:false` 硬关闭时 POST 仍存偏好但有效值保持 false、缺 `webServer` 不抛。全过。
- `npm test` **26 套**全绿（原 24 + settings-api + client-bundle）。
- 2026-12-05 20:11 真实桌面验收（restart-button 助手重启，新 main 38360 / host 23296）：设置对话框出现「ZCode 记忆」页；开关显示「当前：已开启」，清单 `90 条 · 项目 90 / 全局 0`，搜索框与行内展开、刷新按钮均正常渲染；未出现保存/读取错误。
- 合成鼠标点击在 150% DPI 下坐标不稳定（SetCursorPos 落点偏移），开关切换未做自动化点击验收；该路径由 `tests/settings-api.mjs` 覆盖（POST 落盘 + 规则/索引段立即变空 + 重新 apply 恢复）。

#### 三路只读审查与整改（2026-12-05，v1.1.0 发布前）

三个子代理分别审「宿主/接口/状态」「客户端/加载契约」「对抗性回归」，合并出 2 个 P0、3 个 P1、若干 P2。全部按下列方式修掉，`npm test` 升到 **27 套**：

| 发现 | 修法 |
|---|---|
| **P0 关闭后写工具仍可写/删**（save/update/delete 只查 writeEnabled；list/status 完全不查） | 所有 `memory_*`（含 list/status/reindex）在 `enabled=false` 时拒绝；subagent/直写守卫也拒绝；补 `settings-api` 逐工具断言 |
| **P0 接口可被远程/跨站调用**（只看 Host；空 Host/0.0.0.0 放行；任意网页可 text/plain 盲 POST） | `trustedRequest`：TCP 对端 loopback + Host 白名单 + Origin（dsh-app/loopback）+ `Sec-Fetch-Site`；POST 强制 `application/json`；错误码 403/415/400/413/405；补安全测试 |
| **P1 在途抽取关闭后继续落盘** | 抽取循环每窗检查 enabled；POST 关闭 abort 所有活跃 controller；`runExtraction` / `applyExtraction` 写前直接读 `_settings.json` 兜底 |
| **P1 关闭期对话重开后被补抽** | `session/event` 关闭时不缓冲、游标直接越过并按 5s 节流落盘；turn-stopping/startPending 同样推进游标，重启 seed 也回填不到关闭区间 |
| **P1 多进程开关只在 apply 时读一次** | `readCfg` 每秒最多 stat 一次 `_settings.json`，变化重读；GET 强制刷新；多实例测试覆盖 |
| **P2 开关不即时撤/补 sandbox 授权** | `registerSandboxGrants` 暴露 `sandboxGrantRefreshHook`，POST 后立即 dispose/grant；测试不等 agent/status |
| **P2 子目录同名文件撞 React key、标题覆盖** | 条目返回 `rel`（相对 memory 目录），client key 用 `scope+workspaceId+rel`；嵌套条目显示 rel |
| **P2 快照无上限/每次全量读正文** | 第一遍只 walk+stat，分页后才 parse 当前页（默认 200，可加载更多）；description/title/name/type 也截断；POST 只回开关状态不回列表。1,000 条实测 907ms/5.1MB → 144ms/472KB |
| **P2 状态文件无大小上限/失败静默** | 读前 lstat，>64KB/symlink/非文件/坏 JSON 报 `stateError`，页面显示；读失败仍跟随 profile |
| **P2/3 客户端竞态、无障碍、滚动** | 请求代际 + mounted 守卫（effect 重跑时重置为 true，StrictMode 下 cleanup 不会永久置 false）；正文移出 `role=button` 作为兄弟节点并 `aria-controls`；去掉列表 `overscroll-behavior:contain`；加载更多/搜索只覆盖已加载条目的提示 |
| **P3 文档夸大** | README/HANDOFF/client 文案统一为「全部工具拒绝、关闭期不补抽、立即撤权」；profile 硬关闭改为「页面可打开、开关置灰」 |

> 仍未做：真实桌面上的开关点击验收（合成点击在 150% DPI 下不稳定）；语义已由 `settings-api` + `settings-disable` 两套测试覆盖。

#### 下一步（接手可做）

1. 如需 UI 层再验开关：手动点一下开关，确认 `<memoriesRoot>/_settings.json` 出现 `enabled:false`，下一回合注入段消失；再点回来。
2. 如需发布：`git commit` → `git push` → `tag v1.1.0` → release（流程见 §27）。

## 29. v1.1.1：复审补丁（2026-12-05）

v1.1.0 发布后第二路（客户端/契约）复审发现两个 P2：

1. **分页空条目**：`readSettingsPage` 会跳过无正文/摘要的文件，但 `counts.total` 计入它们；客户端用 `items.length` 翻页 → 重复条目，整页为空时「加载更多」死循环。修法：不再跳过空文件；快照返回 `page.nextOffset = offset + limit`，客户端按它翻页。
2. **toggle 与在途 GET 竞态**：`load('more')` 的整体 `{...body}` 合并会覆盖 `enabled`，而 `toggle` 不参与 `reqRef` 代际 → 慢到的 GET 能把开关显示改回旧值。修法：toggle 递增 `reqRef` 并在响应时校验；追加页只合并 `items/counts/page`；pending 时禁用刷新/加载更多。

同批收掉的 P3：本地跨端口 Origin（现在要求 host+port 与 Host 一致，`dsh-app:` 除外）、JSON `null` body 400、fs 错误码归一为 `write_failed`、`stateError` 本地化、折叠行悬空 `aria-controls`、正文 `<pre>` 键盘焦点、`startPending` 关闭分支落盘游标、README 旧措辞。

`npm test` 仍 **27 套全绿**，新增空正文分页 / 跨端口 Origin / null body / 目录状态文件 / aria 目标 / 动态字典键断言。发布流程同 §27：commit → push main → tag v1.1.1 → push tag → `gh release create`（直连仍会 reset，走 2080 代理）。

## 30. v1.1.2：第三轮复审收口（2026-12-05）

三路只读复审（宿主/客户端/对抗）第三轮返回后合并的 P1/P2 补丁，均已加测试：

| 发现 | 修法 |
|---|---|
| **P1 状态文件损坏/删除导致 off 开关 fail-open** | `readSettingsState` 增加 `missing`；启动时「存在但读不出/非法」→ `enabled:false`（fail-closed）；运行期 refresh 遇错保留上一次值；外部删除保留上一次选择；`refreshToggle` 发现变化也调用 `afterToggle`（跨进程撤/补授权、abort 在途抽取） |
| **P1 `applyExtraction` 与 `withLock` 之间 TOCTOU** | 拿到锁后、每条 write 前重新读 `_settings.json`；关闭返回 `{written,disabled:true}`。关闭判定**只看开关，不看 abort**（已完成窗口随后 abort 仍须落盘） |
| **P2 关闭期游标 5s 节流 → 5s 内重启仍补抽** | `session/event` 关闭分支每个事件落盘游标；`turn-stopping` 关闭分支无条件落盘；`startPending` 关闭分支也落盘 |
| **P2 `writeEnabled/autoExtract=false` 被当成总开关关闭** | turn-stopping 拆开：只有 `!enabled` 推进/丢弃积压；只读/关抽取保留旧语义（只 return，不动游标） |
| **P2 无 socket 请求无条件信任** | 不再 `if (!remote) return true`；无 socket 仍校验 Host/Origin/Sec-Fetch，只额外允许内部 Host `app`/`dsh-app` 与空 Host 的 loopback Origin |
| **P2 嵌套同名标题取 basename 后覆盖** | 新增 `indexTitlesByRel`；标题先按 `rel` 查，再回退 basename |
| **P2 shell 可绕过 `_settings.json` 守卫** | `SHELL_TOOLS` 参数文本含 `_settings.json` / `_extract-state.json` → deny（best-effort） |
| **P2 client `loadingMore` 永久卡住** | `load('reset')` 与 `toggle` 的 finally 都复位 `loadingMore` |
| **P3 `limit=0`** | 按未传处理（默认 200） |
| **P3 `startPending` 过滤方向写反** | `filter(x => x.seq > cursorSeq)`（原为 `<=`） |
| **P3 相对 `memoriesRoot` 守卫判不中** | 比较前 `resolve(settingsStatePath(c))` |

README 同步补齐限制措辞：坏状态 fail-closed、跨进程 ≤1 秒写窗口、本机代理/隧道不算本机信任、shell 守卫 best-effort。

注：`applyExtraction` 曾短暂加入 `signal?.aborted` 检查以拦截「关闭后连已完成窗口也不写」，导致 `backlog-state` 失败；已按语义移除（关闭只看开关），`startPending` 的 abort 监听保持不变。

**发布**：commit → push main → tag `v1.1.2` → push tag → `gh release create`（直连会 SSL reset，走 2080 代理）。`npm test` 27 套全绿后执行。

## 31. v1.2.0：extraReadRoots 只读外部根 + 四路审查/P2 收口（2026-12-06）

用户要求 DSH 的记忆不再写 ZCode 根、改为自己一个 D 盘目录，但仍能读 ZCode 记忆。实现为 `extraReadRoots`，并完成四路只读审查（无 P0）与 P2 收口。

| 类别 | 内容 |
|---|---|
| 新功能 | `extraReadRoots`（字符串或 `{root,cwd,identity}`；只读；参与注入/recall/read/list/status/设置页；写工具/抽取/reindex/直写 guard 永不落外部根）；`externalLabel`（默认 ZCode）；`indexTotalBudgetChars`（native 总额预算，默认 50k） |
| 审查 P1 | 外部精确名 + 主根近似标题时 update/delete 拒绝 fallback；重复/重叠根归一化去重；native 外部 global 标只读；plugin 预算顺序；symlink/junction 读侧一致；直写 guard 覆盖外部根 |
| 召回去重 | 同 name+body 跨根镜像只返回一份，且优先可写主根（外部 mtime 更新不会顶掉主根） |
| 设置页 | 外部条目 `readOnly:true`、`workspaceId` 带 `ex:<tag>:`；只读徽标；`counts` 新增 `readOnly`/`writable`；多个外部根显示名带 tag |
| `memory_status` | `dirs` 改为结构化 `{dir,scope,readOnly,external,fallback,anchor}`（**schema 变更**） |
| 性能 | `listWorkspaceDirs` 去双走查；GET 指纹缓存 + 3s TTL；`readText` 8MB 上限；查看器单条 20k/总量 4MB 上限 |
| 路径/空 cwd | root/cwd realpath 归一（8.3/junction 去重）；空 cwd 注入与工具对外部 `{cwd}` 可见性一致 |

测试：`tests/extra-read-roots.mjs` 新增审查 R1–R12 + P2-A～P2-E；`client-bundle` 覆盖只读徽标；`npm test` **28 套全绿**。DSH 重启验收：`memoriesRoot=D:\DeepSeek-DSH\memories`，counts 95 = 22 可写 + 73 只读，外部 tag `c103013f`，status 结构化，空 cwd 注入含外部块。

发布：commit → push main（本次 github.com:443 被掐，走 `D:\legado-work\tools\push_commit_api.py` 的 Git Data API）→ tag `v1.2.0` → `gh release create`。npm 未发布（仍 1.1.2）。

## 32. v1.2.1：v1.2.0 四路复检 P1 收口（2026-12-06）

复检报告（`D:\zcode文件\复检报告-dsh-zcode-memory-v1.2.0-20261206.md`）判定「不建议按 10f8387 现状发布」：6 个 P1，其中 junction 与直写 guard 两族是 v1.2.0 新引入的回归。本版按报告 §5 顺序修完 1–7，P2 做快修，性能/翻页/抽取通道留作已知边界。

| P1 | 修法 |
|---|---|
| A 嵌套 junction 读写不一致 | `isRealDirChain` 检查 `projects/<name>`/`memory`/`global` 每一级，读（注入/list/status/设置页/查看器）与 `scopesStrict/resolveWriteDir` 一致拒绝；`findDirByHash` 遍历所有 `-hash` 候选；`assertInside` 对已存在路径/父目录做 realpath 包含检查 |
| B 外部根与主根重叠误伤 | `normExtraReadRoots` 丢弃等于/包含/位于主根的根；guard 主根优先 `continue` 后再判外部 |
| C 别名绕过 guard | `canonicalWritePath`（已存在 realpath；新建文件 realpath(父)+basename），候选与 roots 两边归一；guard/stamp/`isMemoryWriteCall` 同步 |
| D fallback 精确名误伤 | `externalExactMemory` → `readOnlyExactMemory`（external + fallback），update/delete 拒绝模糊 fallback |
| E total 预算默认漂移 | `indexTotalBudgetChars` 默认改回 `0`；显式启用时 native 按主根项目优先排序；memo key 补 total/label/identity |
| F ex.cwd realpath 改哈希 | cwd 保留 `resolve` 字面路径参与哈希，canonical 只用于去重 key |

另修 `pathIsUnder` 盘根边界（`D:\` 带尾分隔符时不再重复拼 sep），替代所有手写 `startsWith(x + sep)` 包含判断。

P2 快修：read/recall 可写主根优先（recall 在 pick 前折叠）、fallback 全链路 `readOnly:true`、viewer 描述/标题/名字封顶、设置扫描 key 补字段、multiExt 按不同根数、`readText` 拒绝 symlink、plugin WARNING 不数空目录。

测试：`tests/extra-read-roots.mjs` 新增 P1-A×5、P1-B、P1-C×2、P1-D、P1-F、P2-F/G + P2-E 默认不裁剪；`hashFor` 按平台分支。`npm test` **28 套全绿**；真实根（无 junction）复验 95 条、注入/只读标记不变。

已知边界（未修，文档已写）：抽取原生工具通道仍能看到外部/fallback 记忆（只读，不会写穿）；设置页 offset 翻页实时变化仍可能重复/漏条；嵌套 junction 明确不支持。

发布：commit → push main（Git Data API）→ tag `v1.2.1` → `gh release create`。npm 仍 1.1.2。


## 33. v1.3.0：索引按会话冻结（2026-12-06）

依据 `HANDOFF-research-2026-12-06.md` §4 的 P1。原始文档给了三件（静态外部块拆 section / 索引冻结 / 抽取间隔调大），落地时只做了第 2 件 + 第 3 件（第 3 件是 profile 配置，不改默认值），第 1 件弃做，理由见下。

**做了什么**

| 项 | 落点 |
|---|---|
| `indexRefresh: "session"`（默认） | `DEFAULTS` / `normCfg` / `promptMemoBaseParts` / `indexText()`。冻结键 `session.header.id + surface.contentGeneration + rulesMemoKey（配置签名）`，叠加 `indexEpoch`（本会话写记忆次数） |
| 写工具 bump | `registerWriteTools(ctx, readCfg, { bumpIndexEpoch })`；`memory_save/update/delete/reindex(written>0)` 成功后 bump。不用模块级状态，多 apply 实例互不影响 |
| 直写 bump | `registerExternalStamping(ctx, readCfg, { bumpIndexEpoch })`：`write/edit/apply_patch` 落到记忆根内 `.md`（含 `MEMORY.md`）时 bump；与 `stampExternalWrites` 开关无关。记忆根外写不 bump |
| epoch 进 memo key | 索引段的 memo key 追加 `e<epoch>`：写成功后 200ms 内的求值也不会拿到旧文本 |
| 冻结缓存容量 | 文本缓存 8 条、epoch 表 32 个 sid（丢最老，代价只是那一会话多 reseed 一次） |
| 抽取间隔 | `D:\DeepSeek-DSH\profiles\desktop\cordis.patch.yml` → `autoExtractMinIntervalMs: 900000`（配置项，插件默认仍 300000） |

**为什么不做「静态外部索引拆进 section」**

§4 的收益口径是「每次变化 12.1k → 3.2k」，但它假设索引还会在会话中途变化。冻结之后记忆段已经**不再中途变化**，这一项的边际收益只剩「别人（image-gen canvas / web-surface）改同一条 join 快照时，那 9k 外部块被顺带重发」，而实测外部块只在 7 次快照里出现（`extraReadRoots` 12-06 才配）、占全部注入 3.55%。相反，一旦外部库在会话中途被写（本机布局里 DSH 自己的记忆根就是 ZCode 的「外部只读根」），system 段一变就是**整段前缀失效**（当前 prompt 已到 170k 量级），比尾部重发贵一个量级。所以保留 `zcode-memory` 单段 context、外部块仍在尾部。

**契约变化（写进 README 与 release notes）**

- 会话内后台新抽取的记忆不进索引，正文仍可 `memory_read`/`recall`/`list`；下个会话或 compaction 可见。要旧行为设 `indexRefresh: "change"`。
- 模型直写记忆文件（`write`/`edit`/`apply_patch`）**会**重读——它写进去的东西本会话就该看得见。
- `tests/prompt-split.mjs` 第 2 例从「append 后必须刷新」改为「append 后必须**不**刷新」，规则段逐字符不变仍断言。
- 新增 `tests/index-freeze.mjs`（6 组 / 27 条断言）。`npm test` 30 套全绿。

**收益口径（2026-12-07 复核后更正）**

初稿写「6 个会话 28 次 → 每会话一次（−75.6%）」是**错的**：调研文档 §2.3 那一列是「该段出现在多少次快照里」，不是「它触发多少次重发」。逐次比对相邻快照的 section 集合后：

| 口径 | 数字 |
|---|---|
| 快照总数 / 有变化的重发 | 593 / 383 |
| 仅 `zcode-memory` 变（冻结可省） | **19**（5.0%） |
| 记忆 + 别段一起变（仍要重发，只是少携带一块） | 2 |
| 仅其他段变 | 362 |
| **剔除已停用的灵枢后** | 84 次重发里 **19 次 = 22.6%**（第一大驱动 `app:web-surface` 50 次） |

关键额外发现：383 次里 **299 次由 `lingshu:session-window` 驱动**，而灵枢（`@furongjun1999/dsh-memory`）在 profile 里 **2026-11-13 就已停用**——这 7 个老会话把分母抬高了 4.5 倍。按当前配置看，记忆段是第二大重发源，本版在「现役」会话里省掉的份额是 22.6%，不是 5%。

**没碰**

`stash@{0}`（injectExternal 设置页开关）**2026-12-07 复核时已不存在**（`git stash list` 为空）；调研文档 `HANDOFF-research-2026-12-06.md` 的 §6.4 判定它「值 3.55% 注入量 + 让 ZCode 记忆变成仅工具可见，别按原样续」；本仓库没有 §6.4，别去找。

> 2026-12-07 复核：`git stash list` 为空，`stash@{0}` 已不存在（被清理或应用后丢弃）。§33 末尾这句作废。

## 34. v1.4.0：自动召回（ZCode semantic recall）2026-12-07

**需求**：用户问「ZCode 那个机制能不能给插件加上，让 DSH 也能避免记忆过多」。调研结论（见记忆 `zcode-memory-overflow-and-external-toggle`）：ZCode 靠四层——薄索引、语义召回、后台整理、提示词纪律；插件已有 1/3/4，缺的是**自动召回**。本版补这一层。

**实现（`registerAutoRecall`）**

- 触发：`session/event` → `user/message` 且 `source.kind === "user"`。跳过：总开关/`autoRecall` 关、子代理、无 sid、文本 < `autoRecallMinChars`、`/` 开头、`<system-reminder>`、预算耗尽、索引为空、拿不到 agent。
- 清单：`collect()` → 按 mtime 倒序前 200 条；行格式对齐 ZCode `zCe`（`- [type] rel (ISO): desc`）。
- 选择器：`streamLlmText`（已有超时/abort 包装），system 要求只回 `{"selected_memories":[...]}`；按 rel/name/name.md/basename 映射；失败/超时退回 `pick()` 关键词。（v1.4.2 起主格式改为行号 `{"selected":[n]}`，旧键仍兼容；见 §36）
- 注入：手工构造 `{ id: randomUUID(), role:"user", content:[{type:"text",text}], source:{kind:"runtime-context", form:"recall"} }`，`agent.inbox.prepend("next-step", message)`。零依赖下不能 import `createUserMessage`；`runtime-context` + `recall` 在 DSH `MessageSourceMap`/`ContextFormed` 里是声明过的形状，UI 走 `contextProducer` 的 inject 分支，抽取器按 `source.kind === "user"` 过滤时不会把它当真人输入。
- 时机：选择器在后台跑；完成时复查开关、`st.turn`、`agent` 同一实例、`agent.status !== "idle"`。因此**单步回答的回合通常来不及用上召回**——与 ZCode 相同（它也是下一步才消费 prefetch）。
- 生命周期：`agent/turn-stopping` abort 在途选择器并 `inbox.remove` 尚未领取的消息（避免漏到下一轮）；`agent/inbox/claimed` 清 pending id；每会话状态（已召回路径集合、累计字符、inflight、pendingIds）上限 16 个会话。
- 预算：`autoRecallTotalChars`（默认 61,440）按**实际注入文本**计（含年龄头与截断提示，比 ZCode 只数正文更保守）；`autoRecallPerFileChars` 按整行裁，首行超限才硬切（不切代理对）。
- 路由：`autoRecallProvider/Model` → `autoExtractProvider/Model` → `agent.model.current()`。

**设置**

- `_settings.json` 从 `{version, enabled}` 扩成 `{version, enabled, autoRecall}`；`readSettingsState` 返回两个偏好，`writeSettingsState(cfg, patch)` 只写传入字段、保留其它字段。
- `readCfg()`：`c.configAutoRecall = c.autoRecall`，`toggle.autoRecall === false` 时有效值置 false（与 master 的「profile 硬关 + 页面只能再关」同构）。
- 1s 跨进程刷新同时同步 `autoRecall`；关闭时 `abortActiveRecalls()`；`afterToggle(false)` 也 abort 两类在途任务。
- `GET/POST /dsh-zcode-memory-api`：POST 接受 `{enabled?}` / `{autoRecall?}`，至少一个布尔，类型错误 400；light/full 快照带 `autoRecall` / `configAutoRecall` / `stateAutoRecall`。
- client：第二张卡「自动召回（ZCode 式）」，`recall.*` 中英文案；主开关关闭时仍可保存偏好但显示「不会运行」；`configAutoRecall:false` 时开关置灰。

**测试**

- `tests/auto-recall.mjs`（12 组）：注入形状与 next-step、预算/去重、短输入/斜杠/子代理跳过、换轮后返回丢弃、turn-stopping 撤回、选择器失败关键词兜底、设置页双字段互不覆盖 + 400 校验；审查补测：跨根同名（裸名冲突不猜、唯一键精确命中）、清单字符预算、claimed 后不再撤回、跨进程关 autoRecall abort、跨根镜像折叠。
- **外部审查收口（2026-12-07）**：A 清单体积（`autoRecallManifestChars` 默认 16k，描述截 160）、B 跨 scope 同名（清单键 `main:<scope>:<rel>` / `ext-<tag>:<scope>:<rel>`，裸名仅无冲突时兜底）、D 跨根镜像折叠、E1 compaction 清 `recalled`、E2 `maxTokens` 800、E3 测试两条、E4 README 隐私口径。
- `client-bundle` 增加「渲染两个开关、第二个是 recall」断言。
- `npm test` 29 套全绿（symlink 能力缺失那套 skip）。默认 `autoRecall:false`，既有测试行为不变。

**本机验收（2026-12-07）**

- profile `D:\DeepSeek-DSH\profiles\desktop\cordis.patch.yml` 已加 `autoRecall: true`。
- headless 隔离根实测（`D:\DeepSeek-Workspace\_recall-e2e`，已清理）：选择器走 magpie `apikeyfan/deepseek-flash`（input 243 tok），日志 `auto recall injected { files:['net-tools.md'], chars:160 }`，模型答案用上了召回正文。
- 桌面重启两次（第二次为加载 freeze/清单缓存等收尾改动；restart-button 只按版本号判 pending，同版本改动需手动再重启）：`GET /dsh-zcode-memory-api` 返回 `autoRecall:true, configAutoRecall:true, stateAutoRecall:null, counts.total:107 (75 read-only / 32 writable), extraReadRoots:1`。
- 注意：`_harness.mjs` 的端口发现偶尔在重启后 2 分钟内失败（`GET /` 探测不到 200），但宿主其实已起（`restart-button.log` + 具体端口可用）。临时脚本已删。

**未做（有意）**

- 不做「每根外部库独立召回开关」（当前只有一个 ZCode 根）。
- 不做后台「Dream」全库合并：插件的 autoExtract 已有 create/update/replace/forget 与清单去重，够用；全库扫描合并需要单独的调度与预算，另起版本。
- 不把召回塞进 `systemPrompt.context`：那会让每轮上下文快照变化、把其他段的快照一起重发；inbox 追加消息只增长历史，保留前缀。

## 35. v1.4.1：跨根镜像折叠收口（2026-12-07）

v1.4.0 发布后复查指出 D 项的落地版本仍**顺序相关**：自动召回里自写的 `seenFp` 依赖 `readScopes()` 的目录顺序（主 global → 主 project → fallback → 外部），而 `memory_recall` 的现成实现是无序的（`if (!prev || (prev.readOnly && !it.readOnly)) byFp.set(...)`）。

- 抽出模块级 `foldMirrorCopies(items)`（name + 正文指纹；可写副本一定替换只读副本，两个可写副本相同则留第一个），`memory_recall` 与 `autoRecall` 共用；删除自动召回里顺序相关的重复实现。
- E4 措辞补全：README 明说默认回退链 `autoRecallProvider/Model → autoExtractProvider/Model → 当前会话模型`，不配路由也会把清单发给会话模型；只有关 `autoRecall` 才不外发。
- 测试不变（`tests/auto-recall.mjs` 12 组 + `npm test` 29 套全绿）；版本 1.4.1，`RELEASE-NOTES-v1.4.1.md`。
- 发布：commit → push main（2080 代理）→ tag `v1.4.1` → `gh release create`；桌面重启加载。



## 36. v1.4.2：选择器改行号回答 + 截断抢救/重试（2026-12-07）

v1.4.0 的选择器让模型**抄唯一键**（`main:project:net-tools.md`），复查指出两条脆弱点：输出长度随路径深度/条目数增长；预算被思考模型（reasoning 与正文共用 `max_tokens`）吃光时 `finish=max-tokens` 会抛错、整段丢弃，静默退回关键词。

- **清单带行号**：`recallManifestLine(it, index)` 输出 `- #7 [project] main:project:net-tools.md (…)`；system 要求只回 `{"selected":[3,17]}`。输出从 60–100 token 降到 10–30，且与路径长度无关。
- **解析兼容两种**：`{"selected":[n]}`（行号，1-based）优先，`{"selected_memories":["<key>"]}` 仍可解析（旧格式/模型自行改回字符串时）；整数越界直接丢弃（不猜），字符串走原「唯一键优先、裸名仅无冲突兜底」。
- **截断抢救**：`streamLlmTurn` 在 `finish` 非 stop/tool-calls 抛错时给 error 附 `partial`（已收到的正文，property 只增不改）。`recallSelectionOf` 从半截 JSON 里只取**完整**元素——数组已闭合取括号内，否则取最后一个逗号之前；截断在数字中间（`{"selected":[1` 可能是 1 或 17）不采信，宁可少注入。
- **重试**：抢救出 ≥1 条直接用，不再花第二次调用；`finish=max-tokens` 且抢救为空时用双倍预算（800 → 1600）重试一次；其它错误直接抛给关键词兜底。输出不是 JSON 也抛错走兜底（原来会静默不注入）。
- 测试：`tests/auto-recall.mjs` 新增 L（行号命中 + 越界不猜）、M（partial 抢救不重试）、N（无 partial 双倍重试）、O（数字中间截断不猜）4 组，共 15 组；`npm test` 29 套全绿。
- 版本 1.4.2，`RELEASE-NOTES-v1.4.2.md`；README 机制/成本段补行号口径与「极端情况每轮最多两次调用」。
- 已知未做（本轮刻意）：清单输入侧的 provider 前缀缓存优化（按 key 稳定排序 + 已召回条目不删行），前提是确认网关透传 cache 指标。

## 37. v1.4.3：三路独立审查后的收口（2026-12-07）

三个只读审查子代理分别看「选择器路径」「设置/生命周期」「文档一致性 + 测试缺口」。确认并修复：

**设置与持久化**

- profile **未写** `autoRecall` 被误判成硬关闭：`readCfg` 原来用 `normCfg` 后的值，而 `DEFAULTS.autoRecall=false` → `configAutoRecall` 恒 false，设置页禁用且偏好传不进。改为 `explicitBool(config.autoRecall)`（null=没写）。
- `writeSettingsState` 读旧文件失败时只写本次字段 → 另一字段消失、读回 null → 关闭被静默回滚。改为缺失字段用当前有效值补齐（`fallback` 参数），POST 单点更新。
- 客户端两个开关的 `aria-checked`/下一次写入改用「已保存偏好」（`stateEnabled/stateAutoRecall ?? 有效值`），profile 压着时也能点回自己的选择。
- `stateSig` 加入文件内容（同 mtime/同长度的双字段翻转不再漏检）；注入前直读一次设置文件；关闭时 `abortActiveRecalls` 顺带撤排队消息（`recallIdleCleanups`）。

**自动召回**

- 异步 IIFE 补 `.catch`：注入阶段抛错（inbox 关闭/agent dispose）不再变成 unhandled rejection（实测 Node 会 EXIT=1）。
- `recallSelectionOf` 的半截 JSON 抢救改为状态机扫描：区分字符串内外，字符串必须闭合、数字必须被 `,`/`]`/空白收尾；`{"selected_memories":["build2],` 不再捞出 `build2`。
- 只对 `finish=max-tokens` 抢救/重试；失败调用的 partial 与「空数组 partial」不再被当成明确选择；两次尝试共享 `autoRecallTimeoutMs` 总时限。
- 清单一行为空时强行保留最新一条（预算配太小不再把功能静默关死）；`chars >= total-80` 直接跳过（预算死区不再每轮白调选择器）。
- `pendingIds` 改 `Map<id,{files,chars}>`：撤回未领取消息时回滚 `recalled` **与** `chars`。
- 字符串 token 先按名字/键解析，纯数字文件名（`2024.md`）不会被当成行号；`selected` 标量自动包数组、与 `selected_memories` 并存时优先非空。
- query 截 2000 字符再进选择器；system 的 "up to N" 跟随 `autoRecallMaxFiles`。
- 16 槽状态表改 LRU 并跳过 `inflight`/`pendingIds` 非空项；子代理会话不再建状态。

**文档/测试**

- 隐私口径补「本轮用户输入（query）也会发给选择器路由」；删除「无设置页/无内嵌 GUI」两条过期结论；`extraReadRoots` 消费方补自动召回；`dsh-llm` 依赖说明补选择器；套数 29→30。
- `tests/auto-recall.mjs` 15→23 组：新增 P（profile 默认 + 坏文件）、Q（撤回回滚 recalled）、R（关闭撤排队）、S（字符串内 `]`）、T（超小清单）、U（纯数字名）、V（失败 partial 不采信）、W（撤回回滚预算）；M/N/O 改为真实 `streamLlmTurn` 的 finish 路径；E 补「非 max-tokens 不重试」，H 补「空数组不兜底」，L 越界用例改用可被关键词命中的查询。
- `npm test` 30 套全绿；版本 1.4.3，`RELEASE-NOTES-v1.4.3.md`。

**已知未做（有意）**

- `ctx.llm.stream` 未显式传 `reasoningEffort`（宿主 schema 支持但各 provider 行为未验证，写错参数风险大于收益）；README 只建议选择器配非思考模型。
- `activeRecallAborts` / `recallIdleCleanups` 仍是模块级集合，多 profile 实例会互相 abort/清理；未引入实例级注册表。
- `_extract-state.json` 在关闭态仍按回合写游标（P3 旧取舍），未加节流。
- 清单输入侧的前缀缓存稳定化仍未做（需先确认网关透传 cache 指标）。

## 38. v1.5.0：结构 / CI / 索引容量 / 召回口径（2026-12-07）

**响应外部评审的六条扣分项**

- 分发断层：npm latest 仍是 1.1.2。v1.5.0 是 1.2.0 以来首次全量发布（本地已准备，npm 凭据待刷新）。
- 单文件 8,595 行 + 零 CI：拆成 `index.js` + `lib/` 13 模块；新增 `.github/workflows/ci.yml`（Node 20/22/24 × Ubuntu、Windows 22、双时区）+ `tools/check.mjs` + c8 覆盖率（lines 85.4% / funcs 86.9% / branches 71.8%）。
- 索引容量：`indexLine` 改为整行 ≤200 字符（原描述固定截 160），25k 预算可容纳约 120 条（原约 87）。
- 召回注入率：新增 `autoRecallSelector:"keyword"`（跳过模型、毫秒级）与 `autoRecallStats` 计数（GET/POST + `/memory status`），把「低注入率」从感觉变成可核对数字。
- 文档面：README 65 KB → 约 19 KB（快速开始 + 成本/限制速览），明细移到 `docs/CONFIG.md`、`docs/LIMITS.md`、`docs/VERIFICATION.md`。
- 抽取成本：接口与默认值不变，docs 明确压成本组合（便宜路由、`autoExtractToolAgent:false`、`autoRecallSelector:"keyword"`）。

**拆分要点（后续改代码先看这里）**

- `index.js` 只留 `name`/`inject`/`apply`/`promptMemo*`，其余按依赖单向排列：base → state/index-render → memory → write → settings-state → viewer → http → guards → tools → extract → autorecall → sections。
- **跨模块可变绑定必须放容器**：ESM 导入绑定只读，`sandboxHooks.grant/refresh`、`runtimeState.fileHint` 就是为此改的；新增跨模块可变状态照这个做。
- 拆分由 AST 脚本按顶层声明生成（acorn + eslint-scope），不是手工搬：注释/空行随声明走；模板字符串里的假声明（viewer 内联 JS）不会被误拆。
- 测试/CI：`npm run check` 拒绝裸包名 import；`npm run coverage` 本地跑 c8；CI 另跑 `npm pack --dry-run` 审计发布内容。

## 39. v1.6.0：MCP stdio 服务器（2026-12-07）

- `mcp.mjs`：用 `plugin.apply(mockCtx, cfg)` 捕获插件注册的工具，再以 MCP `tools/call` 转发——**同一份实现**，不复制写/读逻辑；mock 宿主下 settings API（`ctx.inject` 缺失，try/catch 跳过）、sandbox、抽取都不运行。
- 协议：stdio newline-delimited JSON-RPC 2.0；`initialize` 回显客户端 protocolVersion；工具清单用插件 `parameters` 当 `inputSchema`；资源 `memory://<scope>/MEMORY.md`。
- 关键坑：`readScopes()` 读的是归一化配置（`injectProject` 默认值由 `normCfg` 补），raw cfg 会让资源列举为空——mcp.mjs 里单独 `normCfg(cfg)` 一次。
- 生命周期：MCP 进程不注册 `session/event` 之外的东西；`autoExtract/autoRecall` 显式关掉（无宿主 LLM 路由）。stdin 关闭即退出；写操作串行（`queue.then`）避免读-改-写并发。
- 打包：`bin.dsh-zcode-memory-mcp` + `files` 含 `mcp.mjs`；`tools/check.mjs` 把它纳入零依赖 import 守卫。
- 测试：`tests/mcp-server.mjs` 真 spawn 子进程，覆盖 initialize/list/save/read/recall/status/resources/错误码；`npm test` 31 套。
- 发布凭据：npm 2026-09 起对 bypass-2FA token 直接 publish 会**自动转 staged publish**，`npm stage approve` 需要账号开启 2FA。2026-12-07 本机账号 `jiyicell` 仍是 2FA disabled，1.5.0/1.6.0 均已提交 GitHub，等 2FA 开启后 approve 或重发。

## 40. 2026-12-07 审查修复（v1.6.0 工作树）

四路只读审查（MCP/TOTP、lib 拆分、autoRecall/索引、安全/CI）后的收口；`npm test` 34 套全绿、`npm run check` 51 文件通过。工作树未提交、未提升版本。

**MCP（mcp.mjs）**

- P0：stdin 一行 `null` 直接崩进程 → line handler 先校验 JSON-RPC 对象（非 null/非数组），坏形态回 -32600；queue 链加 catch，单条坏消息不再杀进程。
- 通知不再回响应（`id:null` 仍按请求处理）；initialize 只回支持的 protocolVersion；缺 jsonrpc/method 回 -32600。
- 未知工具 / arguments 非对象 → -32602；未知参数/缺值 exit 2；支持 `--flag=value`。
- `--extra-root` 真正实现（可重复，与 env 合并）。
- resources：URI 带目录哈希（cwd/fallback/external 不再撞 URI）；每次读 `_settings.json`（关闭/坏文件 → 空列表，read → -32002）；读取改用 `readText`（GBK/BOM/symlink/8MB）。
- 新增 `tests/mcp-hardening.mjs`。

**写/读守卫**

- Windows UNC 别名（`\\localhost\C$\…`、`\\?\C:\…`、`\\.\C:\…`）先归一成盘符路径再 realpath；关闭态/只读/子代理的 UNC 直写不再因 `paths.length===0` 被放行。
- `memory_delete` 补 `assertInside` + lstat 拒绝 symlink/junction（update 早就有）。
- description 写侧/读侧统一 500 字符上限（读侧不挤正文预算）。

**索引/召回**

- `indexEpoch` 改全局单调 seq：32 槽淘汰后不再回绕命中旧冻结文本。
- agent memory 直写纳入 post-execute bump roots（开启 agentMemory 时会话内立即可见）。
- native newest 的 `linkLines` 只数本地可解析链接；`indexLine` 对 title 也做 ≤200 预算并防代理对截断。
- 测试：index-freeze 新增 33 sid + agent memory；index-truncate 新增外部链接；index-budget 新增长标题/emoji。

**工程**

- `tools/check.mjs`：剥注释；覆盖 require/createRequire/变量 import/模板 import；client.js 的 `require("react")` 白名单；files 增 cordis.patch.yml 与 bin 目标；tests 目录每个套件必须在 `scripts.test`。
- `tests/guard-hardening.mjs`：UNC 归一、关闭态 UNC 直写拒绝、delete junction、rel `../` 真实文件、description 20 万字符。
- 已知仍未修（上一轮 P2）：autoRecall items 60s 缓存不失效、LRU 活跃判定、stats 撤回不回滚、inbox.remove 返回值、compaction+inflight、`_extract-state.json` 不在控制面拒绝清单、`--export` 固定 tmp 路径、stateSig 读大文件。

**工作树异常**：本轮开始前有并发会话把 `tests/totp.mjs` 删除、`package.json` 从 1.7.0 还原到 1.6.0，但保留 `mcp.mjs`/`lib/totp.mjs`。本轮已恢复测试并统一接线；提交前确认没有其它会话继续写同一批文件。

**四路复核后的追加修复（同日）**

- settings：`readSettingsState` 把「字段存在但非布尔」（`"false"`/0/null）判为 `invalid`，MCP 与启动都 fail-closed；`boolFlag` 支持 `--global=false` 等。
- MCP：resources list/read 同口径 lstat（目录/symlink 不再列出）；无 id 的结构无效请求也回 -32600；`settingsDisabled` 用 `scopedCfg.memoriesRoot`。
- UNC：`isLocalHostName` 认 `networkInterfaces()` 的本机 LAN IP/IPv6，且不再用 host 第一段（`\\127.evil.com` 不再误映射）；guards 对未映射的 admin-share UNC 在关闭/只读/子代理态 fail-closed，控制面文件任何状态拒绝；`_extract-state.json` 纳入控制面比较。
- 索引：`indexLine` 超长 slug 明确允许 >200（删除不可达硬截），char-only 超限也按本地链接精算 `linkLines`，`keptLinks` 复用 `picked.byAge`；`safeSliceChars` 统一到 base。
- description：读侧 cap 但**不计入正文预算**（注释与实现统一）；`memory_update` 省略 description 时也 cap 旧值。
- check：`import("x",)`/`import("x", {...})`、动态 require、`createRequire` 标识符均能拦住；非 g 正则避免 lastIndex。
- 测试：guard-hardening 增加 LAN IP/writeEnabled/子代理 UNC、root-as-UNC、读侧 legacy description；mcp-hardening 增加 settings 类型与 id:null；index-budget 增加长 slug；index-truncate 增加 char-only；CI 标签改 34 套。
- 复核结论：四路均无 P0；原 P0/P1 全部确认修复，复核新发现的 P1（UNC LAN IP）已修并补测试。剩余为已知旧 P2（autoRecall 缓存/LRU/stats/inbox、`--export` tmp、stateSig/readUtf8Strict 无上限、`createRequire` 别名等 check 极端变体）。

**TOTP 移除（2026-12-07 晚，安全审查）**

- `npm_totp` / `--set-npm-totp` / `lib/totp.mjs` / `tests/totp.mjs` 已全部移除，`mcp.mjs` 回到只暴露 8 个 `memory_*` 工具。
- 理由：TOTP secret 一旦配在本机，任何能调用 MCP 的 agent 都能拿到 npm 账号的 6 位码；与 npm token 组合等于把「发布」交给模型，绕过 2FA 的「人必须在场」。密钥文件在 Windows 上也拿不到 0600。
- npm 发布改为人工 `--otp`，或仅在 CI secret 里配置；记忆插件不持有 2FA 材料。
- GitHub tag/release v1.7.0 已改写到移除后的 commit；npm 1.7.0 是发布中断后异步补齐的包（仍含 TOTP），已撤回并改发 **v1.7.1**（npm 不允许撤下后 24h 内重发同版本）。
