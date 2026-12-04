# dsh-zcode-memory

[![npm](https://img.shields.io/badge/npm-not%20published-lightgrey)](https://www.npmjs.com/package/dsh-zcode-memory)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.1--rc.5-4B32C3)](https://github.com/deepseek-ai)

在 DeepSeek Harness 里**读写** ZCode / WorkBuddy 的文件式长期记忆（零依赖、无构建）。

## 机制

| 层 | 做法 |
|---|---|
| 索引 | `~/.zcode/cli/memories/{global,projects/<slug>-<hash>}/memory/MEMORY.md` 注入 `systemPrompt.section`（order 8900、`interpolate:false`）；去 `.md` 链接、按行截断、项目优先分配预算 |
| 打开 | `memory_read`：索引里点名的条目直接按名字/标题打开（支持部分匹配），对齐 ZCode「看索引 → 读文件」的主通路 |
| 召回 | `memory_recall`：Intl.Segmenter 分词 + 2-gram 兜底 + 同义词，title×4 / name×5 / description×3 / body 命中；按命中位置取窗口，带 `updated`/`ageDays`/`stale`/`truncated`/`score` |
| 定位 | `sha256(cwd)` 前 16 位 → `<slug>-<hash16>`（扫描 `projects/*-<hash>`，不依赖前缀）；子目录向上回溯；`fallbackCwd` 读兜底 |
| 写入 | 一个事实一个 `.md` + `MEMORY.md` 一行；frontmatter `name/description/metadata.type/originSessionId`；原子写 + 目录锁 + 索引同步；删除只归档 `_archive/` |
| 自愈 | `memory_reindex`：补缺索引行、删悬空行、报近重复（2-gram Dice），默认 dry-run |
| 主动记忆 | `tools/post-execute` 追加一次模型可见的检查上下文（`autoRemember`，每会话 60s 一次），模型自己判断 `memory_save`/`memory_update`；不需要用户说“记住” |

## 工具

| 工具 | 作用 |
|---|---|
| `memory_read` | 按名字/标题打开正文（索引里看到哪条读哪条；部分匹配、近似建议） |
| `memory_recall` | 不确定名字时按 title/description/关键词检索 |
| `memory_save` | 新建记忆并写入索引行 |
| `memory_update` | 更新正文/描述/标题/类型，保留原 `originSessionId` 与索引标题 |
| `memory_delete` | 归档到 `_archive/`（不硬删）并移除索引行 |
| `memory_list` | 列出当前 workspace 可见记忆 |
| `memory_status` | 目录、文件数、索引行、断链 |
| `memory_reindex` | 索引自愈：补缺行、删悬空行、报近重复（默认 dry-run） |

## 命令

交互式 profile（TUI / 桌面）里可直接用 `/memory`，不经过模型、不花 token：

| 命令 | 作用 |
|---|---|
| `/memory` / `/memory list` | 列出当前工作区可见记忆（标题、摘要、日期） |
| `/memory search <关键词>` | 按关键词搜索，返回 top-5 正文 |
| `/memory read <名字或标题>` | 打开一条记忆的正文 |
| `/memory projects [工作区]` | 列出所有工作区记忆，或某个工作区的文件树 |
| `/memory read <工作区>/<标题>` | 跨工作区打开一条记忆 |
| `/memory export` | 生成静态 HTML 查看器（所有工作区 + 全局，左侧列表/搜索 + 右侧正文），浏览器打开 |
| `/memory status` | 记忆目录、条数、索引行数 |

更新/删除也接受**索引标题**（不必先 `memory_list` 找 slug）：`memory_update({name:"索引标题"})`、`memory_delete({name:"索引标题"})`；标题有歧义时只报候选、不动文件。

## 实测

- 69 条记忆索引 6,813 字符全量注入（默认预算 12,000）
- `screencap` 在第 4,531 字符的正文里也能命中并回显
- 子目录继承父项目记忆；CJK 目录名按 ZCode 规则回落 `project-<hash>`
- 召回（合成集）：失败样本 top1 6/7、top3 7/7；正常样本 top1 7/8、top3 8/8
- 真实会话（DSH headless）：模型按注入索引直接 `memory_read("GitHub 推送网络绕行")`，一次读对；"记住 pnpm" 类指令会先查重再 `memory_save`，结构与 ZCode 写出的记忆一致
- 2026-12-05 真实 headless 回归：索引→`memory_read` 4/4（WebGL、听书书架、去重、45 天陈旧记忆）；保存/更新/删除/跨会话读取全通过；注入段带本地日期后，保存的绝对日期正确（此前会写成前一天）
- `/memory` 命令的 list/search/read/status 全部通过；`memory_update`/`memory_delete` 可直接用索引标题定位（实测 3 步完成更新，此前要 `memory_list`→`memory_read`→`memory_update`）
- 主动记忆实测：查 `py -3.9` / 裸 `python` 指向这类非显然事实时，模型在无人要求的情况下自己 `memory_save` 了一条「本机 Python 环境指向」；列目录这种一次性任务没有误存
- `/memory projects` 跨工作区列表 + `/memory read <工作区>/<标题>` 实测通过
- `/memory export` 生成 69 条记忆的静态 HTML（左侧工作区/搜索 + 右侧正文）；Chrome headless 截图验收布局正常
- 同轮 prompt cache 稳态 96–98%

## 安装

```bash
dsh plugin --profile <profile> add D:/DeepSeek-Workspace/dsh-zcode-memory
```

> `headless` / `dsh-tui` 可直接用 CLI 安装（本机已验证）。`desktop` profile 由 Electron 独占，CLI 会拒绝；需在桌面版插件 UI 安装，或手动在 `profiles/desktop/package.json` 的 `dependencies` 和 `dsh.profile.bundles` 里加 `dsh-zcode-memory`，再重启桌面版。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `memoriesRoot` | `~/.zcode/cli/memories` | ZCode 记忆根目录 |
| `injectGlobal` | `true` | 注入全局索引 |
| `injectProject` | `true` | 注入项目索引 |
| `indexBudgetChars` | `12000` | 索引上限；**0 = 不限制** |
| `recallTopK` | `3` | 默认返回条数（上限 10） |
| `recallBodyChars` | `4000` | 单条正文上限，按命中位置取窗口 |
| `recallTotalChars` | `10000` | 一次 recall 的总字符上限 |
| `minScore` | `3` | 低于此分不返回 |
| `fallbackCwd` | `""` | 当前 cwd 找不到项目记忆时，读取退回此路径 |
| `writeEnabled` | `true` | 写入总开关；关掉即退回纯只读 |
| `autoRemember` | `true` | 工具执行后追加一次“检查是否值得记忆”的模型可见上下文（每会话 60s 一次）；关掉即只靠注入指令 |

profile 配置示例：

```yaml
- id: zcode-memory
  config:
    fallbackCwd: D:/zcode文件
    recallTopK: 5
```

## 限制

- **无后台 LLM 抽取器**：不在 `turn/end` 另跑一次抽取模型；靠注入段指令 + `tools/post-execute` 的 `autoRemember` 提示，让模型在正常回合里自己判断并 `memory_save`。实测偏好类与工具事实类都能主动保存，一次性任务不误存。
- **无设置页**：DSH 的设置表单只从插件导出的原生 Schemastery `Config` 自动生成，零依赖插件（不能 `import` schemastery）无法提供；改 profile config。
- **无内嵌 GUI**：`/memory export` 提供静态 HTML 查看器（所有工作区 + 搜索 + 正文预览），但不是 ZCode 设置页那种内嵌面板；内嵌面板需要单独的 DSH client UI 插件。
- **召回以「索引 + memory_read」为主**：口语直查 `memory_recall` 的 top-3 约 70–85%，靠索引标题辨认 + 模型改写查询兜底；不是向量检索。
- 同一 query 不去重：重复调用会重复返回。
- 哈希：Windows 下路径小写 + 反斜杠；macOS/Linux 保留原大小写（与 ZCode `zcode.cjs` 一致）。

## 交接

工程细节、踩坑、测试与审查流程见 [HANDOFF.md](./HANDOFF.md)。
