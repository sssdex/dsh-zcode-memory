# dsh-zcode-memory — v0.12 交接文档（对标 ZCode 的剩余差距）

生成时间：2026-12-05（v0.11.0 发布后）。**新会话从这里接手：先读完 §0–§2，按 §8 顺序开工；§5 的三代理复查是硬要求。**

> **状态（2026-12-05，本轮完成）**：G1/G2/G3/G4/G5/G6/G8/G9 已实现并有测试；G7 经用户决策改为**默认精确哈希**（`ancestorLookup` 可选回溯并标注来源），写授权经用户决策**默认收窄**（`grantScope:"dirs"`）。`npm test` 十九套全过；真实 headless 已验（规则 section / 索引 context / native tools / 窄授权 / create 落盘）。三代理复查与发布见 §11。

---

## 0. 基线

| 项 | 值 |
|---|---|
| 仓库 | `D:\DeepSeek-Workspace\dsh-zcode-memory`（零依赖 ESM，单文件 `index.js`，约 5,500 行） |
| 版本 / HEAD | `0.11.0` / `16fb03b`，远端 `sssdex/dsh-zcode-memory` main 同 sha |
| tag / release | v0.8.1、v0.9.0、v0.9.1、v0.10.0、v0.10.1、**v0.11.0** |
| 测试 | `npm test` → tests/ 十五套全过 |
| 安装 | `D:\DeepSeek-DSH\profiles\{desktop,dsh-tui,headless}\package.json` 均为 `link:D:/DeepSeek-Workspace/dsh-zcode-memory`；**改完 index.js 必须整进程重启 DSH** |
| 基准实现 | `D:\zcode\resources\glm\zcode.cjs`（15MB esbuild 产物，不要整文件读；用 §7 的 node 截取） |
| 本文档状态 | 未提交的工作区文件（v0.11.0 代码基线干净：`git status` 仅此文件） |

### 本轮评估结论（独立代理，对照 zcode.cjs 九面）

**NOT_YET（未达到 ZCode 原生水平）。** 文本、存储、索引、写入、抽取调度大体对齐，但有 8 处用户可感知差距；另有 1 项架构性偏差（规则段从 system 降为 user 快照）值得单独决策。

已确认对齐（不要再重做）：项目目录/哈希/workspaceIdentity；`# Memory`(2024 字符)、Notes(1710)、agent prompt(12906) 逐字相等；索引 200 行/25k/WARNING（509 组随机比对 0 差异）；`Contents of` 文本；save/update/delete/frontmatter/`_archive`/O_APPEND+fsync/目录锁/EOL/UTF-8 改写门；抽取触发/跳过/5 轮/60s/abort/retry/毒丸；敏感段集合与归一化（除 U+200B 加固）；GBK 读回退、symlink 拒绝。

---

## 1. 差距总表

| 编号 | 级别 | 问题 | 修复量级 |
|---|---|---|---|
| G1 | P1 | 长回合只抽最旧 48 条，尾部与积压不续抽 | 2–4h |
| G2 | P2 | 未抽取缓冲不跨重启/关闭恢复（seed events 不发 `session/event`） | 0.5–1d |
| G9 | P1 | Memory 规则/Notes/agent memory 走 user 快照，原生是 system 段 | 0.5–1d（需决策） |
| G3 | P2 | 抽取 prompt 缺原生角色句「You are now acting as the memory extraction subagent…」 | 1h |
| G4 | P3 | 索引注释剥离会删列表项内的 `<!-- -->`，原生只删顶层 | 1h |
| G5 | P3 | flow-map frontmatter（`metadata: {type: user}`）不补戳 | 2h |
| G6 | P3 | `injectGlobal:true` 时 native 风格仍不注入 global 索引 | 1h |
| G7 | P3 | 子目录会话向上回溯复用祖先记忆；原生只按 workspaceRoot 精确哈希 | 2–4h（需决策） |
| G8 | P3 | 无 cwd 会话整段不注入，连 user scope agent memory 也丢 | 0.5h |

