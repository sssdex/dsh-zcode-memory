# HANDOFF — dsh-zcode-memory

> 交接文档。最后更新：2026-12-04。状态：读取层 + 写入层已实现，待最终复核后发布。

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
| 按需召回 | ✅ | `memory_recall`：分词 + 同义词 + 标题加权 + 命中位置取窗口 |
| 项目定位 | ✅ | `projects/*-<hash16>` 后缀匹配，子目录向上回溯，`fallbackCwd` 兜底 |
| 写入 | ✅ | `memory_save / update / delete`：原子写 + 目录锁 + 索引同步；经三轮审查 + 终验，可日常使用 |
| 生命周期 | ✅ 基础 | 删除只归档 `_archive/`；无自动去重/合并/过期 |
| 查询/诊断 | ✅ | `memory_list` / `memory_status`（文件数、索引行、断链） |
| 自动抽取 | ❌ | 未实现会话边界自动记忆；靠模型主动调 `memory_save` |
| 设置 UI | ❌ | 只有 profile config，无设置页 |
| 语义检索 | ❌ | 关键词/同义词，不是向量；口语召回约 60–85%，靠模型改写查询兜底 |
| 会话去重 | ❌ | 同一 query 可重复召回（结果确定但费 token） |

**判定**：读取层约 ZCode 的 60–65%；写入层协议级 bug 已清零（P0/P1 全修、终验 6 项 PASS），可日常使用；整体约 **50–55%**。距离"完全复刻"还差**自动抽取 + 语义召回 + 设置页**。

## 3. 架构与文件

```
dsh-zcode-memory/
├── index.js          # 全部逻辑（读 + 写），约 1000 行，零依赖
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
| 注入 | `apply` 内 `ctx.systemPrompt.section` |
| 写入 | `slugify` `renderMemory` `upsertIndexLine` `atomicWrite` `withLock` `resolveWriteDir` |
| 工具 | `memory_recall` + `registerWriteTools`（save/update/delete/list/status） |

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

## 6. 测试与审查流程（重要）

**所有测试、召回评估、代码审查都交给子代理执行，主会话只接收结论**，避免长上下文。

### 测试脚本（临时目录，不入库）

| 脚本 | 用途 |
|---|---|
| `C:\Users\Lenovo\AppData\Local\Temp\zc-e2e\wtest.mjs` | 写入层：save/update/delete/list/status、frontmatter、索引同步、归档、断链、开关 |
| `C:\Users\Lenovo\AppData\Local\Temp\zcs-shmoke2.mjs` | 读取回归：索引全量、子目录、screencap、{{}}、配置边界、N1–N6 |
| `C:\Users\Lenovo\AppData\Local\Temp\zc-e2e\eval-recall.mjs` | 召回评测：7 个失败样本 + 8 个正常样本，输出 top1/top3 |
| `C:\Users\Lenovo\AppData\Local\Temp\zc-e2e\run-round1.sh` | 4 个真实 headless 场景，事件流落 `zc-e2e/round1/` |

复跑：
```bash
node --check "D:/DeepSeek-Workspace/dsh-zcode-memory/index.js"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-e2e/wtest.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zcs-shmoke2.mjs"
node "C:/Users/Lenovo/AppData/Local/Temp/zc-e2e/eval-recall.mjs"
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
| 召回（合成） | 失败样本 top1 4/7、top3 6/7；正常样本 top1 7/8、top3 8/8 |
| 召回（真实会话） | 模型改写查询后 5/5 top-1；中文口语直查约 50–60% |
| 单次 recall | 默认 topK=3、单条 4000、总量 10000 |
| 缓存 | 同轮稳态 96–98%；写入记忆时整个 system 前缀失效（索引在第 121 字符处） |

## 8. 未完成 / 路线图

**v0.2（读取层收尾）**
- 自动抽取：依赖 DSH 是否暴露 `turn/end` hook；有则做后台子代理，无则只保留显式 `memory_save`
- 会话内去重：同 query 结果缓存，结果标注"已返回过"
- 中文 2 字查询：2-gram 权重/阈值单独放宽
- `score` 已在输出里，观察模型是否用它过滤假阳性

