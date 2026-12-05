# dsh-zcode-memory — v0.11 交接文档（与 ZCode 剩余差距）

生成时间：2026-12-05（v0.10.1 发布后）。**新会话从这里接手：先读完 §0–§2 再动代码；§5 的「子代理复查」是硬要求。**

> **状态（2026-12-05）：A–E 已全部落地（`cc2824c`），三个独立代理复查完成，修复与验收记录见 HANDOFF 第 24 节。** 本文件保留为任务卡与验收口径。

---

## 0. 基线

| 项 | 值 |
|---|---|
| 仓库 | `D:\DeepSeek-Workspace\dsh-zcode-memory`（零依赖 ESM，单文件 `index.js`，约 5,300 行） |
| 版本 / HEAD | `0.10.1` / `5b2be0d`，远端 `sssdex/dsh-zcode-memory` main 同 sha |
| tag / release | v0.8.1、v0.9.0、v0.9.1、v0.10.0、**v0.10.1** |
| 测试 | `npm test` → tests/ 十一套（smoke、func、extract、extract-retry、abort-loop、append-race、native-tools、native-tools-edge、save-append-edges、context-memo、sandbox-grants）全过 |
| 安装 | `D:\DeepSeek-DSH\profiles\{desktop,dsh-tui,headless}\package.json` 均为 `link:D:/DeepSeek-Workspace/dsh-zcode-memory`；**改完 index.js 必须整进程重启 DSH**（桌面右上角 ↻） |
| DSH 版本 | 本机 `0.2.2-rc.3`；插件 `engines.dsh >=0.2.2-rc.3`（批量 `ctx.tools.execute({calls})` 从这版开始） |
| 基准实现 | `D:\zcode\resources\glm\zcode.cjs`（15MB esbuild 产物，**不要整文件读**；用 §8 的 node 截取片段） |
| 上一轮结论 | HANDOFF.md 第 22（v0.10 实现）、23（三方审查修复）节；README 的「对齐度」「限制」章节 |

### 关键函数地图（当前行号，改动后漂移，用函数名搜）

| 函数 | 行 | 作用 |
|---|---|---|
| `apply` | 4862 | 入口：`registerPrompt` 双通道、工具/命令/事件注册 |
| `promptMemoKey` | 250 | 注入文本 memo key（cwd + preset + 各 MEMORY.md stat + 配置开关） |
| `appendIndexLineIfAbsent` | 1157 | save 的 O_APPEND（fd 写 + fsync + POSIX `O_NOFOLLOW`） |
| `registerSandboxGrants` | 1690 | 每会话 `registerWritableRoot`，开关/换根/卸载撤权 |
| `registerWriteTools` | 1713 | memory_save/update/delete/list/status/reindex |
| `stampExternalWrites` | 2872 | 直写 `.md` 补 `node_type`/`originSessionId` |
| `registerSubagentGuard` | 2939 | 子代理/只读模式的 pre-execute 拒绝 |
| `applyExtraction` | 3279 | 最终 writes 落盘（create/update/replace/forget） |
| `extractToolSchemas` | 3739 | 抽取代理可见 schema（只读白名单） |
| `runMemoryToolAgent` | 3774 | 真 tool-calling 抽取循环 |
| `runExtraction` | 3963 | 清单/对话预算、native→legacy 回退、refine、落盘 |
| `extractWindowFor` | 4058 | 按游标切窗口（当前固定 `autoExtractMaxMessages`=24） |
| `nativeMemoryHeader` | 4592 | 原生 `# Memory` 全文（types/rules/frontmatter） |
| `buildNativeMemorySection` | 4624 | Memory 段 + `Contents of …` 索引块 |
| `buildAgentMemorySection` | 4815 | persistent agent memory 段（agentPreset 过滤） |
| `agentMemoryRoot` | 4802 | user/project/local 三 scope 目录 |

### 配置默认值（`DEFAULTS`，约第 42 行起）

