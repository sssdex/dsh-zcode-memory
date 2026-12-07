# v1.7.4 — npm description 改为新定位

> 2026-12-07。代码零改动：只改 `package.json` 的 `description` 与版本号、以及 README 的版本节。

## 变更

- **npm 元数据描述换成新定位**。`description` 是搜索结果和市场卡片上实际显示的文字，
  它此前还停在「在 DSH 中读写 ZCode/WorkBuddy」的桥定位，与新方向和 README 第 8 行不一致。
  新描述：给 AI harness 用的本机 Markdown 长期记忆，一条记忆一个 `.md` + `MEMORY.md` 索引，
  DSH 插件与 MCP stdio 服务器共用同一份存储，零依赖不需要装 ZCode。186 字符
  （同类 sage-mem 89 / auto-memory 143 / mnemon 147 / meow-memory 255）。

## 版本号说明

本次发布遇到 npm staged publish 的 409 冲突：

1. `1.7.3` 发出后 npm 回「being processed」，registry 上当时查不到；
2. 再次 publish 报 `409 Cannot publish over previously staged version "1.7.3"`，
   而 `npm stage list` 显示无暂存项，即该中间状态既查不到也退不掉；
3. `1.7.3` 最终落地后内容已是正确的（description 已是新定位）；
4. 为避免 `latest` 停在一个曾报 409 的版本上，补发 `1.7.4` 作为 latest，
   并把 `1.7.3` **deprecate** 指向 `1.7.4`。

**`1.7.3` 与 `1.7.4` 内容完全相同**，仅 `version` 字段不同。请使用 `1.7.4` 或更新版本。

## 验证

- `npm test` 34 套全绿；
- `node tools/check.mjs` 50 文件通过、16 个运行时入口 import 合法；
- `npm pack --dry-run` 54 文件；
- registry 复核：`dist-tags.latest = 1.7.4`，`1.7.3` 带 deprecate 文案。

## 升级

无需配置变更；`npm install dsh-zcode-memory@1.7.4`（或 `@latest`）。插件行为、配置键、
记忆格式与 v1.7.2 完全一致。
