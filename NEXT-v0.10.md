# dsh-zcode-memory — v0.10 交接文档

生成时间：2026-12-05（v0.9.1 发布后）。新会话从这里接手，先读完第 1 节再动代码。

> **状态（2026-12-05，v0.10.1）：N1–N5 已全部完成并实测**，`npm test` 十一套全过。本文件保留为设计与验收记录；完成细节见 HANDOFF.md 第 22–23 节、README 配置表。
> 完成方式：N4 核实为标准 preset 自带 `dsh-time-context`（injectDate 默认改 false）；N3 `registerSandboxGrants`（服务懒取，修正 apply 时为 undefined 的坑）；N2 `promptChannel:"context"`；N1 `O_APPEND` 追加；N5 `runMemoryToolAgent` 真 tool-calling。
> **口径校正**（实现与下文草稿的差异）：memory context `order` 实际是 155（date 150）；`injectDate` 已是 `false`（第 1 节仍是 v0.9.1 基线）；测试从五套扩到十一套；三方审查后的 12 项修复见 HANDOFF 23。

---

## 1. 基线

| 项 | 值 |
|---|---|
| 仓库 | `D:\DeepSeek-Workspace\dsh-zcode-memory`（零依赖 ESM，单文件 `index.js`，约 4,700 行） |
| 版本 / HEAD | `0.9.1` / `c3e7980`，远端 `sssdex/dsh-zcode-memory` main 同 sha |
| tag / release | v0.8.1、v0.9.0、v0.9.1 |
| 测试 | `npm test` → tests/smoke、func、extract、extract-retry、abort-loop（五套全过） |
| 安装 | `D:\DeepSeek-DSH\profiles\{desktop,dsh-tui,headless}\package.json` 均为 `link:D:/DeepSeek-Workspace/dsh-zcode-memory`，node_modules 是 symlink；**改完 index.js 必须整进程重启 DSH**（只热更配置不热更代码；进程启动时间 < index.js mtime 就是还在跑旧码） |
| 基准实现 | `D:\zcode\resources\glm\zcode.cjs`（ZCode 原生，esbuild 产物，多行超长；用 `grep -n` + `grep -o '.\{0,300\}kw.\{0,800\}'` 取片段，别整文件读） |

### 关键函数地图（当前行号，改动后可能漂移，用函数名搜）

| 函数 | 行 | 作用 |
|---|---|---|
| `apply` | 4409 | 入口：注册 2 个 section（zcode-memory 8900、current-date 9000）+ 工具/命令/事件 |
| `writeIndexGuarded` | 1077 | MEMORY.md 乐观并发写（3 次重读重算，冲突抛错） |
| `updateMemoryText` | 约 968 | update 只 patch 指定字段，保留未知 frontmatter 键 |
| `runMemoryAgent` | 3432 | 5 轮 JSON 动作抽取代理 |
| `startPending` | 3622 | idle 时启动抽取（含退避/重跑/重切窗） |
| `registerAutoExtract` | 3788 | turn-stopping / agent-status / inbox 事件 |
| `registerWriteTools` | 1567 | memory_save/update/delete/list/status/reindex |
| `extractWindowFor` | 约 3600 | 按当前 cursor 切抽取窗口（重跑不重放） |

### 配置默认值（`DEFAULTS`，第 42 行起）

`injectGlobal:false`、`injectDate:true`、`promptStyle:"native"`、`autoExtractToolAgent:true`、`autoExtractAgentRounds:5`、`autoExtractMaxWrites:5`、`agentMemoryEnabled:false`、`keepIndexLinks:true`。

---

## 2. 已完成（别再重做）

- **v0.8.x**：原生索引渲染逐字符、5 轮工具型抽取 + 两阶段 forget、游标落盘（`cursorBySession`，已修 ISO createdAt 解析）、workspaceIdentity、agent memory、乐观并发。
- **v0.9.0**：索引乐观并发、update 保留 frontmatter、未闭合注释不吞索引、抽取失败/abort 保留 pending、解析失败不推游标、injectGlobal 默认关、`_archive` 移到 `<project>/_archive`、normalizeCwd 走 resolve、atomicWrite 拒 symlink+fsync、UTF-16/NUL 拒绝、manifest 200+mtime、同名歧义报候选、`current-date` section。
- **v0.9.1（三代理复核轮）**：缺 name 写非法 YAML、flow metadata 重复键、`splitFlowPairs`（列表不被逗号切坏）、多行 description 残留续行、abort 紧循环（上限 2 + 退避）、毒丸只暂停不推进游标、global 写入黑洞、`./x.md` 索引重复、大小写 FS 同文件去重、atomicWrite 短写、`rel` 参数、plugin 风格日期抑制。
- 测试基建：`tests/` 五套 mock-ctx，`npm test`。