`injectGlobal:false`、`injectDate:false`、`promptStyle:"native"`、`promptChannel:"context"`、`autoExtract:true`、`autoExtractToolAgent:true`、`autoExtractNativeTools:true`、`autoExtractAgentRounds:5`、`autoExtractMaxWrites:5`、`autoExtractMaxChars:24000`、`autoExtractToolChars:12000`、`agentMemoryEnabled:false`、`keepIndexLinks:true`。

---

## 1. 本轮范围（用户已确认）

用户选择 **P0 + P1 一起做**：A、B 为提示词级对齐（用户可感知），C、D、E 为集成/边界补齐。目标版本 `v0.11.0`，每项独立提交，全部做完先跑子代理复查（§5）再发布。

| 编号 | 项 | 级别 | 预估 |
|---|---|---|---|
| A | 补 `# Memory, notes and feedback` 段（native 风格） | P0 | 2h |
| B | 抽取器 system 复用 Memory 规则 + Notes | P0 | 3h |
| C | persistent agent memory 的沙箱授权与工具可达性 | P1 | 1 天 |
| D | 长回合动态抽取窗口 | P1 | 0.5–1 天 |
| E | 写路径敏感段守卫 | P1 | 3h |

---

## 2. 任务卡

### A. 补 Memory Notes 段（P0，约 2h）

**证据**：原生 `zcode.cjs` 偏移 `13083167` 的 `fcc` 数组，独立 system 段，开头即 `# Memory, notes and feedback`，正文（逐字符，英文）：

```
# Memory, notes and feedback
This adds to the Memory section and takes precedence over it. The rules about saving apply only if this session has a directory for saving memories.

Save only what is applicable and durable:
applicable: it would directly change your behavior in future sessions, such as an approach the user corrected or steered you away from, or a standing preference they expressed. Not ambient code context or state.
durable: it applies to multiple future sessions and tasks, not just this one. Not transient task plans or status. If you are uncertain whether something is durable, assume it is not and do not save it.

Avoid saving an unnecessary record of completed work (commits, merges, review outcomes, status summaries). Pointers to external resources and environment facts the user would otherwise have to restate are still worth saving.

Don't overindex on soft feedback - give it the appropriate weight based on the context, and if you can't tell whether it's an instruction or just a comment, ask once but carry on. When saving feedback, record the specifics (what, who, when, why, scope) and label your own interpretations as yours.

Same for your notes - if they contain some caution or limitation, question whether the reason still holds and drop it if not. This isn't a reason to take risky, irreversible, destructive actions without confirmation though, and an old or general go-ahead doesn't count as confirmation, so if the caution is about these kinds of actions then keep it until a human gives confirmation (even if you wrote it yourself).

Don't create planning, decision, or analysis documents unless the user asks for them — work from the context, not intermediate files.
```

**落点**：新增 `NATIVE_MEMORY_NOTES`（上述文本按行数组）。`buildNativeMemorySection` 在 `header` 之后、索引块之前追加：`c.writeEnabled` 时才加（只读模式不教保存规则）；`promptStyle:"plugin"` 已有中文等价（`"只保存 applicable 且 durable…"`），**不要重复注入**。

**验收**：
- 默认 native 文本包含 `applicable` / `durable` / `completed work` / `planning` 各一次；
- `writeEnabled:false` 时不出现；
- plugin 风格文本不含英文 Notes；
- 新增 `tests/memory-notes.mjs`（对 v0.10.1 应 FAIL）。

### B. 抽取器 system 复用 Memory 规则 + Notes（P0，约 3h）

**证据**：原生 `_di`（偏移约 `13795769`）的抽取提示词要点：
- `You are now acting as the memory extraction subagent. Analyze the most recent ~N messages above…`
- `Apply the memory types, what-not-to-save criteria, and frontmatter format from the Memory section of your system prompt — it is already in your context above.`
- `If nothing is worth saving, output only 'Nothing to save.' Do not explain why.`
- 工具策略与两轮策略（读并行→写并行）由 harness 保证；插件不需要复刻写工具。
原生 `n7n` 把**全量 providerEntries（含系统 Memory 段）**放进抽取上下文；插件当前 `EXTRACT_SYSTEM` 只是 1.5KB 中文摘要，类型/边界/正反例都更弱。

