# dsh-zcode-memory v1.1.2

第三轮三路复审（宿主/客户端/对抗）的收口补丁：把总开关做成真正的 fail-closed，并收紧关闭期游标、控制面文件与本地接口。无 schema 变更，替换 `client.js` / `index.js` 后重启 DSH 即可。

## 修复

- **坏状态文件不再 fail-open**：`_settings.json` 存在但读不出（损坏/超大/symlink/非文件/读失败）时，启动按**关闭**处理并显示 `stateError`，不再静默跟随 profile 把记忆打开；只有 ENOENT（从未设置过）才跟随 profile。运行期读到坏文件保留上一次的有效选择，外部删除文件也不会把开关改回开启。
- **跨进程开关即时生效**：另一个进程改了 `_settings.json`，本进程的 1 秒轮询发现变化后同样执行关闭副作用——撤 sandbox 授权、abort 在途抽取。此前只有 POST 路径会做。
- **落盘前 TOCTOU**：`applyExtraction` 在拿到写锁后、以及每条 write 前都重新读 `_settings.json`；等待锁期间被关闭不会写盘，两条 write 之间被关闭会停在中途并返回 `{written:n, disabled:true}`。注意关闭判定只看开关，**不看 abort**：已完成的模型窗口即使在随后 abort 也必须落盘。
- **关闭期重启不补抽**：关闭期间 `session/event` **每个事件**都落盘游标（去掉 5 秒节流），turn-stopping / startPending 的关闭分支也无条件落盘。此前 5 秒内重启会让 seed 回填关闭期对话。
- **`writeEnabled` / `autoExtract` 关闭不再被当成总开关关闭**：turn-stopping 拆分语义——只有 `!enabled` 推进并丢弃积压；只读/关抽取保留旧行为（缓冲留着，重开后仍可抽）。
- **startPending 过滤方向写反**：关闭分支把 `seq <= cursor` 当保留条件，实际等于不清理；改为 `seq > cursor`。
- **无 TCP 对端的内部请求不再无条件信任**：`trustedRequest` 对无 socket 请求仍校验 `Host` / `Origin` / `Sec-Fetch-Site`，只额外允许 `app` / `dsh-app` 内部 Host 名与空 Host 的 loopback Origin。
- **嵌套同名标题互相覆盖**：设置页标题先按 `rel` 查索引，再回退 basename；`a/topic.md` 与 `b/topic.md` 各显示各的标题。
- **shell 可绕过开关文件守卫**：`bash/shell/exec/pwsh/powershell/terminal/run_command` 的参数文本出现 `_settings.json` / `_extract-state.json` 即 deny（best-effort，不是强安全边界）。
- **相对 `memoriesRoot` 守卫判不中**：路径比较前先 `resolve(settingsStatePath(cfg))`。
- **`limit=0` 语义**：按未传处理（默认 200），不再退化成 1 条。
- **客户端 `loadingMore` 永久卡住**：toggle 递增请求代际会让在途 load-more 的 finally 变成 stale；现在 `load('reset')` 与 `toggle` 的 finally 都兜底复位。

## 测试

`npm test` **27 套全绿**。新增断言覆盖：

- 有效参数测写工具拒绝、无 socket 公网 Host/Origin 403、坏状态启动 fail-closed；
- 嵌套同名标题按 `rel` 区分、空正文分页、跨端口 Origin、null body、目录状态文件；
- 开启回合先证明抽取链会调模型、坏状态 1.2 秒后仍关闭、预置锁 + 关闭 + 释放锁（TOCTOU）不落盘、bash 写控制文件被拒；
- `aria-controls` 只在展开行、目标存在、动态 `err.*` / `state.*` 字典键。

## 已知边界（与 README 一致）

- 跨进程收敛窗口仍为 **≤1 秒**：A 关闭后，B 最多 1 秒内仍可能完成一次已在途的写入。
- 本机反向代理 / SSH 隧道**不属于**本机信任（对端仍 loopback、Host/Origin 可被改写，接口无 token）。
- shell 守卫是 best-effort；更强隔离请放在 DSH 沙箱层。