> 注意：截图里 F2（flow metadata）与 F3（6ms 毒丸）**已在 v0.9.1 修完**，不用再做。F1 仍未修，见 N1。

---

## 3. 未完成（按优先级，这是本次交接的核心）

### N1. F1 跨进程索引竞态收尾（P2，约 0.5 天）

**现状**：`writeIndexGuarded` 是「读 → mutate → 再读确认 → rename」。确认与 rename 之间仍有窗口，外部进程（ZCode 模型直写 MEMORY.md）恰好在此追加会丢行。实测：长驻句柄写者 8/8 丢、常规写者 2/23 丢，save 仍返回成功。单进程内测试测不出来（Node 单线程插不进同步临界区）。

**修法**：
1. `memory_save` 的索引更新改「纯追加」：先 `readUtf8Strict` 判断该 `rel` 行是否已存在，不存在就 `appendFileSync(mem, line + eol, { flag: "a" })`（O_APPEND 追加写，外部追加行不受影响）。存在时仍走 `writeIndexGuarded`（upsert 替换）。
2. `update/delete/抽取` 仍需整文件重写，无法消除窗口：保留现有 guarded + 失败抛错，在 README「限制」里写明「跨进程同时改写同一索引行时，后写者可能覆盖先写者；原生 ZCode 无锁，同样存在」。
3. 验收：用两个进程（一个 `open` 句柄持续 append、一个跑 `memory_save` 循环 200 次）验证外部行 0 丢失；正常路径（无并发）索引行数正确、无重复。

**风险**：append 前判断与 append 之间若有同名并发 save，可能产生重复索引行——`dedupeIndexLines`/reindex 可收敛，可接受。

### N2. A：索引从 system prompt 迁到 `systemPrompt.context`（P1，约 0.5 天）

**背景**：ZCode 把 MEMORY.md 作为 instruction file 注入 user 侧 `request_user_context`，不在 system prompt。DSH 有对应正规通道：`@deepseek-ai/dsh-system-prompt` 的 `PromptContext`（d.ts 原文「Dynamic model context materialized as a **durable user-role snapshot**」），由 agent-loop 渲染成 `<system-reminder>` 用户消息，每次 attempt 前 `refreshContext` 重新求值。

**收益**：索引变化不再打断 system prompt 前缀缓存，只替换尾部一条快照消息（当前每次 MEMORY.md 变动都会让 system 段缓存失效）。

**改法**：
```js
ctx.systemPrompt.context({
  name: "zcode-memory",
  order: 150,          // 100 WORKING_DIRECTORY / 110 SANDBOX / 115 APPROVAL / 120 SUBAGENT / 200 HARNESS_SOURCE
  required: true,      // 否则 profile 关掉 runtime context 时整段消失
  interpolate: false,  // MEMORY.md 含 {{ }} 会让 prompt 组装抛错
  text: (context) => { /* 复用现有 buildNativeMemorySection / plugin 分支，保持同步 */ },
});
```
- `text` 必须同步，且同一 step 可能被求值两次（refreshContext）→ 加 100–300ms memo（按 cwd + MEMORY.md mtime 做 key）。
- 新增配置 `promptChannel: "context" | "system"`（默认 `context`，保留 `system` 回退）。
- 子代理过滤保持（`isSubagentSession`）。
- 迁移后删掉原 `section` 注册（不能两处同时注入，会重复）。

**验收**：DSH 会话里 `/context` 能看到该段以 user 快照出现；改动 MEMORY.md 后重启会话，system 段文本逐字不变、只多一条新 snapshot；空库/无 cwd/子代理不注入。

### N3. C-1 + C-3：记忆目录写授权与只读工具并发标注（P1，约 0.5 天）

