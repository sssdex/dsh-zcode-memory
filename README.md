# dsh-zcode-memory

[![npm](https://img.shields.io/npm/v/dsh-zcode-memory)](https://www.npmjs.com/package/dsh-zcode-memory)
[![tests](https://github.com/sssdex/dsh-zcode-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/sssdex/dsh-zcode-memory/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/sssdex/dsh-zcode-memory/blob/main/LICENSE)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.2--rc.3-4B32C3)](https://github.com/deepseek-ai)

**给 AI harness 用的本机 Markdown 长期记忆。**
一个目录，DSH 插件和 MCP 客户端共用；可独立运行，不绑定 ZCode。

> 不是向量数据库，不是云服务——就是你能打开、能 grep、能 git、能备份的 Markdown 文件，
> 加上让它自动工作的索引、召回和写入引擎。

## 为什么值得装

- **记忆归你**：一条记忆一个 `.md`，`MEMORY.md` 是索引。人类可读、可编辑、可 `git diff`、可丢进任何同步盘；换工具不迁移，复制目录就行。
- **一个引擎，两个出口**：同一份代码既是 DSH 插件（注入/抽取/召回/设置页），也是标准 **MCP stdio 服务器**（ZCode、Claude Desktop、Cursor 等任何 MCP 客户端直接调 8 个工具）。不是桥接、不是同步——两边读写的是同一个目录、同一份实现。
- **不绑定某个 harness**：`memoriesRoot` 只是参数，`--root D:/xxx/memories` 指向哪都行；DSH/ZCode/WorkBuddy 只是消费者，没有 ZCode 也能独立跑。
- **token 花在刀刃上**：索引常驻、正文按需；索引按会话冻结，写记忆不会在会话中途重发 prompt 前缀；自动召回的选择器只回行号（约 10–30 token）。
- **写入有边界**：UNC/LAN IP 别名、junction、symlink、敏感段、控制面文件、子代理、只读模式都被守卫；GBK/BOM/CRLF 不会被静默重编码。
- **可按 Agent 预设隔离**：设置页可关闭指定预设的记忆访问；该预设不注入记忆、不自动召回或抽取，`memory_*`、`/memory`、落到记忆目录的原生 `read/grep/glob` 与直写都被拒绝，已有沙箱授权立即撤销。
- **能自愈**：`memory_reindex` 补缺行、删悬空行、报近重复；与 ZCode 并发写同一库时用乐观并发检查，不丢外部追加的行。

## 测试与验证

不是「有测试」，是这些数：

| 项 | 值 |
|---|---|
| 测试套数 | **35 套**（串行 `npm test`，任一失败即中止） |
| 测试代码 | **8,112 行**（对 9,668 行源码，测试/源码 ≈ 0.84） |
| 覆盖率 | **lines 85.43% · functions 86.89% · branches 71.89%**（c8，含子进程插桩） |
| CI | **5 个 job 全绿**：Node 20/22/24 × Ubuntu + Windows 22，`TZ` 分 UTC 与 Asia/Shanghai |
| 运行时依赖 | **0**（`dependencies` 字段为空，无构建步骤） |
| 代码检查 | `node tools/check.mjs`：语法 + 零依赖 import 守卫 + `files`/`bin` 完整性 |
| 发版前 | `npm pack --dry-run` 审计包内容 |

测试是针对真实踩过的坑写的，不是覆盖率填充：`append-race`（子进程追加 vs 200 次 save，0 丢失；旧实现丢 17 行）、`sandbox-grants`（授权生命周期）、`index-freeze`（索引冻结）、`mcp-hardening`（协议错误帧）、`guard-hardening`（UNC 别名绕过）、`sensitive-path`（敏感段拒绝）、`resume-recovery`（会话恢复不重抽）。

CI 配置见 [`.github/workflows/ci.yml`](https://github.com/sssdex/dsh-zcode-memory/blob/main/.github/workflows/ci.yml)，可在 [Actions](https://github.com/sssdex/dsh-zcode-memory/actions) 查历史。

## 它到底能做什么

| 能力 | 说明 |
|---|---|
| 索引常驻上下文 | `MEMORY.md` 注入 system/context，默认 200 行 / 25k 字符，超限按 mtime 保留最新 |
| 按名打开 | `memory_read`：索引里看到哪条读哪条，支持部分匹配与近似建议 |
| 关键词召回 | `memory_recall`：分词 + 同义词 + IDF + 时效，不是向量检索 |
| 自动抽取 | 回合结束后台整理事实（真 tool-calling 记忆代理，5 分钟合并窗口） |
| 自动召回 | 每轮输入后用轻量选择器挑 ≤5 条正文推进下一步；可切纯本地关键词模式 |
| 原地写入 | save/update/delete，一个事实一个 `.md` + 索引行；删除只归档不硬删 |
| 多 scope | project / global / fallbackCwd（只读次级）/ extraReadRoots（外部只读）/ agent memory |
| 设置页 | 桌面版「设置 → 记忆（ZCode 记忆）」：总开关、自动召回、全库清单、搜索、展开正文 |
| `/memory` 命令 | 不经过模型、不花 token：list/search/read/projects/export/status |
| MCP 出口 | 8 个工具 + `memory://…/MEMORY.md` 资源；`--extra-root`/`--read-only`/`--pretty` |
| 可观测 | `memory_status`、`_extract-state.json`：抽取/召回/断链/跳过原因 |
| 自愈 | `memory_reindex` 默认 dry-run；索引与正文不一致可一键修复 |

## 和同类记忆插件比

按「装它需要什么」排序（数据抓于 2026-12-07）：

| 插件 | 存储 | 额外依赖 | 常驻索引 | 出口 |
|---|---|---|---|---|
| `@zilliz/memsearch-dsh` | Markdown + Milvus 影子索引 | **Python + uv + ONNX bge-m3（558 MB）+ Milvus** | 无（只 pre-step 提示） | DSH skill |
| `hindsight` | Postgres + pgvector | **Docker / pip 服务 + LLM Key** | 无（每轮召回注入） | 8 个 harness |
| `dsh-mnemon` | 文件 + SQLite + 9 家 Provider | **须 `npm i -g @mnemon-dev/mnemon` 另装 CLI** | 有（USER.md/MEMORY.md） | 跨 Agent |
| `@kenz1117/dsh-engram` | SQLite 三库 + FTS5 + 本地向量 | 无原生依赖（WASM 嵌入引擎随包，约 7.5 MB） | 有（画像常驻） | DSH |
| `meow-memory` | `node:sqlite` 七层表 | 无 | 有（首轮快照 + 每消息命中） | DSH |
| `sage-mem` | Markdown | `zod`（1 个） | 有 | DSH + 只读 MCP |
| `dsh-engramory` | Markdown | **0** | 有（变了才发） | DSH |
| `dsh-fish-memory` | 每会话 JSON | **0** | **无**（命中才注入） | DSH |
| **本插件** | **Markdown + 索引** | **0** | 有（按会话冻结） | **DSH 插件 + 任意 MCP 客户端** |

它的差异点不是「功能更多」，是这三件事的组合：

1. **数据形态可接管**：一条记忆一个 `.md`，`MEMORY.md` 是索引——`git diff`、`grep`、Obsidian、任何编辑器都能直接读改。SQLite/向量库类做不到这一点，代价是语义检索能力。
2. **同一目录、同一份代码，插件与 MCP 双出口**：不需要额外同步服务，也不会出现「插件里存了、MCP 里看不到」。上面 9 个里同时做到「零依赖 + 双出口 + 索引常驻」的只有这一个。
3. **写守卫到文件系统别名层**：`\\localhost\C$`、LAN IP、junction、`\\?\Volume` 等别名先归一；关闭/只读/子代理态对 UNC 管理共享 fail-closed；`_settings.json`/`_extract-state.json` 任何状态都拒绝直写。

> 它不是向量检索：召回是关键词/同义词/IDF 打分，口语直查 top-3 约 70–85%；索引标题辨认 + `memory_read` 仍是主通路。需要语义检索时可以开自动召回的模型选择器，但这会多一次模型调用。

## 快速开始

### 1) 作为 DSH 插件

```bash
# npm（推荐）
dsh plugin --profile <profile> add dsh-zcode-memory
# 或 GitHub 默认分支 HEAD
dsh plugin --profile <profile> add github:sssdex/dsh-zcode-memory

# 或本地开发（本仓库）
dsh plugin --profile <profile> add D:/DeepSeek-Workspace/dsh-zcode-memory
```

最小配置（profile 的 `cordis.patch.yml`；`id` 必须是入口导出的 cordis name，不是包名）：

```yaml
- id: zcode-memory
  name: dsh-zcode-memory
  config:
    memoriesRoot: ~/memories   # 记忆根，指向任意目录
    autoRecall: true           # 可选：每轮自动召回（多一次选择器调用）
```

> 已有的 ZCode/WorkBuddy 记忆：把 `memoriesRoot` 改成 `~/.zcode/cli/memories` 即可直接复用，格式逐字符兼容。

重启 DSH 后：索引常驻上下文（默认 200 行 / 25,000 字符），模型按标题直接 `memory_read`；8 个 `memory_*` 工具 + `/memory` 命令；回合后台抽取；桌面版设置页可开关与查看全库。

### 2) 作为 MCP 服务器（ZCode / Claude Desktop / Cursor）

```bash
# 从 npm（bin 只有一个，npx 会自动选中）
npx -y dsh-zcode-memory --root ~/memories --cwd .

# 或仓库内直接跑
node mcp.mjs --root ~/memories --cwd .
```

ZCode（`~/.zcode/cli/config.json` 的 `mcp.servers`）：

```json
{
  "zcode-memory": {
    "command": "npx",
    "args": ["-y", "dsh-zcode-memory", "--root", "/home/you/memories", "--cwd", "/home/you/project"]
  }
}
```

Windows 用 `node` + 绝对路径更稳，避免 npx 每次解析：

```json
{
  "zcode-memory": {
    "command": "node",
    "args": ["D:/DeepSeek-Workspace/dsh-zcode-memory/mcp.mjs", "--root", "D:/DeepSeek-DSH/memories", "--cwd", "D:/zcode文件"]
  }
}
```

MCP 进程只响应显式工具调用，不做后台抽取/召回（没有宿主 LLM 路由）。

### 3) 只跑记忆引擎（不需要 DSH 宿主）

```bash
npx -y dsh-zcode-memory --root ./memories --cwd .
```

只要 Node 18+。不需要装 DSH、不需要装 ZCode——`mcp.mjs` 不 import 宿主，引擎是纯 ESM。

## 机制

细节与全部配置项见 **[docs/CONFIG.md](https://github.com/sssdex/dsh-zcode-memory/blob/main/docs/CONFIG.md)**，这里只列主干：

| 层 | 做法 |
|---|---|
| 规则段 | `# Memory` 等规则注册为 `systemPrompt.section`（`zcode-memory-rules`）；文本只依赖配置/cwd/preset/工具集，会话内恒定 |
| 索引 | `MEMORY.md` 注入 `systemPrompt.context`（user 快照）。**默认按会话冻结**（`indexRefresh:"session"`）：只有新会话、compaction、本会话写记忆成功后才重读，避免中途重发前缀 |
| 召回 | `memory_recall`：分词 + 同义词 + IDF + 时效；门槛用相对匹配率（`minMatchRatio`），不是绝对分 |
| 自动召回 | 真人输入后把清单交给轻量选择器，**只回行号**（约 10–30 token），最多挑 5 条正文 prepend 到 next-step；截断时抢救完整行号、失败退回关键词 |
| 定位 | `sha256(cwd)` 前 16 位 → `<slug>-<hash16>`；默认精确哈希，`ancestorLookup:true` 才向上回溯 |
| 写入 | 一个事实一个 `.md` + `MEMORY.md` 一行；原子写 + 目录锁 + 索引同步；删除只归档 `<project>/_archive/` |
| 自动抽取 | 回合结束后台跑真 tool-calling 记忆代理（`memory_list/recall/read` 三只读工具），输出 create/update/replace/forget |
| 写授权 | `sandboxPolicy.registerWritableRoot`；默认只授当前项目 + global + agent memory 目录，写入成功后立即补授 |
| 可观测 | `_extract-state.json` 记游标/失败/毒丸/积压；`memory_status` 与 `/memory status` 展示 |

## 工具

| 工具 | 作用 |
|---|---|
| `memory_read` | 按名字/标题打开正文（索引里看到哪条读哪条；部分匹配、近似建议） |
| `memory_recall` | 不确定名字时按 title/description/关键词检索 |
| `memory_save` | 新建记忆并写入索引行 |
| `memory_update` | 更新正文/描述/标题/类型，保留原 `originSessionId` 与索引标题 |
| `memory_delete` | 归档到 `<project>/_archive/`（不硬删）并移除索引行 |
| `memory_list` | 列出当前 workspace 可见记忆 |
| `memory_status` | 目录（`dir`/`scope`/`readOnly`/`external`/`fallback`/`anchor`）、文件数、索引行、断链 |
| `memory_reindex` | 索引自愈：补缺行、删悬空行、报近重复（默认 dry-run） |

## MCP 服务器参数

- `--root <dir>` / `--cwd <dir>`：记忆根与工作区（也可用 `ZCODE_MEMORY_ROOT` / `ZCODE_MEMORY_CWD`）；
- `--extra-root <dir>`：额外**只读**根，可重复（或 `ZCODE_MEMORY_EXTRA_ROOTS` 传 JSON 数组）；
- `--fallback-cwd <dir>`：只读回退工作区；`--read-only` 关闭写入（写工具仍在列表里，调用返回 `writeEnabled=false`）；`--global` 开启 global scope；
- 省 token 的默认值：结果 minify（`--pretty` 恢复缩进）；`memory_list` 默认 `brief:true` + `limit:50`（最大 200，整页 ≤45,000 字节）；`memory_status` 默认摘要（`detail:true` 看全量）；`resources/read` 按 25,000 字符且 ≤45,000 字节封顶。

资源：各 scope 的 `MEMORY.md` 以 `memory://<scope>/MEMORY.md` 暴露（`resources/list` / `resources/read`）。

## 命令

交互式 profile（TUI / 桌面）里可直接用 `/memory`，不经过模型、不花 token：

| 命令 | 作用 |
|---|---|
| `/memory` / `/memory list` | 列出当前工作区可见记忆（标题、摘要、日期） |
| `/memory search <关键词>` | 按关键词搜索，返回 top-5 正文 |
| `/memory read <名字或标题>` | 打开一条记忆的正文 |
| `/memory projects [工作区]` | 列出所有工作区记忆，或某个工作区的文件树 |
| `/memory read <工作区>/<标题>` | 跨工作区打开一条记忆 |
| `/memory export` | 生成静态 HTML 查看器（所有工作区 + 全局，左列表/搜索 + 右正文） |
| `/memory status` | 记忆目录、条数、索引行数、召回注入率 |

更新/删除也接受**索引标题**（不必先 `memory_list` 找 slug）：`memory_update({name:"索引标题"})`；标题有歧义时只报候选、不动文件。

## 设置页

桌面版 **设置 → 记忆（ZCode 记忆）**（`settings.section` 槽位，order 83）。三项设置 + 一份清单：

| 区域 | 行为 |
|---|---|
| 总开关 | 关闭后：停止索引/规则注入与后台抽取；所有 `memory_*` 与直写记忆一律拒绝；在途抽取被 abort；关闭期间对话不缓冲、重开不补抽；授权立即撤销。记忆文件原样保留，重开即恢复。不重建插件、不需重启 |
| 自动召回 | 独立开关。开启后每轮真人输入跑一次选择器并注入 ≤`autoRecallMaxFiles` 条正文；关闭时 abort 在途选择器。只读，不影响写入/抽取 |
| Agent 预设记忆访问 | 从宿主 `agentPresets` 注册表列出可用预设（显示名 / id / 说明），默认全部允许读写。关闭某个预设后：不注入规则与索引（含 agent memory），不自动召回、不自动抽取，`memory_*` 与 `/memory` 全部拒绝，`write/edit/apply_patch` 直写记忆目录内的 `.md` 和原生 `read/grep/glob` 读取记忆目录都被守卫拒绝；不授予并立即撤销该会话的记忆目录沙箱写权限。隔离期间的对话不缓冲、之后解除也不补抽 |
| 记忆清单 | 列出 `memoriesRoot` 下**所有工作区 + 全局**的记忆，按 mtime 倒序，默认 200 条并可「加载更多」；点开正文，带搜索与刷新 |

**开关语义**：写在 `<memoriesRoot>/_settings.json`。

- 文件不存在 → 跟随 profile 配置（`enabled` 默认开、`autoRecall` 默认关）；
- 文件**存在但读不出**（损坏/超大/symlink/非文件）→ 按**关闭**处理（fail-closed：坏文件不能把开关悄悄打开）；
- profile 的 `enabled: false` 是**硬关闭**：页面开关置灰，页面上只能再关不能打开；
- 有效值 = `profile.enabled && (settings.enabled !== false)`。多进程共用时每进程最多 1 秒重读一次，切换后另一进程最多 1 秒内仍可能完成一次已在途的写入。
- `excludedAgentPresets` 是按预设 id 保存的字符串数组（trim、去重、最多 200 项、单项 ≤200 字符）；字段存在但类型不对按坏状态文件处理（启动时 fail-closed）。预设身份优先取宿主注册表的实时组合/会话记录，再回退到 `session.header.agentPreset` 与日志的 `agent-preset/selected`。

接口走同源路由 `/dsh-zcode-memory-api`，校验 TCP 对端 loopback、`Host`、`Origin`、`Sec-Fetch-Site`，POST 强制 `application/json`；非本机/跨站返回 403/415。**本机反向代理 / SSH 隧道不属于本机信任**（对端仍是 127.0.0.1，接口无 token，无法区分）。详见 [docs/LIMITS.md](https://github.com/sssdex/dsh-zcode-memory/blob/main/docs/LIMITS.md)。

> 页面代码改动需**重启 DSH** 才会加载；仅切换开关不需要。

## 常用配置

完整配置表（50+ 键）与对齐度见 **[docs/CONFIG.md](https://github.com/sssdex/dsh-zcode-memory/blob/main/docs/CONFIG.md)**。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` 是硬关闭（设置页开关置灰） |
| `memoriesRoot` | `~/.zcode/cli/memories` | 记忆根目录（可指向任意目录） |
| `extraReadRoots` | `[]` | 额外**只读**记忆根；写入永不落外部 |
| `indexBudgetChars` / `indexMaxLines` | `25000` / `200` | 索引字符/行上限；`0` = 不限 |
| `indexRefresh` | `"session"` | 索引按会话冻结，避免中途重发 prompt 前缀 |
| `promptStyle` | `"native"` | `native` 逐字符复刻 ZCode；`plugin` 中文指引 |
| `descriptionMaxChars` | `500` | 新记忆摘要/hook 的硬上限；控体积可设 `80`（建议写 60–80 字） |
| `autoExtract` | `true` | 回合结束后台抽取；`false` 只靠模型主动 `memory_save` |
| `autoExtractMinIntervalMs` | `300000` | 抽取合并窗口（5 分钟）；`0` = 每回合都抽 |
| `autoRecall` | `false` | 每轮自动召回；设置页可单独开关 |
| `autoRecallSelector` | `"auto"` | `keyword` = 本地关键词、零模型调用、注入率更高 |
| `autoRecallModel` | `""` | 选择器模型（建议快/非思考；留空回退抽取路由→会话模型） |

## 安装

```bash
dsh plugin --profile <profile> add D:/DeepSeek-Workspace/dsh-zcode-memory
```

> `headless` / `dsh-tui` 可用 CLI 安装。`desktop` profile 由 Electron 独占，CLI 会拒绝；需在桌面版插件 UI 安装，或手动在 `profiles/desktop/package.json` 的 `dependencies` 和 `dsh.profile.bundles` 里加 `dsh-zcode-memory`，再重启桌面版。
>
> **版本要求**：`dsh >= 0.2.2-rc.3`（真工具路径需要批量 `ctx.tools.execute({calls})`）。更老的 DSH 会自动退回 JSON 动作模式，但写授权不可用。

## 限制

完整边界见 **[docs/LIMITS.md](https://github.com/sssdex/dsh-zcode-memory/blob/main/docs/LIMITS.md)**。最常被问到的几条：

- **不是向量检索**：召回是关键词 + 同义词 + IDF，口语直查 top-3 约 70–85%；索引标题辨认 + `memory_read` 仍是主通路。
- **索引有天花板**：一行 ≤200 字符、默认 200 行 / 25k 字符；超限按 mtime 保留最新，旧条目从索引消失（正文仍可 `memory_recall` 搜到）。
- **会话内新抽取不进索引**（`indexRefresh:"session"`）：正文可读，下个会话或 compaction 后出现在索引。
- **自动抽取/召回都花钱**：抽取默认 5 分钟合并一次；召回每轮一次选择器调用。压成本：`autoExtractProvider/Model` 指到便宜路由、`autoRecallSelector:"keyword"` 完全跳过选择器。
- **自动抽取会漏细节**：只取最近一窗对话，合并窗口内的中间细节可能不落盘；重要事实请直接让模型 `memory_save`。
- **外部只读根永不写入**；嵌套 junction/symlink 不支持；与 ZCode 并发写同一库时是最后写入者生效。
- **预设隔离到插件与文件工具层**：被排除预设不注入、插件工具/命令拒绝、原生 `read/grep/glob` 显式指向记忆目录时拒绝、直写守卫拒绝并撤沙箱写授权；`shell`/`run_code` 任意代码与已进入模型上下文的历史消息无法由插件追溯，强隔离需配合 DSH 沙箱/权限。MCP stdio 没有 DSH Agent 预设上下文，不受此名单影响。

## 版本

- **v1.7.5**（npm `latest`，当前源码）：兼容 DSH 0.3.0 —— `ctx.tools.schemas()` 已在 0.2.3 起移除，改用 `ctx.tools.getAll(agent)`，恢复「真工具抽取」路径（旧版 DSH 自动回退 `schemas()`）。
- v1.7.4：`description` 改为新定位，代码与 1.7.2 一致。
- v1.7.3 与 1.7.4 内容相同，因 npm staged publish 的 409 冲突而补发，已 deprecate 指向 1.7.4。
- v1.7.1：MCP 加固、写守卫与索引修复。1.7.0 因包含已撤下的 TOTP 生成器被 deprecate。
- 变更记录与下载：[GitHub Releases](https://github.com/sssdex/dsh-zcode-memory/releases) · [npm](https://www.npmjs.com/package/dsh-zcode-memory)

## 交接

工程细节、踩坑、测试与审查流程见 [HANDOFF.md](https://github.com/sssdex/dsh-zcode-memory/blob/main/HANDOFF.md)。
