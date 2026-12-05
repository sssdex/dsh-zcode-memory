# dsh-zcode-memory v1.1.0

设置页 + 记忆总开关。开关关闭后是**全链路关闭**：不再注入、不再自动抽取、所有 `memory_*` 与直写记忆都拒绝，关闭期间的对话也不会在重开后补抽。

## 新功能

- **设置 → ZCode 记忆**（`settings.section`，order 83）
  - 总开关：即时生效，不需要重启 DSH。
  - 记忆清单：列出 `memoriesRoot` 下所有工作区 + 全局记忆，按更新时间倒序；默认最新 200 条 + 「加载更多」，点行展开正文，带搜索与刷新。
  - 页面展示范围大于模型可见范围（模型只看当前工作区 + 按配置开启的全局），页面有说明。
- 开关状态存 `<memoriesRoot>/_settings.json`：
  - 有效值 = `profile.enabled && (settings.enabled !== false)`；
  - profile 的 `enabled: false` 是硬关闭：设置页可打开但开关置灰；
  - desktop / headless / TUI 多进程共用 memoriesRoot 时，每进程最多 1 秒收敛。
- 同源接口 `/dsh-zcode-memory-api`：GET 分页快照，POST 只回开关状态；显式校验 TCP 对端 loopback、Host、Origin、`Sec-Fetch-Site`，POST 强制 `application/json`。

## 关闭语义（相对 1.0 的行为变化）

- 所有 `memory_save/update/delete/list/status/reindex/recall/read` 以及 `/memory` 命令在关闭时返回已禁用。
- 主代理/子代理用 `Write/Edit/apply_patch` 直写记忆被守卫拒绝；`_settings.json` 本身禁止模型写。
- 正在执行的自动抽取会被 abort；即使模型已返回，写盘前也会再次读状态文件并拒绝。
- 关闭期间产生的对话不缓冲，游标越过并落盘；重开后不会补抽成记忆。
- 开关变化立即撤销/补回 sandbox 写授权，不等下一个 agent 事件。
- 记忆文件不删不改；重新打开即恢复。

## 审查与测试

- 三个只读子代理分面审查（宿主/接口/状态、客户端契约、对抗回归），发现的 2 个 P0、3 个 P1 及主要 P2 已全部修复（详见 HANDOFF §28「三路只读审查与整改」）。
- `npm test` **27 套**全绿，新增：
  - `settings-api`：分页/字段上限/嵌套同名、CSRF/远程/Origin/Content-Type、逐工具拒绝、坏状态文件、多实例刷新；
  - `settings-disable`：关闭期不补抽、在途抽取不落盘、即时撤/补授权、状态文件直写守卫；
  - `client-bundle` 扩展：字典键对等、重复 React key、正文与 `role=button` 分离、加载更多。

## 安装

```bash
dsh plugin --profile <profile> add D:/DeepSeek-Workspace/dsh-zcode-memory
```

桌面版 profile 由 Electron 独占，CLI 会拒绝；需在 profile 的 `dependencies` 与 `dsh.profile.bundles` 里加 `dsh-zcode-memory`，或使用桌面插件 UI。安装后**重启 DSH** 才会加载新的 `client.js`；仅切换开关不需要重启。
