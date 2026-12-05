# v0.12 交接（新会话从这里接手）

更新：2026-12-05。**当前 HEAD 见 `git log --oneline -1`（本文档的提交之后）。**

## 0. 一句话状态

v0.12 的九项（G1–G9）+ 两项用户决策（精确哈希、默认收窄授权）已实现并提交；第一轮两份复查的 4 个 P1 / 7 个 P2 已修；**第三份（对抗新风险）复查报了 4 个发布前 P2，其中 2 个已修（P2-1 字符型积压、P2-4 转义引号），2 个未修（P2-2 fallback 隐藏、P2-3 授权时机）+ backlog 状态统一未完成**。`npm test` 19 套全绿。**尚未 push、未打 tag、未发 release**（`package.json` 已是 `0.12.0`）。

## 1. 环境与命令

- 仓库：`D:\DeepSeek-Workspace\dsh-zcode-memory`（零依赖 ESM，`index.js` 约 5,900 行）
- 安装：`D:\DeepSeek-DSH\profiles\{desktop,dsh-tui,headless}\package.json` 都是 `link:D:/DeepSeek-Workspace/dsh-zcode-memory`
- 测试：`npm test`（19 套）。单套可 `node tests/xxx.mjs`，对基线复现 `node tests/xxx.mjs "$TEMP/index-v0110.mjs"`（已导出过；没有就 `git show 16fb03b:index.js > "$TEMP/index-v0110.mjs"`）
- 真实验证模板见 `NEXT-v0.12.md §4`（隔离 memoriesRoot + `--patch`；日志看 `prompt channel` / `sandbox grant` / `extract native tools` / `extract applied`）
- **DSH 不热更插件代码**：改完 `index.js` 必须整进程重启（桌面用 ↻）；桌面进程启动时间早于 mtime 就是旧码

## 2. 已完成（提交记录）

| 提交 | 内容 |
|---|---|
| `0dddeff` | NEXT-v0.12 文档 |
| `c7e5df4` | G1 长回合续抽（同一 maintenance 内连窗） |
| `10ace06` | G3 抽取角色句 |
| `9ea9650` | G9 规则回 system section、索引留 context |
| `cb73790` | G2 重启恢复（snapshotEvents seed） |
| `4eadc10` | G8 无 cwd 的 user-scope agent memory |
| `517405d` | G4 只删顶层 HTML 注释 |
| `bd069a6` | G6 native + injectGlobal 注入 global |
| `1a5059b` | G5 flow-map 窄支持补戳 |
| `7c2944a` | G7 默认精确哈希 + grantScope 默认 dirs（用户决策） |
| `8af2c18` / `1948dc7` | README / HANDOFF §25 文档 |
| `4da80ee` | 复查 1+3 的 P1/P2 修复（见下） |
| `2558817` / `ed4721d` / `420feda` | 版本 0.12.0、memo key 补 grantScope、对抗复查部分修复 |

第一轮修复要点：transcript 前缀覆盖（`buildTranscript` 返回 `{text,used}`，游标只到 used）、12 窗/300s、两段式 trim、seed 不裁积压、fork cut、flow 撇号/行尾注释/重复键、plugin 目录行移入索引、沙箱提示、嵌套列表注释栈、跳过游标落盘、abort 保留计数。

## 3. 未完成（按优先级）

### P2-2 fallbackCwd 被自己新建的精确目录遮住（未修）
- 现象：`fallbackCwd=parent`、cwd 是子目录；子会话 `memory_save` 建了自己的精确目录后，`scopes()` 的 fallback 分支失效 → 父工作区记忆从注入/read/recall 消失（数据没丢）。
- 位置：`scopes()`（关键字 `if (!info && cfg.fallbackCwd)`）、`projectWriteDirPath`。
- 建议：① 至少 README + `memory_status` 提示「保存到本工作区后 fallback 不再注入」；② 或把 fallback 目录作为**只读次级 project scope** 常驻注入（标注 fallback）——需产品判断，倾向 ②（用户不必重建记忆）。
- 测试建议：`ancestor-lookup.mjs` 增「fallback + save 后仍可见」。

### P2-3 新项目 dirs 模式零授权 + 授权时机（未修）
- 现象：fresh cwd 项目目录不存在 → `grantDirs()` 用 `scopesStrict()` 返回空 → `agent/created` 零授权；`memory_save` 建目录后要等下一个 `agent/status` 才授权。规则段的沙箱提示说「memory_save 后即可直写」，不准确。
- 建议：① `registerSandboxGrants` 内部把 `grant(session)` 暴露成模块级 hook；`memory_save/update/delete` 成功后调用它（本回合即授权）。② 更新两处沙箱提示文案（native/plugin），说明「若仍被拒，继续用 memory_save」。
- 测试：`sandbox-grants.mjs` 增「save 后立即再 Write（不再等 agent 事件）」。

