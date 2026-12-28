// settings-state.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
// dsh-zcode-memory — 在 DeepSeek Harness 里读取 ZCode / WorkBuddy 的文件式长期记忆。
//
// 设计（对齐 ZCode 的机制）：
//   1. 索引常驻：把 ZCode 的 MEMORY.md（全局 + 按 cwd 哈希定位的项目目录）注入
//      systemPrompt.section。内容只随记忆文件变化 → 稳定前缀，缓存友好。
//   2. 正文按需：memory_recall 按 title/name/description/关键词打分，只返回 top-k 正文，
//      并按命中位置取窗口，避免"命中在尾部却只回前缀"。
//   3. 写入：一个事实一个 .md + MEMORY.md 一行；回合结束后台自动抽取（v0.5，对齐
//      ZCode memoryExtractionScheduler）与 memory_save/update/delete 共用锁和索引同步。
//   4. 零依赖：只 import node: 内置模块。插件经 pnpm link（symlink）装入 profile 时，
//      裸 import @deepseek-ai/* 会从真实路径向上解析而失败——所以不碰它们。
//
// ZCode 项目目录定位（已实测）：
//   sha256(lowercase(路径, 反斜杠), utf8) 前 16 位 → projects/zcode-<hash>/memory/
//   （Windows 下 "D:\\zcode文件" → d4d1ae0484b48fd2）
//   子目录启动时向上回溯，复用最近祖先目录的记忆。

import {
  readFileSync,
  readSync,
  constants,
  readdirSync,
  lstatSync,
  existsSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  unlinkSync,
  openSync,
  closeSync,
  writeSync,
  fsyncSync,
  statSync,
  realpathSync,
} from "node:fs";
import { join, basename, dirname, resolve, sep, relative, isAbsolute } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { expandHome } from "./base.mjs";
import { atomicWrite } from "./write.mjs";
import { validateExcludedAgentPresets } from "./preset-gate.mjs";

// ---------- 设置页（v1.1） ----------
// 状态文件与 _extract-state.json 同目录：它是「这份记忆库」的 UI 偏好，跟着 memoriesRoot 走。
// 语义：profile 里的 enabled:false 是硬关闭；设置页只能在此之上再关，不能把硬关闭打开。
export const SETTINGS_STATE_MAX_BYTES = 64 * 1024;

export function settingsStatePath(cfg) {
  return join(expandHome(cfg.memoriesRoot), "_settings.json");
}

// 返回 { enabled, autoRecall, excludedAgentPresets, error, missing }。error 是短码："" 正常/无文件，其余为
// "symlink" / "not-file" / "too-large" / "invalid" / "read"——页面据此提示。
// missing 只在 ENOENT 时为 true：调用方要区分「从来没设置过」与「文件坏了」，
// 不能把读失败静默当成「没有偏好」（否则一次坏文件会把关闭开关悄悄打开）。
export function readSettingsState(cfg) {
  const file = settingsStatePath(cfg);
  const empty = (error, missing) => ({ enabled: null, autoRecall: null, excludedAgentPresets: [], error, missing });
  let text;
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink()) return empty("symlink", false);
    if (!st.isFile()) return empty("not-file", false);
    if (st.size > SETTINGS_STATE_MAX_BYTES) return empty("too-large", false);
    text = readFileSync(file, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return empty("", true);
    return empty("read", false);
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty("invalid", false);
    // 字段存在但不是布尔（"false" / 0 / null）视为坏状态文件：不能静默当成「没有偏好」，
    // 否则 {"enabled":"false"} 会 fail-open（设置页关了、工具仍可写）。
    for (const key of ["enabled", "autoRecall"]) {
      if (Object.prototype.hasOwnProperty.call(parsed, key) && typeof parsed[key] !== "boolean") {
        return empty("invalid", false);
      }
    }
    let excludedAgentPresets = [];
    if (Object.prototype.hasOwnProperty.call(parsed, "excludedAgentPresets")) {
      const checked = validateExcludedAgentPresets(parsed.excludedAgentPresets);
      if (!checked.ok) return empty("invalid", false);
      excludedAgentPresets = checked.value;
    }
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : null,
      autoRecall: typeof parsed.autoRecall === "boolean" ? parsed.autoRecall : null,
      excludedAgentPresets,
      error: "",
      missing: false,
    };
  } catch {
    return empty("invalid", false);
  }
}

// patch 只写传入的字段（enabled / autoRecall / excludedAgentPresets），保留其它字段（含未来版本加的字段）。
// 旧文件读不到/损坏时 prev 为空：缺失字段用 fallback（调用方的当前有效值）补齐，
// 否则会写出只有一个字段的文件，另一字段读回变 null —— 等于把用户的「关闭」静默回滚。
export function writeSettingsState(cfg, patch, fallback) {
  const file = settingsStatePath(cfg);
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  let prev = {};
  try {
    const st = lstatSync(file);
    if (st.isFile() && !st.isSymbolicLink() && st.size <= SETTINGS_STATE_MAX_BYTES) {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) prev = parsed;
    }
  } catch {
    /* 坏文件/不存在：下面用 fallback 补齐 */
  }
  const next = { ...prev, version: 1 };
  for (const key of ["enabled", "autoRecall"]) {
    if (typeof next[key] !== "boolean" && typeof fallback?.[key] === "boolean") next[key] = fallback[key];
  }
  // 旧状态文件没有排除名单：只有调用方给出非空 fallback 或本次显式 patch 时才写，
  // 避免每次切总开关都顺手改文件结构。损坏的旧值用 fallback 补回，不能丢失隔离偏好。
  if (!Array.isArray(next.excludedAgentPresets) && Array.isArray(fallback?.excludedAgentPresets)) {
    const checkedFallback = validateExcludedAgentPresets(fallback.excludedAgentPresets);
    if (checkedFallback.ok && checkedFallback.value.length) next.excludedAgentPresets = checkedFallback.value;
  }
  if (patch && typeof patch.enabled === "boolean") next.enabled = patch.enabled;
  if (patch && typeof patch.autoRecall === "boolean") next.autoRecall = patch.autoRecall;
  if (patch && Array.isArray(patch.excludedAgentPresets)) {
    const checked = validateExcludedAgentPresets(patch.excludedAgentPresets);
    if (checked.ok) next.excludedAgentPresets = checked.value;
  }
  atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
}