---

## 2. 任务卡

### G1. 长回合尾部与积压续抽（P1）

**证据**：`extractWindowFor` 只 `slice(0, take)`（最早 48 条）；`startPending` 成功后不检查是否还有 `seq > cursorSeq` 的消息。原生 `zcode.cjs` 的 `z_c`（约偏移 13798588）按游标取全部 durable messages，`e7n`（约 13782254）吃全量 entries。

**触发**：单回合 >48 条消息且之后没有新回合（会话结束/headless 退出）——结尾结论永不落盘；下一回合若 `trimSessionLog` 把上一回合当“older”裁掉，积压直接丢。

**改法**：
1. `startPending` 成功后若 `seq > cursorSeq` 仍有本回合消息，立即用同一 `agent.runMaintenance` 再切一窗（循环，但要有总时限/总写数上限，避免一次 run 拖死 idle）。
2. 或者改窗口策略：预算内优先**最新**尾部窗口（保留最新用户消息及其后），再向旧回溯；被跳过的更旧区间不得让游标越过（要么先抽完，要么记 `droppedUnextracted`）。
3. 保持窗口连续（游标是单高水位，跳项=永久丢中间）。

**验收**：构造 100 条消息单回合，最终游标覆盖到末条且末尾事实落盘；无新回合时 headless 也抽完（或明确记账丢弃）；`extract`/`extract-window` 回归。

### G2. 重启/关闭恢复未抽取（P2）

**证据**：缓冲只由 `session/event` 累积（`registerAutoExtract`）；DSH 类型注明恢复时会话 seed events 不重放 `session/event`。原生 `wdi`（约 13800164）每回合读 sessionStore，`retire drain`（约 13972179）关闭前 drain。

**改法**：
1. 在 `session/event` 之外，尝试从 `ctx.get("sessions")?.load?.(id)` / `agent.session` 的持久化消息重建最近窗口（先核实 DSH 暴露的 API，参考 `dsh-session` 包的 `loadSession`/`snapshot`）。
2. 插件卸载/进程退出前不能异步 drain（插件层没有可靠钩子）——至少做到“重启后第一回合把持久化里的未抽取区间补上”。
3. 无 API 时明确写进限制，不做假恢复。

**验收**：模拟“有 session 历史文件、无 event 回放”的会话，首个 turn-stopping 能从历史补抽最近区间；不重复抽已游标覆盖的部分。

### G9. 规则段回到 system，索引留 context（P1，需决策）

**证据**：原生 `J8n`（约 13076815）把 `# Memory` 作为 system 段（cacheHint dynamic）；插件 v0.10 起把整个 Memory 段（含规则/Notes）塞进 `systemPrompt.context` 的 user 快照。DSH 的 context 快照是“背景上下文”，模型对“规则”的遵循弱于 system。

**改法**：拆成两段注册：
- `systemPrompt.section`：`# Memory` 规则 + Notes + agent memory 提示（稳定，不含索引）；
- `systemPrompt.context`：`Contents of <MEMORY.md>` 索引 + 各 scope 目录（随文件变化）。

风险：system 段一变就打断前缀缓存——所以规则段必须**只依赖配置**（writeEnabled/工具集/preset），不能含索引或 mtime；索引继续走 context。memo key 要把“规则段”和“索引段”分开。

**验收**：默认 native 下规则在 system（可用 mock 断言 `section` 注册）、索引在 context；索引增删不改变 system 文本；缓存前缀在连续回合稳定。

### G3. 抽取角色句（P2）

原生 `_di`（约 13795537）首段：`You are now acting as the memory extraction subagent. Analyze the most recent ~N messages above and use them to update your persistent memory systems.` 插件 system 缺这句，只有规则与 JSON 契约，模型更易判空。

**改法**：`EXTRACT_MEMORY_RULES` 顶部加角色句（逐字符取原生，去掉工具/Read 段），保留 JSON 契约在末尾；system 仍 ≤4500。

