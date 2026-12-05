# dsh-zcode-memory v1.1.1

v1.1.0 复审补丁：修掉设置页分页与开关竞态，并收紧几处本地接口/无障碍细节。无 schema 变更，直接替换 `client.js` / `index.js` 后重启 DSH 即可。

## 修复

- **分页空条目**：只有 frontmatter、无正文/摘要的记忆文件不再被 host 跳过。此前 `counts.total` 包含它们但 `items` 跳过，客户端按 `items.length` 翻页会重复条目，整页为空时「加载更多」原地打转。现在快照返回显式 `page.nextOffset`，客户端按它翻页。
- **开关与 GET 竞态**：`toggle` 也占用请求代际；在途的刷新/「加载更多」返回后不能把 `enabled/stateError` 改回旧值。追加页只合并 `items/counts/page`，不再整体覆盖开关字段。
- **本地 CSRF 收紧**：`Origin` 现在必须与 `Host` 的 host+port 都一致（`dsh-app:` 除外），本机其他端口的页面不能盲 POST。
- **null / 非对象 body**：返回 400 `bad_request`，不再 500。
- **文件系统错误归一**：`EPERM/EACCES/...` 统一成 `write_failed`，不把绝对路径透给前端。
- **stateError 本地化**：`symlink/not-file/too-large/invalid/read` 在页面显示可读文案。
- **无障碍**：折叠行不再输出悬空的 `aria-controls`；正文 `<pre>` 可聚焦并保留焦点轮廓，不再只依赖 `:has`。
- **关闭期游标**：`startPending` 的关闭分支也会把游标落盘，重启/恢复会话不会补抽关闭前/关闭期的积压。
- **文档**：README 的「profile 硬关闭」措辞改为「页面可打开、开关置灰」；记忆清单提示补充「默认最新 200 条，可加载更多」。

## 测试

`npm test` **27 套全绿**。新增断言覆盖：

- 空正文文件的分页位与 `nextOffset`、两页不重复；
- 同 host 不同端口的 Origin 拒绝、同 host+port 放行；
- JSON `null` body → 400；状态文件被目录占用 → 500 `write_failed`；
- `aria-controls` 只在展开行出现且指向真实正文节点；
- 动态 `err.*` / `state.*` 字典键完整性。
