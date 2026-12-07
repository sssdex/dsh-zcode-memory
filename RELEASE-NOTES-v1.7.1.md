# v1.7.1（2026-12-07）

v1.7.0 的 **npm** 包在发布时仍包含已撤下的 `npm_totp`（TOTP 生成器），因此撤回并改发本版；GitHub 的 v1.7.0 tag 本身已是移除 TOTP 后的干净版本，两者功能一致。

零依赖不变；`npm test` 34 套全绿、`npm run check` 50 文件通过。

> 安全说明：不在记忆插件里提供 npm TOTP 生成器。2FA 第二因素不应交给任何能调用 MCP 的 agent；npm 发布请人工 `--otp`，或只在 CI 的 secret 里配置。

## 内容（同 v1.7.0）

### MCP（`mcp.mjs`）

- **P0 修复**：stdin 收到一行 `null`（或数组/数字/缺 method）会崩进程；现在回 `-32600`，后续请求仍可用。
- 通知不回响应；`id:null` 按请求处理；initialize 只回服务端支持的协议版本。
- 未知工具 / `arguments` 非对象 → `-32602`；未知参数/缺值 exit 2；支持 `--flag=value` 与 `--global=false`。
- `--extra-root` 真正实现（可重复、与 `ZCODE_MEMORY_EXTRA_ROOTS` 合并）。
- resources：URI 带目录哈希（cwd/fallback/external 不再撞 URI）；遵守 `<root>/_settings.json`（关闭或字段类型非法时 fail-closed）；读取复用 `readText`（GBK/BOM/symlink/8MB）。

### 写 / 读守卫

- Windows UNC 别名先归一再判路径：`\\localhost\C$\…`、`\\127.0.0.1\C$\…`、本机名、LAN IP、IPv6、正斜杠变体、`\\?\C:\…`、`\\?\UNC\…`。
- 未映射的 UNC 管理共享在 `enabled:false` / `writeEnabled:false` / 子代理态一律 fail-closed；`_settings.json`、`_extract-state.json` 任何状态都拒绝直写。
- `memory_delete` 拒绝穿 junction/symlink 的 `rel`（根外文件不再被归档/删除）。
- description 写侧/读侧统一 500 字符上限（读侧不挤正文预算）。

### 索引 / 召回

- `indexEpoch` 改全局单调序号：32 槽淘汰后不再命中旧冻结索引。
- agent memory 直写纳入 post-execute bump（开启 agentMemory 时会话内立即可见）。
- native 索引只把「可解析到本地文件」的链接计入行配额；`indexLine` 标题也受 200 字符预算、防代理对截断；超长 slug 保留完整链接（允许 >200）。

### 工程

- `tools/check.mjs`：覆盖 `require`/`createRequire`/动态 import/模板/拼接变体；新增 files + bin + `cordis.patch.yml` 与 `tests/*.mjs` 必须接入 `npm test` 的校验。
- 新增 `tests/mcp-hardening.mjs`、`tests/guard-hardening.mjs`；测试 31 → 34 套。

## 已知未修（P2）

autoRecall 的 items 60s 缓存、LRU 活跃判定、stats 撤回回滚、`inbox.remove` 返回值、compaction+inflight；`--export` 固定临时路径；`stateSig`/`readUtf8Strict` 无大小上限。