**验收**：`extract-system` 断言含 `memory extraction subagent`；长度与尾部契约不变；真实 headless 空写入率有改善（至少跑 3 次记录）。

### G4. 只删顶层 HTML 注释（P3）

`stripIndexMeta` 用 `replace(/<!--[\s\S]*?-->/g,"")` 删所有注释；原生 `tcc`（约 13074964）用 marked 的 html token，只删顶层块。复现：`- item\n  <!-- c -->` 插件会删掉列表项内注释，原生保留。

**改法**：只剥离“行首（0–3 空格）且整行是注释”的块，或注释前后是空行/文档边界；列表项缩进内的不删。与既有“未闭合 `<!--` 不吞后续”状态机合并测试。

**验收**：`func`/`smoke` 增用例：顶层注释删、列表内缩进注释保留、未闭合不吞后续；与原生 509 组随机索引比对重跑。

### G5. flow-map frontmatter 补戳（P3）

`stampFrontmatter` 遇 `metadata: {type: user}` 返回 null（不猜结构）；原生用真 YAML 解析后补 `node_type`/`originSessionId`。触发：模型直写 flow map。

**改法**：只支持单行 flow map 且键值都是标量的窄情形：解析 `{k: v, ...}`（尊重引号），改写成 block map 或就地追加键；含嵌套/多行/注释的仍跳过。锁内重读+乐观并发不变。

**验收**：flow map 文件被补戳且语义不变；嵌套/多行 flow map 仍跳过；`save-append-edges` 增用例。

### G6. native 风格与 `injectGlobal` 语义（P3）

`buildNativeMemorySection` 对 `scope !== "project"` 一律跳过（原生无 global）。但插件允许 `injectGlobal:true` 写入/工具读 global，配置语义变成“可写不可见”。

**改法**：二选一，写进文档：
- A（推荐）：`injectGlobal:true` 时 native 也注入 global 索引（标注“global”），偏离原生但符合配置直觉；
- B：`injectGlobal:true` 且 `promptStyle=native` 时直接报配置冲突（status 警告），或强制 global 只在 plugin 风格可见。

**验收**：native + injectGlobal 的行为与文档一致；`memory_status`/README 说明。

### G7. 子目录回溯 vs 精确哈希（P3，需决策）

`findProjectDir` 从 cwd 向上回溯，复用最近祖先的 memory；原生 `Oqe`（约 13308924）只按 workspaceRoot 精确哈希。触发：以子目录为 workspace，祖先有记忆 → 子目录会话读写祖先项目记忆，根目录反而读不到。

**改法**：默认改为精确哈希；`fallbackCwd` 保留给显式回退；向上回溯做成配置（`ancestorLookup:false` 默认）。若保留回溯，至少在注入文本里标出“来自祖先目录”。

**验收**：子目录会话默认不读祖先记忆；`fallbackCwd` 行为不变；迁移说明写 README。

### G8. 无 cwd 的 user-scope agent memory（P3）

`registerPrompt` 的 text 在 `!cwd` 时整段返回 ""，连 `agentMemoryScope:"user"`（不依赖 workspaceRoot）也丢。原生 `jgc`（约 13639094）的 user scope 只用 storageRoot。

**改法**：无 cwd 时仍构造 agent memory 段（user scope），只跳过 MEMORY.md 索引部分；`grantDirs` 已支持 user scope 无 cwd，保持一致。

**验收**：无 cwd + user scope 能注入 agent memory 段与索引；project/local 仍跳过。

---

## 3. 「明确不做」复核（本轮结论）

沿用 NEXT-v0.11 §3 的清单，但**翻案两项**：