**背景**：DSH 工具元数据没有 `readOnly`/`needsApproval`/`riskLevel`；有 `isConcurrencySafe(args)` 和 `timeoutMs`。写工具默认走 `dsh-fs-sandbox`，`workspace-write` 的根是 `process.cwd()`，`~/.zcode/cli/memories` 在根外会被 `FS_SANDBOX_DENIED`。正规授权 API：`ctx.sandboxPolicy.registerWritableRoot(session, dir)`（runtime 有效，resume/fork 后需重注册；Windows 仅 harness 文件工具遵守）。

**改法**：
```js
ctx.on("agent/created", ({ agent }) => {
  ctx.effect(
    () => ctx.sandboxPolicy.registerWritableRoot(agent.session, expandHome(readCfg().memoriesRoot)),
    "zcode-memory.writableRoot",
  ); // 没有 ctx.sandboxPolicy 时用 ctx.get("sandboxPolicy") 软取，缺失就跳过（profile 可能不装）
});
```
- `memory_recall` / `memory_read` / `memory_list` / `memory_status` 的 `define` 里加 `isConcurrencySafe: () => true`。
- 写工具可加 `timeoutMs`（避免索引被占用时长时间阻塞）。
- 验收：主模型直接用 `Write` 写 `~/.zcode/cli/memories/**/*.md` 不再被沙箱拒绝；只读工具并行执行不排他。

**风险**：`registerWritableRoot` 在 read-only 会话模式不生效（正确行为，不要绕过）；`ctx.sandboxPolicy` 缺失时静默跳过。

### N4. current-date 去重（P2，约 0.2 天）

**争议点**：能力调研代理称 `dsh-time-context` 在 standard preset 启用、每回合注入 `Time sampled while preparing turn N, step M: <ISO> Asia/Shanghai`（日期隐含其中）；逐条正确性代理在本机 profile 未找到该注入。**先核实再动手**：
1. 在 DSH 里新开一个会话问「今天几号」，看模型是否能从上下文直接答出；
2. 或临时把 `injectDate` 设 false，重启后观察回答是否仍正确；
3. 或查 `D:\DeepSeek-DSH\profiles\desktop\cordis.patch.yml` 的 `agent-preset-registry.default` 与对应 preset 是否挂了 `time-context`。

**处理（择一）**：
- 若 DSH 确实已注入时间 → `injectDate` 默认改 `false`（保留开关）；
- 若没有 → 保持 `true`；最好在 N2 迁移时把日期并进 memory 的 `context`，跨天只改尾部快照，不碰 system。
- `promptStyle:"plugin"` 已经跳过该 section（自带中文日期），不用再处理。

### N5. B：真 tool-calling 抽取代理（P1，约 2–3 天，依赖 N3）

**背景**：`ctx.llm.stream` 的 `GenerateOptions` 支持 `tools: ToolSchema[]` 与 `tool` 角色消息，流事件有 `tool-call-delta` / `block-end(tool-call)`；`ctx.tools.execute({ calls, signal })` 可派发真工具（走完整 pre/post-execute + 沙箱），`ctx.llm-deepseek` 的 serialize 会正确发 `tools` 并回收 `tool_use`。

**目标**：把 `runMemoryAgent` 的「单 JSON 动作 ×5 轮」换成「模型每轮可并行多个工具调用（Read/Grep 只读 + Write/Edit 记忆目录内 + 只读 Bash）」，与 ZCode 一致。

**改法**（骨架）：
```js
const MEM_TOOLS = [/* memory_list / memory_recall / memory_read / memory_save / memory_update 的 ToolSchema 副本 */];
for (let turn = 0; turn < maxTurns; turn++) {
  let text = "", calls = [], finish;
  for await (const ch of ctx.llm.stream({ provider, model, system, messages, tools: MEM_TOOLS, signal })) {
    if (ch.type === "text-delta") text += ch.text;
    else if (ch.type === "block-end" && ch.block.type === "tool-call") calls.push(ch.block);
    else if (ch.type === "finish") finish = ch.reason;
  }
  if (finish?.kind !== "stop" && finish?.kind !== "tool-calls") throw ...;
  if (!calls.length) return parseExtraction(text, cfg.autoExtractMaxWrites, { strict: true });
  messages.push({ role: "assistant", content: [...calls] });
  const batch = await ctx.tools.execute({ calls, signal }); // 不传 log：不写会话事件
  for (const { callId, result } of batch.results) {
    messages.push({ role: "tool", source: { kind: "tool", callId }, toolCallId: callId, isError: result.isError, content: result.content });
  }
}
```

