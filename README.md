# dsh-zcode-memory

[![npm](https://img.shields.io/npm/v/dsh-zcode-memory)](https://www.npmjs.com/package/dsh-zcode-memory)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.2--rc.3-4B32C3)](https://github.com/deepseek-ai)
[![tests](https://github.com/sssdex/dsh-zcode-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/sssdex/dsh-zcode-memory/actions/workflows/ci.yml)

**给所有 AI harness 用的本机 Markdown 长期记忆。**
一个目录，DSH 插件和 MCP 客户端共用；可独立运行，不绑定 ZCode。

> 不是向量数据库，不是云服务，不是又一个「记忆桥」——就是你能打开、能 grep、能 git、能备份的 Markdown 文件，加上让它自动工作的索引、召回和写入引擎。

## 为什么值得装

- **记忆归你**：一条记忆一个 `.md`，`MEMORY.md` 是索引。人类可读、可编辑、可 git diff、可丢进任何同步盘；换工具不迁移，复制目录就行。
- **一个引擎，两个出口**：同一份代码既是 DSH 插件（注入/抽取/召回/设置页），也是标准 **MCP stdio 服务器**（ZCode、Claude Desktop、Cursor 等任何 MCP 客户端直接调 8 个工具）。不是桥接、不是同步——两边读写的是同一个目录、同一份实现。
- **不绑定某个 harness**：`memoriesRoot` 只是参数，`--root D:/xxx/memories` 指向哪都行；DSH/ZCode/WorkBuddy 只是消费者。没有安装 ZCode 也能独立跑。
- **token 花在刀刃上**：索引常驻、正文按需；索引按会话冻结，写记忆不会在会话中途重发 prompt 前缀；自动召回的选择器只回行号（约 10–30 token）。
- **写入有边界**：UNC/LAN IP 别名、junction、symlink、敏感段、控制面文件、子代理、只读模式都被守卫；GBK/BOM/CRLF 不会被静默重编码。
- **能自愈**：`memory_reindex` 补缺行、删悬空行、报近重复；与 ZCode 并发写同一库时用乐观并发检查，不丢外部追加的行。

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
| 设置页 | 桌面版「设置 → ZCode 记忆」：总开关、自动召回、全库清单、搜索、展开正文 |
| `/memory` 命令 | 不经过模型、不花 token：list/search/read/projects/export/status |
| MCP 出口 | 8 个工具 + `memory://…/MEMORY.md` 资源；`--extra-root`/`--read-only`/`--pretty` |
| 可观测 | `memory_status`、`_extract-state.json`：抽取/召回/断链/跳过原因 |
| 自愈 | `memory_reindex` 默认 dry-run；索引与正文不一致可一键修复 |

## 和常见的记忆插件有什么不同

| | 向量库类记忆 | 云端记忆服务 | 本插件 |
|---|---|---|---|
| 存储 | 向量库/DB，黑盒 | 云端账号 | **Markdown 文件 + 索引** |
| 可读/可改/git | 难 | 否 | **是** |
| 运行面 | 通常只绑一个宿主 | HTTP API | **DSH 插件 + 任意 MCP 客户端** |
| 依赖 | SDK / 数据库 / 模型 | 网络 | **零依赖 ESM** |
| 离线 | 部分 | 否 | **是**（除可选的抽取/选择器调用） |
| 迁移 | 导入导出 | 供应商锁定 | **复制目录** |

具体到实现，这几件事是大多数记忆插件没有做的：

1. **同一目录、同一份代码，插件与 MCP 双出口**——不需要额外的同步服务，也不会出现「插件里存了、MCP 里看不到」。
2. **与 ZCode/WorkBuddy 的原生目录、frontmatter、索引格式逐字符兼容**（`promptStyle:"native"`），已有记忆零迁移；也能反过来把 DSH 记忆以只读根挂给 ZCode。
3. **索引按会话冻结**：会话中途写记忆只刷新下一次求值，不会因为索引微变重发整条 prompt 前缀（缓存友好）。
4. **写守卫到文件系统别名层**：`\\localhost\C$`、LAN IP、junction、`\\?\Volume` 等别名先归一；关闭/只读/子代理态对 UNC 管理共享 fail-closed；`_settings.json`/`_extract-state.json` 任何状态都拒绝直写。
5. **索引自愈 + 乐观并发**：ZCode 或其他进程同时追加索引行时，插件不会用旧快照覆盖；缺行/悬空行可 reindex 补齐。

> 它不是向量检索：召回是关键词/同义词/IDF 打分，索引标题辨认 + `memory_read` 仍是主通路。需要语义检索时可以开自动召回的模型选择器，但这会多一次模型调用。


## 快速开始

### 1) 作为 DSH 插件

```bash
# npm（推荐；当前 1.7.2）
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
    memoriesRoot: ~/.zcode/cli/memories   # 记忆根（可指向任意目录）
    autoRecall: true                       # 可选：每轮自动召回（多一次选择器调用）
```

重启 DSH 后：索引常驻上下文（默认 200 行 / 25,000 字符），模型按标题直接 `memory_read`；8 个 `memory_*` 工具 + `/memory` 命令；回合后台抽取；桌面版设置页可开关与查看全库。

### 2) 作为 MCP 服务器（ZCode / Claude Desktop / Cursor）

```bash
# 从 npm（bin 只有一个，npx 会自动选中）
npx -y dsh-zcode-memory --root D:/DeepSeek-DSH/memories --cwd D:/zcode文件

# 或仓库内直接跑
node mcp.mjs --root D:/DeepSeek-DSH/memories --cwd D:/zcode文件
```

ZCode（`~/.zcode/cli/config.json` 的 `mcp.servers`）：

```json
{
  "zcode-memory": {
    "command": "node",
    "args": ["D:/DeepSeek-Workspace/dsh-zcode-memory/mcp.mjs", "--root", "D:/DeepSeek-DSH/memories", "--cwd", "D:/zcode文件"]
  }
}
```

Claude Desktop / Cursor 等把 `command` 换成 `npx`、`args` 换成 `["-y", "dsh-zcode-memory", "--root", "...", "--cwd", "..."]` 即可。MCP 进程只响应显式工具调用，不做后台抽取/召回（没有宿主 LLM 路由）。

### 3) 独立运行 / 迁移

```bash
dsh-zcode-memory-mcp --root ./memories --cwd .   # 不装 ZCode，也不装 DSH
```

已有 ZCode/WorkBuddy 记忆：把 `memoriesRoot` 指到原目录即可；也可以把它作为 `extraReadRoots` 只读挂进来（写入永远不落外部根）。目录布局与 frontmatter 逐字符兼容，见 [docs/CONFIG.md](https://github.com/sssdex/dsh-zcode-memory/blob/main/docs/CONFIG.md#与-zcode-原生对齐度)。

**成本**：自动抽取默认 5 分钟合并一次；自动召回每轮一次选择器调用（清单 ≤16k 字符，钱主要在输入）。想压成本：`autoExtractProvider/Model` 指到便宜路由、`autoExtractToolAgent:false` 改单次 JSON、`autoRecallSelector:"keyword"` 完全跳过选择器。详见 [docs/CONFIG.md](https://github.com/sssdex/dsh-zcode-memory/blob/main/docs/CONFIG.md#成本与取舍)。

**限制速览**：索引一行 ≤200 字符（25k 预算约 120 条）；会话内后台新抽取的条目不进索引（下个会话可见）；不是向量检索；外部只读根永不可写。完整清单见 [docs/LIMITS.md](https://github.com/sssdex/dsh-zcode-memory/blob/main/docs/LIMITS.md)。

## 机制

| 层 | 做法 |
|---|---|
| 规则段 | v0.12 起**规则回 system**：`# Memory` + `# Memory, notes and feedback`（native）/ 中文指引（plugin）注册为 `systemPrompt.section`（`zcode-memory-rules`，order 8890，`interpolate:false`）。文本只依赖配置/cwd/preset/工具集，会话内恒定，索引增删不打断 system 前缀缓存 |
| 索引 | `~/.zcode/cli/memories/{global,projects/<slug>-<hash>}/memory/MEMORY.md` 默认注入 **`systemPrompt.context`**（动态 user 快照，order 155、`required`、`interpolate:false`）：MEMORY.md 变化时 DSH 追加一条新快照、并在 intro 里声明替代旧值（旧快照留在历史里，system prompt 前缀缓存不失效）。**v1.3.0 起默认按会话冻结**（`indexRefresh:"session"`）：只有新会话、compaction、本会话写记忆工具成功后才重读，autoExtract / 外部改文件不再重发快照。`promptChannel:"system"` 回退旧行为（`systemPrompt.section`，order 8900）；DSH 没有 `context()` 时自动回退。默认 `promptStyle=native`：复刻 zcode.cjs 的 `Contents of <MEMORY.md> (user's auto-memory, …)` 索引块，保留 `[标题](slug.md)` 链接、默认 200 行 / 25,000 字符、原生裁剪与 WARNING 文案（超限时默认按文件 mtime 保留最新行，`indexTruncateOrder:"native"` 回到保留前缀）；`promptStyle=plugin` 退回中文提示（可去链接、跨 scope 预算、各 scope 绝对目录、当天日期）。索引段只放「索引/目录/日期/agent memory 的 `## MEMORY.md`」；无 cwd 时只保留 user scope 的 agent memory 索引 |
| 打开 | `memory_read`：索引里点名的条目直接按名字/标题打开（支持部分匹配），对齐 ZCode「看索引 → 读文件」的主通路 |
| 召回 | `memory_recall`：Intl.Segmenter 分词 + 2-gram 兜底 + 同义词，title×4 / name×5 / description×3 / body×3；门槛用相对匹配率（`minMatchRatio`），排序再用 IDF（唯一词最多 2×）、正文长度归一、温和时效加成；同义词扩展在排序上打折（只补召回不抢名次）。按命中位置取窗口，带 `updated`/`ageDays`/`stale`/`truncated`/`score` |
| 自动召回 | **对齐 ZCode semantic recall**（`autoRecall`，默认关，v1.4.0）：每次真人输入后，把清单（行首 `#n` + `main:<scope>:<rel>` / `ext-<根tag>:<scope>:<rel>` 唯一键 + type + mtime + description，mtime 倒序，最多 200 条且受 `autoRecallManifestChars` 字符预算）交给一次轻量选择器，选择器**只回行号**（`{"selected":[3,17]}`，输出约 10–30 token），最多挑 `autoRecallMaxFiles`（默认 5）条明确相关的记忆；同名文件跨 scope/跨根不会串（裸文件名只在无冲突时兜底）。v1.4.2：输出被 `max-tokens` 截断时先从半截 JSON 里抢救**完整**行号（截断在数字中间的不猜），抢救不到再用双倍预算重试一次（两次合计不超过 `autoRecallTimeoutMs`），仍失败退回关键词；撤回未领取的召回时文件与字符预算一起回滚。正文按整行裁到 `autoRecallPerFileChars`（默认 4096），作为 `runtime-context` + `form=recall` 的 user 消息 `prepend` 到 `next-step` inbox（同一轮下一步可见，不打断 system 前缀）。单会话累计 `autoRecallTotalChars`（默认 61,440）；已召回的文件不重复；同名同正文的只读镜像折叠到可写主根；compaction 后清空已召回集合（预算不重置）；选择器失败/无模型路由时退回本地关键词打分。太短输入（<`autoRecallMinChars`）、斜杠命令、子代理会话、总开关关闭时不跑；回合结束会 abort 在途选择器并撤回未领取的消息。**隐私**：开启后每轮会把清单里的文件名、type、时间、description **以及本轮用户输入本身**（截到 2000 字符）发给选择器路由。**不配 `autoRecallProvider/Model` 时默认回退到 `autoExtractProvider/Model`，再回退到当前会话模型**——也就是说，即使没显式配第三方路由，清单也会发给会话模型；只有完全关掉 `autoRecall` 才不外发 |
| 定位 | `sha256(cwd)` 前 16 位 → `<slug>-<hash16>`（扫描 `projects/*-<hash>`，不依赖前缀）；v0.12 起默认**精确哈希**（对齐原生）；`ancestorLookup:true` 才从子目录向上回溯并标注「来自祖先工作区」；`fallbackCwd` 始终精确哈希、标注「fallback 工作区」，并作为**只读次级项目 scope 常驻**（本会话建出自己的项目目录后也不会消失） |
| 写入 | 一个事实一个 `.md` + `MEMORY.md` 一行；frontmatter `name/description/metadata.type/originSessionId`；原子写 + 目录锁 + 索引同步；删除只归档 `<project>/_archive/`（与 `memory/` 平级） |
| 自愈 | `memory_reindex`：补缺索引行、删悬空行、报近重复（2-gram Dice），默认 dry-run |
| 自动抽取 | **对齐 ZCode `memoryExtractionScheduler`**：回合结束时 `agent/turn-stopping` 记录快照，agent 进入 idle 后在 `agent/status` 里启动后台抽取；只看本回合对话（含工具结果）。默认是**真 tool-calling 记忆代理**（v0.10）：`ctx.llm.stream` 声明 `memory_list/recall/read` 三个只读工具，模型可一轮并行多个调用，`ctx.tools.execute` 执行后回灌 tool 消息，最终输出 create/update/replace/forget JSON，走与 `memory_save` 相同的锁与索引同步；没有可用工具或 `autoExtractNativeTools:false` 时回退旧的「单 JSON 动作 ×N 轮」，再退到单次 JSON（`autoExtractToolAgent:false`）。本轮已直接写过记忆、用户文本太短、子代理会话、无 cwd 时跳过；用户发下一条消息会立即 abort 本次抽取 |
| 写授权 | 记忆根在 workspace-write 边界（session cwd）之外；v0.10 起在 `agent/created`/`agent/status` 时调 `sandboxPolicy.registerWritableRoot`。v0.12 起默认 `grantScope:"dirs"`：**只授当前项目 memory 目录 + global memory 目录（injectGlobal 时）+ agent memory 目录**（对齐原生 cCt 只放行当前 memoryRoot）；目录还不存在时先不授（不建空目录，避免破坏 fallbackCwd），`memory_save`/`memory_update`/`memory_delete` 成功后**立即补授**（不等下一个 agent 事件）。需要模型直接编辑跨项目记忆时设 `grantScope:"root"` 授整个 memoriesRoot。`enabled`/`writeEnabled` 关闭时撤权，`memoriesRoot` 热更时撤旧授新，插件卸载时全部撤销。 |
| 补戳 | 模型用 `write`/`edit`/`apply_patch` 直接写记忆目录里的 `.md` 时，`tools/post-execute` 补 `metadata.node_type` 与 `originSessionId`（对齐 ZCode 写入戳）；只补缺失字段，不动正文与其它 frontmatter |
| 可观测 | `<memoriesRoot>/_extract-state.json` 记录最近一次抽取的时间/结果/失败次数/跳过原因/逐条写入与 skip（`lastWrites`）/毒丸区间（`lastPoison`）/未抽取丢弃数（`droppedUnextracted`）；时间戳存 ISO、展示转本地日期；`memory_status` 与 `/memory status` 都会展示（含 `lastCwd`）；抽取游标按 `sessionId+createdAt` 落盘，恢复会话不重抽旧区间 |
| 主动记忆 | 旧版 `tools/post-execute` 提示，**默认关闭**；开启后以 `source.kind=zcode-memory` + `form=notice` 注入，DSH 渲染为 context 行而不是用户气泡 |

## 工具

| 工具 | 作用 |
|---|---|
| `memory_read` | 按名字/标题打开正文（索引里看到哪条读哪条；部分匹配、近似建议） |
| `memory_recall` | 不确定名字时按 title/description/关键词检索 |
| `memory_save` | 新建记忆并写入索引行 |
| `memory_update` | 更新正文/描述/标题/类型，保留原 `originSessionId` 与索引标题 |
| `memory_delete` | 归档到 `<project>/_archive/`（与 `memory/` 平级，不硬删）并移除索引行 |
| `memory_list` | 列出当前 workspace 可见记忆 |
| `memory_status` | 结构化目录（`dir`/`scope`/`readOnly`/`external`/`fallback`/`anchor`）、文件数、索引行、断链 |
| `memory_reindex` | 索引自愈：补缺行、删悬空行、报近重复（默认 dry-run） |

## MCP 服务器

同一套记忆引擎也能作为 **MCP stdio 服务器**跑，不依赖 DSH（v1.6.0）：

```bash
# 仓库内直接跑
node mcp.mjs --root D:/DeepSeek-DSH/memories --cwd D:/zcode文件

# 或从 npm（需 ≥ v1.6.0；bin: dsh-zcode-memory-mcp）
npx -y dsh-zcode-memory --root D:/DeepSeek-DSH/memories --cwd D:/zcode文件
```

- 工具集与插件一致（`memory_list`/`memory_status` 另加 `limit`/`brief`/`detail`）：`memory_read / memory_recall / memory_save / memory_update / memory_delete / memory_list / memory_status / memory_reindex`；
- 另把各 scope 的 `MEMORY.md` 暴露为 `memory://<scope>/MEMORY.md` 资源（`resources/list` / `resources/read`）；
- `--extra-root <dir>` 挂额外只读根（可重复，或 `ZCODE_MEMORY_EXTRA_ROOTS` 传 JSON 数组）；`--fallback-cwd <dir>` 只读回退工作区；`--read-only` 关闭写入；`--global` 开启 global scope；
- 省 token 的默认值：工具结果 minify（`--pretty` 恢复缩进）；`memory_list` 默认 `brief:true` + `limit:50`（最大 200，且整页 ≤45,000 字节；只回 `name/title/type/scope/updated/readOnly/rel`，`brief:false` 才有 `file`）；`memory_status` 默认摘要（`detail:true` 看全量诊断）；`resources/read` 按 25,000 字符且 ≤45,000 字节封顶。详见 [docs/LIMITS.md](https://github.com/sssdex/dsh-zcode-memory/blob/main/docs/LIMITS.md)；
- 环境变量：`ZCODE_MEMORY_ROOT` / `ZCODE_MEMORY_CWD` / `ZCODE_MEMORY_FALLBACK_CWD` / `ZCODE_MEMORY_READ_ONLY=1`。

ZCode（`~/.zcode/cli/config.json` 的 `mcp.servers`）：

```json
{
  "zcode-memory": {
    "command": "node",
    "args": ["D:/DeepSeek-Workspace/dsh-zcode-memory/mcp.mjs", "--root", "D:/DeepSeek-DSH/memories", "--cwd", "D:/zcode文件"]
  }
}
```

Claude Desktop / Cursor 等客户端把 `command` 换成 `npx`、`args` 换成 `["-y", "dsh-zcode-memory", "--root", "...", "--cwd", "..."]` 即可（包只有一个 bin，npx 会自动选中；也可用 `npx -p dsh-zcode-memory dsh-zcode-memory-mcp`）。MCP 进程不做后台抽取/召回（没有宿主 LLM 路由），只响应显式工具调用。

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

## 设置页

桌面版 **设置 → ZCode 记忆**（`settings.section` 槽位，order 83）。两个开关 + 一份清单：

| 区域 | 行为 |
|---|---|
| 总开关 | 关闭后：停止索引/规则注入与后台自动抽取；所有 `memory_*` 工具和 `Write/Edit/apply_patch` 直写记忆一律拒绝；在途抽取被 abort，模型即使已返回也不会落盘；关闭期间产生的对话不缓冲，重开后不会补抽；sandbox 写授权**立即撤销**。记忆文件原样保留，重新打开即恢复（授权立即补回）。开关不重建插件、不需要重启 |
| 自动召回 | 独立开关（`autoRecall`）。开启后每轮真人输入跑一次选择器并注入最多 `autoRecallMaxFiles` 条正文；关闭时 abort 在途选择器，不再注入。它是只读的，不影响写入/抽取；总开关关闭时不运行（偏好仍会保存，重开记忆后生效） |
| 记忆清单 | 列出 `memoriesRoot` 下**所有工作区 + 全局**的记忆（不只当前 cwd），按 mtime 倒序，默认返回最新 200 条并可「加载更多」；点一行展开正文，带搜索框与刷新。正文截到 1,600 字符、摘要 500、标题 300，`chars` 保留全文长度。页面展示范围大于模型可见范围（模型看当前工作区、按配置开启的全局、`fallbackCwd` 与 `extraReadRoots` 等读取 scope） |

**状态与优先级**：开关写在 `<memoriesRoot>/_settings.json`（与 `_extract-state.json` 同目录）：

```json
{ "version": 1, "enabled": false, "autoRecall": true }
```

- 文件不存在（从未设置过）→ 跟随 profile 配置（`enabled` 默认开、`autoRecall` 默认关）。
- 文件**存在但读不出**（损坏/超大/是 symlink/非文件/读失败）→ 启动时按**关闭**处理（fail-closed：坏文件不能把隐私开关悄悄打开），页面显示 `状态文件异常（code）`；运行期读到坏文件则保留上一次的有效选择，只更新错误提示；
- 外部删除状态文件不会把开关改回开启：已有一个选择时保持上一次的值；
- profile 配置里的 `enabled: false` 是**硬关闭**：页面仍可打开，但开关置灰、显示原因；在此之上只能再关，不能把它打开；`autoRecall: false` 同理是自动召回的硬关闭；
- 有效值 = `profile.enabled && (settings.enabled !== false)`；自动召回 = `profile.autoRecall && (settings.autoRecall !== false) && 有效 enabled`。多个进程共用 `memoriesRoot` 时，每进程最多 1 秒重读一次文件，桌面/headless/TUI 之间会收敛；GET 会强制刷新，切换后另一个进程的页面立即看到。**收敛窗口最长 1 秒：A 进程关闭后，B 进程最多 1 秒内仍可能完成一次已在途的写入。**
- 读写走同源路由 `/dsh-zcode-memory-api`，由 host 半侧的 `webServer` 提供；`webServer` 缺失时静默降级，记忆功能本身不受影响。接口校验 TCP 对端、`Host`、`Origin`、`Sec-Fetch-Site`，POST 强制 `Content-Type: application/json`（跨站简单请求被挡在预检外）；非本机/跨站请求返回 403/415。没有 TCP 对端的内部请求（宿主 `dsh-app:` 分发）也要过 `Host`/`Origin` 校验，只额外允许 `app`/`dsh-app` 这类内部 Host 名。
- 接口只认「TCP 对端是 loopback + 同源 Host/Origin」。**本机反向代理 / SSH 隧道不属于本机信任**：对端仍是 `127.0.0.1`、Host/Origin 也可能被改写成同源，接口没有 token/auth，无法区分。
- 控制面文件（`_settings.json` / `_extract-state.json`）的 shell 直写拦截是 **best-effort**：只看命令/参数文本，绕过方式很多，不是强安全边界；更强的隔离请放在 DSH 沙箱/文件系统策略层。

> 页面代码改动仍需**重启 DSH** 才会加载（DSH 不热更插件）；仅切换开关不需要。

## 安装

```bash
dsh plugin --profile <profile> add D:/DeepSeek-Workspace/dsh-zcode-memory
```

> `headless` / `dsh-tui` 可直接用 CLI 安装（本机已验证）。`desktop` profile 由 Electron 独占，CLI 会拒绝；需在桌面版插件 UI 安装，或手动在 `profiles/desktop/package.json` 的 `dependencies` 和 `dsh.profile.bundles` 里加 `dsh-zcode-memory`，再重启桌面版。
>
> **版本要求**：`dsh >= 0.2.2-rc.3`（真工具路径需要批量 `ctx.tools.execute({calls})`）。更老的 DSH 会探测到单调用返回形状后自动退回 JSON 动作模式，但写授权（`registerWritableRoot`）不可用。


## 常用配置

完整配置表（50+ 键）、对齐度与独立运行方式见 **[docs/CONFIG.md](https://github.com/sssdex/dsh-zcode-memory/blob/main/docs/CONFIG.md)**。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` 是硬关闭（设置页开关置灰） |
| `memoriesRoot` | `~/.zcode/cli/memories` | 记忆根目录（DSH 可独立于 ZCode） |
| `extraReadRoots` | `[]` | 额外**只读**记忆根，例如 ZCode 的根；写入永不落外部 |
| `indexBudgetChars` / `indexMaxLines` | `25000` / `200` | 索引字符/行上限；`0` = 不限 |
| `indexRefresh` | `"session"` | 索引按会话冻结，避免中途重发 prompt 前缀 |
| `promptStyle` | `"native"` | `native` 逐字符复刻 ZCode；`plugin` 中文指引 |
| `autoExtract` | `true` | 回合结束后台抽取；`false` 只靠模型主动 `memory_save` |
| `autoExtractMinIntervalMs` | `300000` | 抽取合并窗口（5 分钟）；`0` = 每回合都抽 |
| `autoExtractProvider` / `Model` | `""` | 抽取用便宜路由（留空用会话模型） |
| `autoRecall` | `false` | 每轮自动召回；设置页可单独开关 |
| `autoRecallSelector` | `"auto"` | `keyword` = 本地关键词、零模型调用、注入率更高 |
| `autoRecallModel` | `""` | 选择器模型（建议快/非思考；留空回退抽取路由→会话模型） |

```yaml
- id: zcode-memory
  config:
    fallbackCwd: D:/zcode文件
    extraReadRoots:
      - root: C:/Users/you/.zcode/cli/memories
        cwd: D:/zcode文件
```



## 限制

完整边界（抽取/召回成本、编码、锁、授权、升级注意等）见 **[docs/LIMITS.md](https://github.com/sssdex/dsh-zcode-memory/blob/main/docs/LIMITS.md)**。最常被问到的几条：

- **不是向量检索**：召回是关键词 + 同义词 + IDF 打分，口语直查 top-3 约 70–85%；索引标题辨认 + `memory_read` 仍是主通路。
- **索引有天花板**：一行 ≤200 字符、默认 200 行 / 25k 字符；超限按 mtime 保留最新，旧条目从索引消失（正文仍可 `memory_recall` 搜到）。
- **会话内新抽取不进索引**（`indexRefresh:"session"`）：正文可读，下个会话或 compaction 后出现在索引。
- **自动抽取/召回都花钱**：抽取默认 5 分钟合并一次；召回每轮一次选择器调用。省钱开关见上方「成本」。
- **自动抽取会漏细节**：只取最近一窗对话，合并窗口内的中间细节可能不落盘；重要事实请直接让模型 `memory_save`。
- **外部只读根永不写入**；嵌套 junction/symlink 不支持；与 ZCode 并发写同一库时是最后写入者生效。


## 版本

- **v1.7.2**（当前 npm）：README 同步为「本机 Markdown 记忆 + MCP 出口」定位；代码与 1.7.1 一致。
- **v1.7.1**：MCP 加固、写守卫与索引修复；npm 1.7.0 因含已撤下的 TOTP 生成器被 deprecate。
- 变更记录与下载：[GitHub Releases](https://github.com/sssdex/dsh-zcode-memory/releases) · [npm](https://www.npmjs.com/package/dsh-zcode-memory)

## 交接

工程细节、踩坑、测试与审查流程见 [HANDOFF.md](./HANDOFF.md)。