| 项 | 结论 |
|---|---|
| semantic-recall | 不翻：原生 `kV=scc(false)` 仍是死代码 |
| Dream / 整理 | 不翻：只有遥测枚举 |
| 完整 YAML 解析 | 不翻：零依赖；但 G5 的窄 flow map 值得补 |
| meta_user 附件通道 | **部分翻案**：附件正文不复刻，但 Memory 规则应回到 system（见 G9） |
| 硬删除 / 中文 slug / 共享锁 | 不翻（归档可恢复 / 可读性 / 原生无锁） |
| 抽取器完整工具集 | 不翻（原生也禁止 grep 源码）；但「只取最旧窗口」翻案（G1） |
| 全量 providerEntries | 不翻（有界窗口合理）；但窗口必须覆盖尾部 |
| 路径级审批 | 不翻（DSH 无按路径 allow API） |
| 写授权整个 memoriesRoot | **建议收窄**：原生 `cCt`（约 5529097）只放行当前 memoryRoot；插件为跨项目 `[[链接]]` 保留整根，至少在 README 说明风险 |

---

## 4. 测试要求

1. 现有 **15 套全绿**（`npm test`）。
2. 新增/扩展：
   - `extract-window`：100 条单回合、无新回合续抽、积压不丢（G1）。
   - 新 `resume-recovery`：seed 历史无事件的会话补抽（G2，若 DSH API 可行）。
   - `extract-system`：角色句（G3）。
   - `func`/`smoke`：顶层/缩进注释（G4）。
   - `save-append-edges`：flow map 补戳（G5）。
   - `memory-notes`/`smoke`：system/context 拆分（G9）。
3. **有效性自证**：每套新断言先在基线 `16fb03b` 上跑，应当 FAIL；命令：
   `git show 16fb03b:index.js > "$TEMP/index-v0110.mjs" && node tests/xxx.mjs "$TEMP/index-v0110.mjs"`
4. 真实 DSH 验证（至少 1 次，改完各项后）：
   ```
   mkdir -p D:/zcode文件/_tmp/v12-check D:/zcode文件/_tmp/v12-mem
   printf -- "- id: zcode-memory\n  config:\n    memoriesRoot: D:/zcode文件/_tmp/v12-mem\n" > D:/zcode文件/_tmp/v12-patch.yml
   cd D:/zcode文件/_tmp/v12-check
   DSH_HOME=D:/DeepSeek-DSH DSH_PERMISSION_MODE=workspace-write ZCODE_MEMORY_DEBUG=1 \
     node %APPDATA%/npm/node_modules/@deepseek-ai/dsh/lib/bin.js --profile headless \
     --patch D:/zcode文件/_tmp/v12-patch.yml "把这个项目的发布命令记到长期记忆：pnpm release（产物 dist）"
   ```
   检查日志：`prompt channel`、`sandbox grant`、`extract native tools`、`extract applied`；完成后删除临时目录。

---

## 5. 强制子代理复查（沿用 NEXT-v0.11 §5）

实现完成、自测全绿后，必须另开 3 个只读代理并行复查（逐条正确性 / 对抗新风险 / 边界实测），禁止编辑/提交仓库；脚本放 `%TEMP%`，用 `git show <sha>:index.js > %TEMP%\index-<sha>.mjs` 导出审查对象。

- P0/P1 必修，P2 修或写明保留理由，P3 可留。
- FAIL 必须本地复现 → 修复 → 新测试锁定，不得只改测试。
- 报告要点写进 HANDOFF 新章节。

---

## 6. 发布流程

1. `npm test` 全绿。
2. `git add -A && git commit`（每项独立提交亦可）。
3. `git push origin main`；github.com:443 被重置时走：
   `py -3.11 -I D:\legado-work\tools\push_commit_api.py <repo> sssdex/dsh-zcode-memory main <远端完整 sha> <本地完整 sha>`
   再 `py -3.11 -I D:\legado-work\tools\import_objects.py <repo> sssdex/dsh-zcode-memory main` 收敛。
   **坑：Git Data API 只认完整 40 位 sha；短 sha 会 404。**
