// state.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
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


// 记忆根在 workspace-write 边界（session cwd）之外：主模型用 Write/Edit 直写
// MEMORY.md 会被 dsh-fs-sandbox 以 FS_SANDBOX_DENIED 拒绝。正规授权是
// sandbox-policy 的 registerWritableRoot(session, dir)。
// grant 是 runtime-only：resume/fork/clear 都会触发 agent/created，届时重新注册。
// 只在 Windows 之外由进程工具遵守；Windows 仅 harness 文件工具（Read/Write/Edit）遵守，
// 这正好是「主模型直写记忆」的路径。read-only 会话模式下 grant 不生效（正确行为）。
//
// P2-3：grantScope="dirs" 时新项目目录在 memory_save 之前不存在（插件不预建），
// 等下一个 agent 事件补授会让规则段的「save 后即可直写」变成空话。写工具成功后
// 直接调这个 hook，本回合内立即补授。
// 两个 hook 放在可变容器里：拆分模块后，跨模块只能改对象属性，不能重新赋值导入绑定。
export const sandboxHooks = { grant: null, refresh: null };
// 在途自动抽取的 AbortController 集合（由 registerAutoExtract 维护）；关闭开关时统一 abort，
// 避免已经发给模型的请求在关闭后继续落盘。只放活跃的 controller，数量很小。
export const activeExtractionAborts = new Set();
export function abortActiveExtractions() {
  for (const ac of activeExtractionAborts) {
    try {
      ac.abort();
    } catch {
      /* noop */
    }
  }
}

// 在途自动召回选择器的 AbortController 集合（由 registerAutoRecall 维护）。
// 关闭自动召回 / 总开关 / 回合结束时统一 abort：选择器是纯读，abort 只需保证
// 关闭后不会再往 inbox 推一条召回消息。
export const activeRecallAborts = new Set();
// 关闭召回时清理「已排队未领取」的召回消息（abort 只作用于在途选择器）。
// registerAutoRecall 注册；多 profile 实例各自注册一个。
export const recallIdleCleanups = new Set();
export function abortActiveRecalls() {
  for (const ac of activeRecallAborts) {
    try {
      ac.abort();
    } catch {
      /* noop */
    }
  }
  for (const fn of recallIdleCleanups) {
    try {
      fn();
    } catch {
      /* noop */
    }
  }
}

// 自动召回的轻量计数（进程生命周期，重启清零）：用于回答「到底有没有在召回」。
// 只记计数、不记查询正文，不落盘、不产生额外 IO。设置页 GET 与 /memory status 展示。
export const autoRecallStats = {
  turns: 0, // 通过过滤、真正跑过召回流程的真人输入
  injected: 0, // 成功 prepend 到 next-step 的次数
  files: 0, // 注入的记忆文件总条数
  selectorFailed: 0, // 选择器调用失败/超时（已回退关键词）
  keywordHits: 0, // 走本地关键词打分的次数（keyword 模式或选择器失败）
  lastInjectedAt: 0, // 最近一次注入时间（ms）
};

export function notifySandboxGrant(session) {
  try {
    sandboxHooks.grant?.(session);
  } catch {
    /* 授权失败不能把已经落盘的记忆变成工具错误 */
  }
}