**改法**：
1. 提取 `nativeMemoryHeader` 中「types + when_to_save + body_structure + 不要存 + frontmatter 模板」部分为可复用片段（或新增 `EXTRACT_MEMORY_RULES`，逐字符取原生文本），去掉 “write to it directly with the Write tool / do not run mkdir” 这类机制描述，换成「你只能通过最终 writes JSON 落盘，不要调用写工具」。
2. 新增 `buildExtractSystem(cfg)` = `EXTRACT_MEMORY_RULES` + `NATIVE_MEMORY_NOTES` + 现有 `AGENT_SYSTEM_TOOLS` 的工具/结束条件（JSON 约束放最后，避免长文本稀释）。
3. `runMemoryToolAgent(ctx, cfg, selection, basePrompt, info, system)` 增加 system 入参；`runExtraction` 构造一次并传给 native / legacy 两个分支（legacy 的 `AGENT_SYSTEM` 也可复用）。
4. `runExtraction` 的 `systemLen` 预算改为实测 `buildExtractSystem(cfg).length`（含 schema 估算，可留 200 字符余量）。

**验收**：
- mock llm 断言 system 含 `when_to_save`、`applicable`、`durable`，且 JSON 约束在最后 300 字符内；
- system 总长 ≤ 4,500 字符（记录实测值）；
- `native-tools` / `extract` 回归全过；
- 新增 `tests/extract-system.mjs`。

### C. agent memory 的沙箱授权与工具可达（P1，约 1 天）

**现状**：`registerSandboxGrants` 只授 `memoriesRoot`；`agentMemoryRoot` 的 user scope 在 `<agentMemoryStorageRoot>/agent-memory`（默认 `~/.zcode/agent-memory`），project/local 在 `<cwd>/.zcode/agent-memory[-local]`。`agentMemoryEnabled` 开启后模型被要求用 Write/Edit 直接维护这些目录——user scope 会被沙箱拒绝；project/local 在 cwd 内通常可写。

**改法**：
1. `registerSandboxGrants` 的 grant 改为多目录：`memoriesRoot` + （若 `agentMemoryEnabled && agentMemoryScope`）对应 scope 根。Map 值改 `{ dirs: [...], dispose: [fn...] }`，换根/关开关/卸载时逐个 dispose。
2. scope 根：user → `<storageRoot>/agent-memory`；project/local → `<cwd>/.zcode/agent-memory[-local]`。**先核实原生用 workspaceRoot 还是 session cwd**（`zcode.cjs` 的 `jgc`/`Mgc` 附近；DSH `session.header` 是否有 workspace 字段）。
3. 工具可达性：`ctx.tools.schemas(agent)` 里没有 `Write`/`Edit` 时，`buildAgentMemorySection` 不要注入「用 Write 直接写」的段（改成“本会话没有写工具，agent memory 只读”或整段跳过）；验收时覆盖 restricted preset。

**验收**：workspace-write 下 user scope Write 成功；`agentMemoryEnabled:false` 不注册；无 Write 工具时不出现误导提示；扩展 `tests/sandbox-grants.mjs`（多目录/撤权顺序/scope 切换）。

### D. 长回合动态抽取窗口（P1，约 0.5–1 天）

**现状**：`extractWindowFor` 固定 `autoExtractMaxMessages`(24) 条，`runExtraction` 再按 `autoExtractMaxChars` 截断。原生按游标取全部 durable messages，prompt 只要求模型看最近 ~N 条。

**改法**：
1. 默认窗口提到 48 条（新配置 `autoExtractMaxMessages` 仍可调）；窗口保持连续，仍按现有「最新用户消息最多扩到 3×」逻辑。
2. 超预算时从**尾部**保留最新用户消息与其后内容，中段工具结果按单条 2k 截断（`buildTranscript` 已按预算裁剪，核实是否需要“中段省略提示”）。
3. 被裁掉的未抽取事件仍走现有 `droppedUnextracted` 记账（不要重复计）。
4. 不建议全量 `session.deriveMessages()`：成本与零依赖约束都不划算。