4. tag/release：
   - 先 `gh api -X POST repos/sssdex/dsh-zcode-memory/git/refs -f ref=refs/tags/v0.12.0 -f sha=<完整 sha>`；
   - 再 `gh release create v0.12.0 --title ... --notes-file ...`（`--target <sha>` 会 422）。
   - `gh` 需 `HTTPS_PROXY=http://127.0.0.1:2080`。
5. 更新 README 配置表/对齐度/限制 + HANDOFF 新章节。
6. 重启 DSH 桌面（↻）。

---

## 7. 读 zcode.cjs 的姿势

15MB 单文件，不要整文件读：

```bash
node -e "const s=require('fs').readFileSync('D:/zcode/resources/glm/zcode.cjs','utf8');const i=s.indexOf('KEYWORD');console.log(i);console.log(s.slice(i-500,i+2000))"
```

本轮代理确认的偏移（重打包会变，失效就按关键词重搜）：
- Memory 段 `J8n`：约 `13076815`（搜 `# Memory` + `Contents of`）
- Notes `fcc`：`13083167`（搜 `Memory, notes and feedback`）
- 注释剥离 `tcc`：约 `13074964`（搜 `html` / `strip`）
- 抽取 prompt `_di`：`13795769`（搜 `extraction subagent`）
- 抽取调度 `z_c`/`e7n`/`wdi`：约 `13798588` / `13782254` / `13800164`
- agent memory 根 `jgc`：约 `13639094`
- 敏感段 `k5a`/`x5a`：约 `5529139`
- 记忆文件放行 `cCt`：约 `5529097`

---

## 8. 建议开工顺序

1. **G1**（尾部/积压续抽）——P1、用户可感知、测试最好写。
2. **G3**（角色句）——1h，顺手做。
3. **G9**（system/context 拆分）——先写设计小记再改，注意缓存前缀。
4. **G2**（重启恢复）——先核实 DSH sessionStore API；不可行就写进限制。
5. **G8 → G4 → G6 → G5**（小修）。
6. **G7** 与「写授权收窄」——需要用户确认的决策项，最后做。
7. 三代理复查 → 修复 → v0.12.0 发布。

---

## 9. 踩坑清单（v0.11 新增）

- **Git Data API 只认完整 sha**；`gh release create --target <sha>` 422，必须先建 tag ref。
- **上下文快照是追加**：索引每次变化都会多一条 user 快照；规则段若走 system，必须与索引分离，否则每次都破坏前缀缓存。
- **`ctx.get("sandboxPolicy")` 可能晚挂载**：只能在 `agent/created`/`agent/status` 懒取。
- **多目录 grant 部分失败要重试**：同 key 下按缺失目录补授；一个都没成功不要记状态。
- **`buildTranscript` 用户消息只截断不省略**：先按条数分额度，再看尾部；无 user 窗口从末条往回。
- **抽取 system 约 4.0–4.4KB**：`autoExtractMaxChars ≤ ~4.2k` 会被 system 吃穿。
- **敏感段守卫要读侧一致**：`walkMd` 跳过敏感目录，否则出现“可见可读但不可改删”的僵尸条目。
- **DSH 不热更插件代码**：改完必须整进程重启；桌面进程启动时间 < index.js mtime 就是旧码。
- **零依赖是硬约束**：symlink 下裸 import `@deepseek-ai/*` 会失败；服务用 `ctx.get("name")` 软取。

---

## 10. 交接摘要（给新会话的第一条消息）

> 接手 `D:\DeepSeek-Workspace\dsh-zcode-memory` v0.12：基线 `16fb03b`（v0.11.0）。先读本文件 §0–§2，按 §8 顺序做：G1 长回合尾部/积压续抽 → G3 抽取角色句 → G9 规则回 system/索引留 context → G2 重启恢复 → 小修 G8/G4/G6/G5 → G7 与授权收窄待确认 → 三代理复查 → v0.12.0。每项先写对基线会 FAIL 的测试；完成后跑 `npm test` + 一次真实 headless。