### backlog 状态统一（进行到一半）
- 已完成：schema/`memory_status` 输出加了 `lastLimit`；status 文案显示「续抽触顶（passes/deadline）」。
- 未完成：
  1. `startPending` 每窗成功写入里仍是硬编码 `backlogCount: 0, backlogThroughSeq: 0` → 换成 `backlogPatch(st, turn)`（剩余未抽取条数/末条 seq），并在失败/abort/最终 backlog 写入里复用；最终 backlog 写 `lastOutcome:"backlog"` + `lastLimit: capped`（不要再借 `lastSkipReason`）。
  2. 失败分支（非 abort）仍写 `writes:0, written:0, lastWrites:[]` → 改成 `runWrites/runWritten/runWriteInfo`（abort 分支已改）。
  3. `/memory` 命令的 `status` 分支（`registerMemoryCommand`，搜索 `lastSkipReason`）没显示 backlog/lastLimit，补上。
  4. `lastPoison.throughSeq` 仍取第一窗末条；多窗时后面窗失败会指向已抽过的区间 → 用失败窗的 `win.at(-1).seq`。
  5. 死代码：`poisonCursor` 恒 null、`runPasses` 只写不读，可删。

### P3（可留，写进 HANDOFF 即可）
- `stripTopLevelHtmlComments`：fence 开始时应按缩进清 `itemStack`（`- a` 后顶格 fence，围栏后的缩进注释被误保留）；`- - -` / `* * *`（thematic break）被当列表项。都属过度保留，不会丢内容。
- plugin 索引段新增的 head 目录行未计入 `indexBudgetChars`；`### 项目记忆索引<hint>` 与 head 的 hint 重复。
- `findDirByHash` 多命中（同 hash 不同 slug，例如 ZCode 的 `zcode-<hash>`）时按 `readdir` 顺序取第一个；native header 的写目标路径由此可能抖动。建议 prefer 计算出的 slug。
- `{a: 'it''s, ok'}`（单引号内双写）仍整文件跳过（合法但不补戳）；`metadata: {a: b}#`（`#` 前无空格）同理。
- `promptChannel:"system"` 回退时，索引（含日期/目录行）进 system，G9 的「日期不进 system」失效——文档已提一句即可。
- 失败分支 `lastPoison.throughSeq`（见上）也是 P3。

## 4. 对抗复查报告与探针

报告全文在该代理输出里（本会话已读）。探针在 `%TEMP%\zcm-r2\`（r2/r3d/r4/r5/r5b/r6/r7/r8/r10/r11/r12/r13/r14/r9.mjs），**%TEMP% 可能被清理，先跑先看**；冻结快照 `review2.mjs` 对应 sha256 `a5df4470…`（不是最新 HEAD）。
另两份复查探针在 `%TEMP%\zcm-r1\`、`%TEMP%\zcm-r3\`。

## 5. 发布流程（未执行）

1. 修完上面 P2-2/P2-3 + backlog 统一 + 补测试 → `npm test` 19 套全绿 → 真实 headless 一次。
2. 提交；`git log --oneline -1` 记下**完整 40 位 sha**（`git rev-parse HEAD`）。
3. 推送（github.com:443 不稳、api.github.com 可达）：
   - 先取远端头：`gh api repos/sssdex/dsh-zcode-memory/git/ref/heads/main --jq .object.sha`
   - `py -3.11 -I D:\legado-work\tools\push_commit_api.py <repo> sssdex/dsh-zcode-memory main <远端完整 sha> <本地完整 sha>`
   - 再 `py -3.11 -I D:\legado-work\tools\import_objects.py <repo> sssdex/dsh-zcode-memory main` 收敛
   - 若 github.com 恢复，普通 `git push origin main` 也行。
4. tag/release（**Git Data API 只认完整 40 位 sha；`gh release create --target` 会 422**）：
   - `gh api -X POST repos/sssdex/dsh-zcode-memory/git/refs -f ref=refs/tags/v0.12.0 -f sha=<完整 sha>`
   - `gh release create v0.12.0 --title "v0.12.0" --notes-file RELEASE-NOTES-v0.12.0.md`（就在仓库根，已提交）
5. 发布后更新 ZCode 记忆 `dsh-zcode-memory-plugin.md`（v0.12.0、tag、新机制/踩坑），并重启 DSH 桌面验证。

## 6. 验收口径（沿用）

- P0/P1 必修；P2 修或写明保留理由；P3 可留。
- 每个修复先在**基线 `16fb03b`** 上跑新断言确认 FAIL，再改代码；FAIL 必须本地复现 → 修复 → 新测试锁定。
- 真实 headless 至少 1 次，日志确认通道/授权/抽取落盘。

## 7. 新会话开场提示（可直接复制）

> 接手 `D:\DeepSeek-Workspace\dsh-zcode-memory` v0.12：先读 `HANDOFF-v0.12-resume.md`（当前状态/剩余 P2-2、P2-3、backlog 统一/发布步骤），再看 `NEXT-v0.12.md §1–§4`。按交接文档 §3 顺序做：backlog 状态统一 → P2-2 fallback → P2-3 授权时机 → 补测试 → npm test + 真实 headless → 按 §5 推送/tag/release v0.12.0。每项先写对基线 16fb03b 会 FAIL 的测试。