**v0.3（更接近 ZCode）**
- 语义召回：小模型 JSON selector（对齐 ZCode 的 `selector`，一次调用 ≤5 条，排除已读）
- 索引重整：`memory_reindex` 从文件重建 MEMORY.md、近重复报告、dry-run
- 设置页：`SettingsForms`（需 >0.1.7 的 API）
- 年龄警告：召回时对 >30 天记忆提示"时间点观察，需验证"

**明确不做**
- 不 fork memory-palace 另起 schema（会与 ZCode 协议永久分叉）
- 不硬删记忆（只归档）

## 9. 发布路径

1. `git init` + `.gitignore` + 补 `repository/keywords` + README 徽章
2. `gh repo create sssdex/dsh-zcode-memory --public --source . --push`
3. topics：`dsh-plugin`、`deepseek-harness`、`dsh`、`memory`、`zcode`
4. dsh-market 收录：先查 `D:\DeepSeek-DSH\profiles\desktop\node_modules\dshmarket` 的索引源；再按规则走 awesome 列表 PR / npm / topic
5. npm 发布仅在 `npm whoami` 成功且无需 OTP 时执行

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

## 11. 终验结论（2026-12-04）

三轮子代理审查（同一 agent 复用）后终验 6 项全 PASS，回归全绿，无新引入问题。

| 项 | 结果 |
|---|---|
| `memory_recall` 输出 schema（走 `validateJsonSchemaValue`，与 DSH `createSuccessResult` 同一层） | PASS，4 种返回全过，无 `originSessionId` |
| 折行 description 续行（`  D:\...`） | PASS，69 条空更新零丢失；唯一 diff 是旧 YAML 把 ` #20569` 当注释、新解析补全（改善） |
| fpc 目录名（CJK / 48 截断） | PASS，与 `zcode.cjs` 一致 |
| `memory_status` 认 `*` 索引行 | PASS |
| `memory_update` 非法 type | PASS，报错且不落盘、锁释放 |
| `originSessionId` 补/留 | PASS，缺失补当前会话、已有保留 |

回归：`wtest` 17/17、`smoke` 24/24、召回 top1 4/7 / top3 6/7（正常 7/8、8/8）。

**结论：可以日常使用（含写入）。** 已知弱点仅「公司网络连不上代码托管站」目标排第 5（既有，非回归）。

## 12. 新会话如何接手

1. 先读本文件 + `README.md`，再看 `index.js` 顶部注释。
2. 代码在 `D:\DeepSeek-Workspace\dsh-zcode-memory`，已 symlink 装进 headless profile，改文件即生效。
3. 跑基线（路径见 §6）：`wtest.mjs`、`zcs-shmoke2.mjs`、`eval-recall.mjs`。注意这三个脚本**直接调 execute()，会绕过 DSH 的输出 schema 校验**——改 output 后必须另用 `validateJsonSchemaValue` 验一遍（这是曾经漏掉 P0 的地方）。
4. 下一优先级：自动抽取（先确认 DSH 是否暴露 `turn/end` hook）→ 语义 selector → 设置页 → 会话去重。
5. 发布前：`git init`、补 `package.json` 的 repository/keywords、README 徽章、建仓、topics、dsh-market 收录（§9）。
6. 测试与审查一律交子代理，同一迭代复用 2–3 次，主会话只收结论（§6）。

## 13. 交付清单

- [x] 读取层（索引注入 + recall + 项目定位 + 子目录 + wikilink + GBK）
- [x] 写入层（save/update/delete/list/status + 原子写 + 锁 + 索引同步 + 归档）
- [x] 三轮子代理审查 + 终验通过
- [x] `HANDOFF.md` / `README.md` / `LICENSE`
- [ ] git 仓库与 GitHub 发布
- [ ] dsh-market 收录
- [ ] 自动抽取 / 语义召回 / 设置页（v0.2–v0.3）