**验收**：构造 30 条工具结果的回合，末尾事实仍能被抽取；prompt ≤ `autoExtractMaxChars + autoExtractToolChars`；`extract`/`extract-retry` 回归；新增 `tests/extract-window.mjs`。

### E. 写路径敏感段守卫（P1，约 3h）

**证据**：原生归一化函数 `T5a` / 判定 `x5a` / 集合 `k5a`（`zcode.cjs` 偏移 `5529139` 附近）：

```js
// 归一化：小写 → 去掉 bidi/零宽/ufeff → split(":",1)[0] → 去尾部 [. ]+
k5a = new Set([".git","hooks",".husky",".githooks","node_modules",".vscode",".idea","head","config","objects","refs",".claude",".zcode","skills","commands","agents",".cargo",".devcontainer",".yarn",".mvn"])
```
按 `[\\/]+` 分段，任一段命中即拒绝；`kX` 只做包含性（`relative` 不以 `..`/绝对路径开头）。

**改法**：新增 `isSafeMemoryPath(rel)`（逐字符复刻上述归一化与集合），在这些落盘/拒绝点接入：
- `memory_update` / `memory_delete` 的 `rel` 参数；
- `applyExtraction` 的 create/update 目标（`name`/`rel`）与 `forget`；
- `memory_save` 的 slug 生成（slug 本身不含分隔符，防御性检查）；
- `stampExternalWrites` 与 `registerSubagentGuard` 的直写目标（拒绝而非跳过补戳）；
- `memory_reindex` 扫描到的文件（敏感段里的 `.md` 不补行）。

**验收**：`memory/sub/x.md` 允许；`memory/.git/x.md`、`hooks/x.md`、`node_modules/x.md`、`.zcode/x.md`、`skills/x.md`、`commands/x.md`、`agents/x.md` 全部拒绝；错误信息说明命中段；新增 `tests/sensitive-path.mjs`。

---

## 3. 明确不做（沿用 + 本轮结论）

| 项 | 原因 |
|---|---|
| semantic-recall 选择器/预算 | 原生 `kV=scc(false)` 固定 `default-index`，分支运行时不可达（死代码） |
| Dream / 整理 | 只有遥测枚举与未使用字段，无执行路径 |
| 完整 YAML 解析（锚点/别名/块标量） | 零依赖硬约束；现有逐行保守解析已覆盖实际 frontmatter |
| meta_user 附件通道原样复刻 | DSH 附件只给句柄路径不给正文；`systemPrompt.context` 已是最接近等价 |
| 硬删除 | `_archive` 可恢复是刻意选择 |
| 中文 slug 改 ASCII | 中文文件名可读性优先；原生本身也会回退 `project` |
| 与 ZCode 共享记忆锁 | 原生没有锁；目录锁 + 乐观并发 + O_APPEND 已更强 |
| 抽取器完整工具集（Read/Grep/Bash/Write/Edit） | 原生 prompt 禁止 grep 源码；插件只读白名单 + 最终 JSON 更安全 |
| 全量 providerEntries | 有界窗口 + 工具结果是成本更优的等价策略 |
| 路径级审批放行 | DSH 审批是 session 级策略，无按路径 allow API |
| `--memory-bench` CLI 开关 / 遥测事件 | 插件不扩展 DSH CLI；`/memory status` 已可观测 |
| 指令文件合并注入 | `dsh-agent-instructions` 已独立注入 AGENTS.md 链 |

---

## 4. 测试要求

1. 现有 **11 套全绿**（`npm test`）。
2. 新增 5 套：`memory-notes.mjs`、`extract-system.mjs`、`extract-window.mjs`、`sensitive-path.mjs`，并扩展 `sandbox-grants.mjs`（多目录）。
3. **测试有效性自证**：每套新测试先在基线 `5b2be0d` 上跑一遍——A/B/E 属“缺失型”，旧版必须 FAIL；C/D 用断言差异或旧行为对照。命令：
   `git show 5b2be0d:index.js > /tmp/index-v0101.mjs && node tests/xxx.mjs /tmp/index-v0101.mjs`