**硬约束**：
1. 每条 `tool_use` 必须紧跟一条 `tool_result`，末尾不得悬挂，否则 DeepSeek 适配器 `INVALID_REQUEST`。
2. 同参数重复调用要短路（记 `name+args hash`），否则烧 token。
3. 保留现有总 deadline 与 abort 语义；轮数上限 6–8。
4. 依赖 N3：否则抽取里的 Write/Edit 会被沙箱拒绝。
5. 保留 `autoExtractToolAgent:false` 回退到 JSON 模式（作为稳定兜底）。

**验收**：mock llm 返回 `block-end(tool-call)` → 断言 `ctx.tools.execute` 被调用、tool_result 回灌、最终落盘；真实 DSH 会话里让模型「先 list 再 update 一条现有记忆」，验证两条工具调用与索引同步。

---

## 4. 明确不做（及原因）

| 项 | 原因 |
|---|---|
| 索引走「附件」通道 | DSH 附件只给句柄路径、不给正文（`fileRequestText`），不能当 instruction file；N2 的 `context` 已是最接近的等价通道 |
| 完整 YAML 解析 | 零依赖硬约束；flow map 已支持简单形态，块标量/锚点/别名不支持 |
| 硬删除 | 归档是可恢复策略；`rel` + 归档已够用 |
| 中文 slug 改 ASCII | 中文场景文件名可读性更重要，刻意偏离 |
| 与 ZCode 共享记忆锁 | ZCode 原生没有记忆锁（只有原子写），没有可共享对象；插件用目录锁 + 乐观并发 |
| `semantic-recall` 对齐 | 原生本构建 `kV=scc(false)` 该分支运行时不可达 |

---

## 5. 发布流程

1. `npm test` 必须五套全绿。
2. 提交：`git add -A && git commit`。
3. 推送：先直接 `git push origin main`（github.com 时通时断）。失败则：
   - `py -3.11 -I D:\legado-work\tools\push_commit_api.py <repo_dir> sssdex/dsh-zcode-memory main <远端头> <本地头> [diff_base]`
   - 推送后 `py -3.11 -I D:\legado-work\tools\import_objects.py <repo_dir> sssdex/dsh-zcode-memory main` 收敛本地。
   - 注意脚本要完整 sha（短 sha 会 404）；SHA 一般逐字一致，只有 message 尾部被规范化时才会改写。
4. `git tag vX.Y.Z && git push origin vX.Y.Z`；`gh release create`。
5. 更新 `README.md` 配置表 + `HANDOFF.md` 新章节。
6. **重启 DSH**：点右上角 ↻（优雅重启回原会话）；不要只 reload 配置。

---

## 6. 踩坑清单（新会话最容易再踩）

- **Edit 的 `old_string` 会连带删掉后续行**：我上一轮把 `applyExtraction` 签名、`atomicWrite` 的 `closeSync`+`renameSync` 删掉过。改函数体优先整段替换，改完立刻 `node --check index.js`。
- **DSH 不热更插件代码**：改 index.js 后桌面进程仍是旧码，必须整进程重启。
- **测试脚本必须在仓库外跑真实边界**（symlink/跨进程/编码），mock 单进程测不出 TOCTOU 与紧循环。
- **Python heredoc 里的反斜杠**：`s += """...\x..."""` 会报 unicodeescape；用 `r'''...'''`。
- **`dsh-time-context` 是否注入日期存在代理结论冲突**：先核实再改 N4。
- **零依赖是硬约束**：symlink 下裸 import `@deepseek-ai/*` 会失败；需要类型时用 `ctx.get("name")` 软取服务。

---

## 7. 建议开工顺序

1. N4（先核实，10 分钟）
2. N3（C-1 + C-3，0.5 天，风险低）
3. N2（A 的 context 迁移，0.5 天，收益最大）
4. N1（append 收尾，0.5 天）
5. N5（真工具代理，2–3 天，最后做且需完整测试）

每步做完先 `npm test` + 一次真实 DSH 会话验证，再提交。
