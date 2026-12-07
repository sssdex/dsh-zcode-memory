# v1.6.0 — MCP stdio 服务器

> 2026-12-07。把同一套记忆引擎（`index.js` + `lib/`）原样暴露为 MCP 服务器，任何支持 Model Context Protocol 的客户端都能读写同一份记忆库。

## 新增

- **`mcp.mjs`**：零依赖 MCP stdio 服务器（newline-delimited JSON-RPC 2.0），不走 DSH、不需要宿主 LLM。
  - 工具与插件一致：`memory_read` / `memory_recall` / `memory_save` / `memory_update` / `memory_delete` / `memory_list` / `memory_status` / `memory_reindex`；schema 直接复用插件的 `parameters`。
  - 资源：各 scope 的 `MEMORY.md` 以 `memory://<scope>/MEMORY.md` 暴露（`resources/list` / `resources/read`）。
  - 实现方式是 `plugin.apply(mockCtx, cfg)` 后捕获注册的工具再转发调用——**行为与 DSH 插件同一份代码**，不做第二套实现；mock 宿主下 settings API / sandbox / 抽取都不会运行。
  - 参数：`--root` / `--cwd` / `--extra-root`（可重复）/ `--global` / `--read-only`；环境变量 `ZCODE_MEMORY_ROOT` / `ZCODE_MEMORY_CWD` / `ZCODE_MEMORY_EXTRA_ROOTS`（JSON）/ `ZCODE_MEMORY_READ_ONLY=1`。
  - `package.json` 新增 `bin.dsh-zcode-memory-mcp` 与 `exports["./mcp"]`；包只有一个 bin，`npx -y dsh-zcode-memory` 会自动选中（也可 `npx -p dsh-zcode-memory dsh-zcode-memory-mcp`）。
- README 新增「MCP 服务器」一节，含 ZCode `mcp.servers` 与 Claude Desktop/Cursor 的配置示例。

## 测试 / CI

- 新增 `tests/mcp-server.mjs`（真实 spawn 子进程）：initialize、tools/list 8 个工具、list/read/recall/save/status、resources、未知方法 -32601、缺参 -32602；`npm test` **31 套**全绿。
- `tools/check.mjs` 把 `mcp.mjs` 纳入运行时入口的零依赖 import 守卫，并检查 `files` 含 `mcp.mjs`。
- `npm pack --dry-run`：51 文件，含 `mcp.mjs`。

## 升级

- 纯增量，插件侧行为不变；版本 1.6.0。
- MCP 进程显式关闭 `autoExtract`/`autoRecall`：没有宿主 LLM 路由，不做后台抽取/召回，只响应工具调用。