4. 真实 DSH 验证（至少 1 次，改完各项后）：
   ```
   mkdir -p D:/zcode文件/_tmp/v11-check D:/zcode文件/_tmp/v11-mem
   printf -- "- id: zcode-memory\n  config:\n    memoriesRoot: D:/zcode文件/_tmp/v11-mem\n" > D:/zcode文件/_tmp/v11-patch.yml
   cd D:/zcode文件/_tmp/v11-check
   DSH_PERMISSION_MODE=workspace-write ZCODE_MEMORY_DEBUG=1 node <dsh>/lib/bin.js --profile headless \
     --patch D:/zcode文件/_tmp/v11-patch.yml "把这个项目的发布命令记到长期记忆：pnpm release（产物 dist）"
   ```
   检查日志：`prompt channel context`、`sandbox grant`、`extract native tools`、`extract applied`；完成后删除临时目录。
5. `tests/` 里不要把真实路径/用户名写死；mock 参照 `tests/smoke.mjs`、`tests/native-tools.mjs`。

---

## 5. 强制子代理复查（用户明确要求）

**实现完成、自测全绿之后，必须另开 3 个子代理做独立审查**（不能只用测试自证）。三个代理并行，全部只读，禁止编辑/提交仓库；实验脚本放 %TEMP%，用 `git show <sha>:index.js > %TEMP%\index-<sha>.mjs` 导出审查对象，报告里区分「提交版」与「工作区未提交改动」。

### 5.1 逐条正确性代理（prompt 模板）

> 你是独立审查代理，只审查不改代码。对象：D:\DeepSeek-Workspace\dsh-zcode-memory，提交 `<新 sha>`。规格在 NEXT-v0.11.md §2（A–E），文档声称见 README/HANDOFF。逐条核对：A 的 Notes 文本是否逐字符、注入位置与只读分支；B 的抽取 system 是否含 when_to_save/applicable/durable、JSON 约束是否在末尾、预算计算是否同步；C 的 grant 多目录/撤权/scope 根/工具可达；D 的窗口连续性/预算/丢弃记账；E 的敏感段归一化是否与原生 `T5a` 一致、接入点是否齐全。另核对 README/HANDOFF 与实际代码的不一致。输出 ≤12 条问题（P0–P3、文件:行、触发条件、证据/复现），确认项一行「已核对通过」。

### 5.2 对抗新风险代理（prompt 模板）

> 你是对抗性审查代理，目标是找出本轮改动引入的新风险与回归。对象同上，只读。重点：Notes 段过长是否稀释 JSON 约束/挤占预算；抽取 system 复用是否把「用 Write 直接写」带进抽取（会让抽取器尝试写工具）；agent memory 多目录授权是否扩大沙箱范围、换 scope 时旧目录是否撤权、无 Write 工具时提示是否误导；动态窗口是否破坏「连续窗口/游标只推到实际送入的最后一条/dropped 记账」；敏感段守卫是否会误伤合法子目录或 `_archive`；旧路径（plugin 风格、legacy JSON 代理、只读模式）是否回归。给 ≤10 条（P0–P3、触发条件、影响、证据）+ 3 条值得补的测试。

### 5.3 边界实测代理（prompt 模板）

> 你是边界实测代理，只做实验不改仓库。在 %TEMP% 下构造测试：A 的写开关/plugin 风格/空库；B 的 system 长度与 JSON 约束位置；C 的 user/project/local 三 scope 授权、换 scope、卸载、缺 Write 工具；D 的 30 条工具结果窗口、超预算、丢弃记账；E 的 `.git`/`hooks`/`node_modules`/`.zcode`/`skills`/`commands`/`agents`/`.cargo`/`.yarn` 与 bidi 后缀变体（`skills\u200b`、`.git.`、`C:` 前缀）。每条结论 PASS/FAIL + 期望/实际；FAIL 给最小脚本路径。

### 5.4 处理规则

- FAIL 必须本地复现 → 修复 → 用新测试锁定；不得只改测试。
- 三个代理的报告去重后逐条处理；P0/P1 必须修，P2 修或写明保留理由。
- 复查后若改动代码：再跑 `npm test` + 一次真实 headless，发 `v0.11.1`（或并入 v0.11.0，若尚未发布）。
- 审查报告要点写进 HANDOFF 新章节。

---

## 6. 发布流程（沿用 HANDOFF §5）

1. `npm test` 全绿（11 + 新增）。
2. `git add -A && git commit`（每项独立提交亦可）。
3. `git push origin main`；失败则：
   `py -3.11 -I D:\legado-work\tools\push_commit_api.py <repo> sssdex/dsh-zcode-memory main <远端头> <本地头>`
   推送后 `py -3.11 -I D:\legado-work\tools\import_objects.py <repo> sssdex/dsh-zcode-memory main` 收敛。
4. `git tag v0.11.0 && git push origin v0.11.0`；`gh release create`（在仓库目录内执行）。
5. 更新 README 配置表/对齐度/限制 + HANDOFF 新章节。
6. 重启 DSH 桌面（↻）。

---

## 7. 踩坑清单（新会话最容易再踩）

- **apply 时 `ctx.get("sandboxPolicy")` 可能 undefined**：服务晚挂载；必须在 `agent/created`/`agent/status` 里懒取（v0.10.1 已这么做，别退回 apply 判空）。
- **memo key 必须含 `agentPreset` 与所有影响文本的配置**：否则同 cwd 不同 preset 会话 200ms 内串 15KB 段（v0.10.0 的真 bug）。
- **批量 `ctx.tools.execute({calls})` 需要 dsh ≥0.2.2-rc.3**：旧版是单调用 `execute(exec)`；已做形状探测 + 永久回退。
- **`registerWritableRoot` 的 disposer 属于 sandboxPolicy 的 fiber**：插件卸载不会自动撤销，必须 `ctx.effect` 清理（v0.10.1 已加）。
- **DeepSeek 适配器要求每条 `tool_use` 紧跟 `tool_result`**、历史末尾不得悬挂、同轮 id 唯一；最后一轮不要声明 tools。
- **Edit 的 `old_string` 会连带删后续行**：改函数体优先整段替换；改完立刻 `node --check index.js`。
- **提示词变长会稀释 JSON 约束**：system 里把「只输出 JSON」放最后，并跑 `native-tools` 回归。
- **测试有效性**：新测试先对旧提交跑一遍确认会 FAIL，否则锁不住回归。
- **DSH 不热更插件代码**：改完必须整进程重启；桌面进程启动时间 < index.js mtime 就是还在跑旧码。
- **零依赖是硬约束**：symlink 下裸 import `@deepseek-ai/*` 会失败；需要服务用 `ctx.get("name")` 软取。
- **`.zcode` 在敏感段集合里**：agent memory 的 project/local 根就在 `<cwd>/.zcode/...`，E 的守卫只作用于**记忆根内的 rel**，不要误伤这些授权目录本身。

---

## 8. 读 zcode.cjs 的姿势

15MB 单文件，**不要整文件读**；用 node 截取周边文本：

```bash
node -e "const s=require('fs').readFileSync('D:/zcode/resources/glm/zcode.cjs','utf8');const i=s.indexOf('KEYWORD');console.log(i);console.log(s.slice(i-500,i+2000))"
```

本轮已确认的偏移（会被重打包改掉，失效就重新搜关键词）：
- Memory Notes `fcc`：`13083167`（关键词 `Memory, notes and feedback`）
- 抽取提示词 `_di`：`13795769`（关键词 `extraction subagent`）
- 敏感段 `k5a` / `x5a`：`5529139`（关键词 `containsSensitiveMemoryPathSegment`）
- Memory 段 `J8n`/`icc`：搜 `# Memory` + `Contents of`

---

## 9. 建议开工顺序

1. **A**（Notes 段，纯文本）
2. **E**（敏感段守卫，纯校验，测试好写）
3. **B**（抽取 system，依赖 A 的常量）
4. **C**（agent memory 授权，需先核实 workspaceRoot API）
5. **D**（窗口，动 dropped 记账，放最后）
6. 三代理复查（§5）→ 修复 → v0.11.1
7. 每项做完：`npm test` + 一次真实 headless，再提交。
