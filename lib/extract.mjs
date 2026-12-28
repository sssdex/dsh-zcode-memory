// extract.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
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
import { capDescription, debugLog, detectEol, expandHome, isSafeMemoryPath, pathIsUnder, pathKey, proseScore, readPersistedCursor, readText, readUtf8Strict, relInDir, scopesStrict, sensitiveMemorySegment, sessionCreatedMs, sessionLogs, toEol } from "./base.mjs";
import { activeExtractionAborts } from "./state.mjs";
import { dropTrailingHighSurrogate, indexLine } from "./index-render.mjs";
import { collect, indexTitles, parseMemory, pick } from "./memory.mjs";
import { REPLACE_BODY_MAX_CHARS, assertInside, atomicWrite, capMemoryBody, findMemoryFileExact, findMemoryFilesExact, isMemoryWriteCall, removeIndexLine, renderMemory, resolveWriteDir, safeArchiveDir, slugify, updateMemoryText, upsertIndexLine, withLock, writeArchiveFile, writeIndexGuarded } from "./write.mjs";
import { readSettingsState } from "./settings-state.mjs";
import { NATIVE_MEMORY_NOTES } from "./sections.mjs";
import { isPresetExcluded, presetOfAgent, presetOfSession } from "./preset-gate.mjs";

// ===================== 自动抽取（对齐 ZCode memoryExtractionScheduler） =====================
// ZCode 在每轮结束后会起一个后台抽取子代理，只看最近对话、把可复用事实写进记忆；
// 默认开启，跳过条件是"本轮已直接写过记忆"或"用户文本太短"。这里用一次 ctx.llm
// 调用代替多轮工具子代理：成本更低，落盘仍走与 memory_save/update 相同的锁与索引同步。

// ===================== 抽取 system（v0.11：复用 Memory 规则 + Notes） =====================
// 原生抽取子代理的 system 就是系统提示里的 Memory 段本身（"Apply the memory types,
// what-not-to-save criteria, and frontmatter format from the Memory section of your system
// prompt"）。这里把 nativeMemoryHeader 里的类型/何时保存/不要存/frontmatter 模板抽成
// 独立常量，但去掉「用 Write 直接写 / mkdir」这类机制描述，换成「只能交最终 writes JSON」
// ——否则抽取器会尝试调用它没有的写工具。
export const EXTRACT_MEMORY_RULES = [
  "# Memory rules",
  "Each memory is one file holding one fact. Use one of these types:",
  "- user: who the user is (role, expertise, preferences). <when_to_save>When you learn details about the user's role, preferences, responsibilities, or knowledge.</when_to_save>",
  "- feedback: guidance on how you should work, from corrections AND confirmed approaches. <when_to_save>When the user corrects your approach or confirms a non-obvious approach worked; include why.</when_to_save> Body: lead with the rule, then a **Why:** line and a **How to apply:** line.",
  "- project: ongoing work, goals, or constraints not derivable from the code or git history. <when_to_save>When you learn who is doing what, why, or by when; convert relative dates to absolute dates.</when_to_save>",
  "- reference: pointers to external resources (URLs, dashboards, tickets). <when_to_save>When you learn about resources in external systems and their purpose.</when_to_save>",
  "",
  "Frontmatter format of each file (the harness writes it from your final writes — do not call any write tool yourself):",
  "---",
  "name: <short-kebab-case-slug>",
  "description: <short recall hook, 60–80 chars>",
  "metadata:",
  "  type: user | feedback | project | reference",
  "---",
  "<the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>",
  "",
  "Don't save what the repo already records (code structure, past fixes, git history, CLAUDE.md), transient task plans or status, step-by-step work logs, completed-work records (commits, merges, review outcomes, status summaries), or anything that only matters to this conversation. Update an existing file rather than creating a duplicate.",
].join("\n");

// 输出契约放最后：长文本（规则/Notes）会把夹在中间的 JSON 约束稀释掉。
// 细节（op 语义）在前，最后两行只讲「输出什么」——实测尾部 300 字符内能覆盖。
export const EXTRACT_JSON_RULES = [
  "op=update appends/merges into an existing memory. op=replace only when the user explicitly corrected a wrong fact: target must be the exact name/slug in parentheses in the manifest (not the title), body must be the complete new text keeping other still-valid facts. op=forget only needs target. Memories marked [全局] are read-only.",
  '{"writes":[{"op":"create"|"update"|"replace"|"forget","target":"slug or title","title":"short title","description":"short hook (60-80 chars)","type":"user|feedback|project|reference","body":"Markdown body"}]}',
  'Output strict JSON only (no fences, no prose); nothing worth saving → {"writes":[]}.',
].join("\n");

// 工具型记忆代理（对齐 ZCode 的多轮 Memory Agent）：每轮只输出一个 JSON 动作，
// 插件在本地执行工具并把结果回灌，最多 autoExtractAgentRounds 轮。
export const EXTRACT_TOOLS_LEGACY = [
  "## 工具（多轮）",
  "生成最终结果前可逐个调用工具查看记忆库（每轮只输出一个 JSON）：",
  '- {"tool":"list"}：列出项目记忆（标题、slug、摘要）',
  '- {"tool":"search","query":"关键词"}：按关键词检索项目记忆正文',
  '- {"tool":"read","target":"slug 或标题"}：读取一条记忆的完整正文',
  '- {"tool":"forget","target":"slug 或标题"}：确认要归档的记忆（只确认目标，不执行归档）',
  "信息足够后输出最终结果，不要与工具调用混在同一个 JSON；确认要忘掉的条目必须把 {\"op\":\"forget\",\"target\":...} 放进最终 writes，否则不生效。",
].join("\n");

// 真 tool-calling 版本（N5）：工具由请求的 tools 声明，模型可在一轮里并行调用多个；
// 结果由 ctx.tools.execute 执行后回灌为 tool 消息。最终仍用同一套 writes JSON 落盘。
export const EXTRACT_TOOLS_NATIVE = [
  "## 工具",
  "你可以调用 memory_list / memory_recall / memory_read 查看记忆库；一轮可以并行多个调用。",
  "先查索引确认是否已有条目覆盖同一事实，再决定 create/update；只有确实需要正文细节时才读。",
].join("\n");

// G3 对齐 zcode.cjs `_di`（约 13795769）的首段角色句：抽取器不是助手而是「记忆抽取子代理」，
// 缺这句时模型更倾向判空（v0.11 实测空写入率偏高）。原生带「~N messages」；窗口条数能拿到
// 就填，拿不到（工具代理外的兜底构造）用不带数字的同义句。
export function extractRoleLine(messageCount) {
  const n = Number(messageCount) || 0;
  const subject = n > 0 ? `the most recent ~${n} messages above` : "the messages above";
  return `You are now acting as the memory extraction subagent. Analyze ${subject} and use them to update your persistent memory systems.`;
}

// 一次构造、按实际路径选择（native tool-calling / legacy 多轮 / 单次 JSON）。
// mode 必须由调用方按「真正要走的路径」传入：native 工具不可用而回退 legacy 时，
// 不能继续用 EXTRACT_TOOLS_NATIVE（模型会以为可以并行调用真工具，却拿不到协议说明）。
export function buildExtractSystem(cfg, mode, messageCount) {
  const m = mode === "native" || mode === "legacy" || mode === "none"
    ? mode
    : cfg.autoExtractToolAgent
      ? (cfg.autoExtractNativeTools ? "native" : "legacy")
      : "none";
  // 角色句在最前（原生顺序），规则/Notes/协议随后，JSON 契约仍在末尾。
  const parts = [extractRoleLine(messageCount), "", EXTRACT_MEMORY_RULES, "", NATIVE_MEMORY_NOTES];
  if (m === "native") parts.push("", EXTRACT_TOOLS_NATIVE);
  else if (m === "legacy") parts.push("", EXTRACT_TOOLS_LEGACY);
  parts.push("", EXTRACT_JSON_RULES);
  return parts.join("\n");
}

export function contentText(content) {
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && b.type === "text" ? String(b.text || "") : ""))
    .join("\n")
    .trim();
}

export function sessionLog(session) {
  let st = sessionLogs.get(session);
  if (!st) {
    st = {
      items: [],
      turn: 0,
      turnStartSeq: 0,
      userScore: new Map(),
      memWrite: new Set(),
      extracting: false,
      // 游标持久化（按 sessionId）：同一会话进程重启/恢复后，已抽取过的区间不会重抽。
      cursorSeq: readPersistedCursor(session),
      // G2：恢复的会话 seed 事件不会重放 session/event，缓冲要自己从持久化日志补一次。
      seeded: false,
      lastExtractAt: 0,
      // 抽取「启动」时间（无论成功/失败/abort）：间隔门用它兜底，避免被 abort 的抽取
      // 让间隔永远失效。lastExtractAt 仍只在成功时更新（成本口径）。
      lastAttemptAt: 0,
      extractFailures: 0,
      pending: null,
      extractAbort: null,
      // 失败/abort 的退避与上限：防止同一 idle 内紧循环重试（会把事件循环饿死）。
      abortRetries: 0,
      nextRetryAt: 0,
      retryTimer: null,
      agent: null,
      toolNames: new Map(),
      // 被裁剪掉的未抽取事件（游标之前的不算）：用于在 status 里解释"为什么漏抽"，
      // 而不是静默消失。
      droppedUnextracted: 0,
      droppedThroughSeq: 0,
      // 关闭期间游标落盘的节流时间：重启后 seed 不会把关闭期间的对话补抽。
      offPersistedAt: 0,
    };
    sessionLogs.set(session, st);
  }
  return st;
}

export function trimSessionLog(st, maxMessages, maxChars) {
  // 丢弃优先级：已被抽取的（seq ≤ cursor，永不再用）> 历史回合 > 本回合（仅超过 3× 时）。
  // 之前直接丢历史回合会把「未抽取的 backlog」丢掉，而游标随后还会越过它们 → 永久漏抽。
  // 修法不是阻止游标（事件已删，阻止只会死循环），而是记账：被删的未抽取事件计入
  // droppedUnextracted / droppedThroughSeq，status 里能看见「丢了 N 条」。
  const dropped = (x) => {
    if (!x || x.seq <= st.cursorSeq) return;
    st.droppedUnextracted = (st.droppedUnextracted || 0) + 1;
    if (x.seq > (st.droppedThroughSeq || 0)) st.droppedThroughSeq = x.seq;
  };
  const drop = (role, mode) => {
    const i = st.items.findIndex(
      (x) =>
        x.role === role &&
        (mode === "extracted" ? x.seq <= st.cursorSeq : mode === "older" ? x.turn < st.turn : x.turn === st.turn),
    );
    if (i < 0) return false;
    dropped(st.items.splice(i, 1)[0]);
    return true;
  };
  const hardCap = maxMessages * EXTRACT_CURRENT_TURN_FACTOR;
  // 第一段：已抽取的消息永不再用，先清到窗口大小（整条 buffer 不必为此留 12×）。
  while (st.items.length > maxMessages) {
    if (drop("tool", "extracted") || drop("assistant", "extracted") || drop("user", "extracted")) continue;
    break;
  }
  // 第二段：未抽取积压最多保留 hardCap 条（=续抽上限 12 窗）。之前按 1× 窗口裁剪，
  // 长回合/恢复积压会在还没抽之前就丢掉，而游标随后越过 → 永久漏抽（复查 P1）。
  // 超出 hardCap 才从非当前回合的最老消息开始记账丢弃。
  while (st.items.length > hardCap) {
    if (drop("tool", "older") || drop("assistant", "older") || drop("user", "older")) continue;
    if (drop("tool", "current") || drop("assistant", "current") || drop("user", "current")) continue;
    break;
  }
  let total = st.items.reduce((n, x) => n + x.text.length, 0);
  const backlogChars = () => st.items.reduce((n, x) => n + (x.seq > st.cursorSeq ? x.text.length : 0), 0);
  while (total > maxChars && st.items.length > 1) {
    // 先清已抽取的（游标之前）：它们永不再用。
    let i = st.items.findIndex((x) => x.role === "tool" && x.seq <= st.cursorSeq);
    if (i < 0) i = st.items.findIndex((x) => x.role === "assistant" && x.seq <= st.cursorSeq);
    // 未抽取积压允许占到 maxChars × 3（与 12 窗的条数上限对齐）：默认 5 分钟间隔合并时，
    // 几个回合的对话很容易超过 1× 预算；若在这里就开始裁「待抽内容」，间隔到期后游标会
    // 直接越过被删掉的消息 → 永久漏抽（审查实测 P0）。只有积压本身超额度才丢最旧的。
    if (i < 0 && backlogChars() > maxChars * EXTRACT_BACKLOG_CHARS_FACTOR) {
      i = st.items.findIndex(
        (x) => x.seq > st.cursorSeq && x.turn < st.turn && (x.role === "tool" || x.role === "assistant" || x.role === "user"),
      );
    }
    if (i < 0) {
      const cur = st.items.filter((x) => x.turn === st.turn).reduce((n, x) => n + x.text.length, 0);
      if (cur <= maxChars * EXTRACT_CURRENT_TURN_CHARS_FACTOR) break;
      i = st.items.findIndex((x) => x.role === "tool" && x.turn === st.turn);
      if (i < 0) i = st.items.findIndex((x) => x.role === "assistant" && x.turn === st.turn);
    }
    if (i < 0) break;
    const x = st.items.splice(i, 1)[0];
    total -= x.text.length;
    dropped(x);
  }
}

// 未抽取积压的规模（条数 / 字符数）：间隔跳过与续抽上限都要用它判断。
export function backlogStats(st) {
  let count = 0;
  let chars = 0;
  for (const x of st.items) {
    if (x.seq <= st.cursorSeq) continue;
    count += 1;
    chars += x.text.length;
  }
  return { count, chars };
}

// ===================== G2：重启/恢复后的未抽取区间 =====================
// 恢复的会话把持久化日志作为 seed 装进 session（snapshotEvents 可读），但 DSH 不会为
// seed 重放 session/event，所以缓冲在重启后是空的：上一进程没来得及抽的尾部会永久丢。
// 这里在首个 turn-stopping 时从「seed 段」（seq < firstLiveSeq）重建一次缓冲：
// - 有持久化游标：只补游标之后的区间，不重抽已覆盖部分；
// - 没有游标（插件首次接管一段已有历史）：只回看最近一窗，避免把陈年历史全送进模型。
export function seedLogFromHistory(st, session, cfg) {
  if (st.seeded) return;
  const header = session?.header || {};
  const inherited = Number(session?.inheritedEventCount) || 0;
  const firstLive = Number(session?.firstLiveSeq) || 0;
  // 没有 firstLiveSeq 时，只要已有持久化游标，仍把整段持久化日志当 seed（后面用游标切区间）；
  // 否则旧版 DSH 上 G2 会静默失效（复查 P3）。没有游标又没有 firstLiveSeq 就无从判断。
  const seedEnd = firstLive > 0 ? firstLive : st.cursorSeq > 0 ? Number(session?.seq) || 0 : 0;
  if (!(seedEnd > 0) || typeof session?.snapshotEvents !== "function") return;
  st.seeded = true;
  let events;
  try {
    events = session.snapshotEvents(0, seedEnd);
  } catch {
    return;
  }
  if (!Array.isArray(events) || !events.length) return;
  const recognized = (ev) => {
    const t = String(ev?.type || "");
    return t === "turn/start" || t === "user/message" || t === "assistant/message" || t === "tool/call" || t === "tool/result";
  };
  const maxMessages = cfg.autoExtractMaxMessages;
  let from = st.cursorSeq > 0 ? st.cursorSeq : 0;
  // fork 子会话：seed 段含父会话完整前缀，父会话已经抽过——只补自己一截（inherited 之后），
  // 否则同一项目记忆会被重复抽取（复查 P2-C）。inherited 是「继承前缀长度」，child 自己的
  // 事件从 seq === inherited 开始，所以 from = inherited - 1（保留 seq >= inherited）。
  const forkCut = header.isSeeded ? inherited : 0;
  if (forkCut > 0) from = Math.max(from, forkCut - 1);
  if (!(st.cursorSeq > 0)) {
    // 无持久化游标：只回看最近一窗。fork 会话的下限是 inherited（父前缀不重抽），
    // 不能从 inherited 一路把分叉后的全部历史都当 seed（复查 P3）。
    const floor = forkCut > 0 ? forkCut - 1 : 0;
    let count = 0;
    for (let i = events.length - 1; i >= 0; i--) {
      if (!recognized(events[i])) continue;
      const sSeq = Number(events[i]?.seq) || 0;
      if (sSeq <= floor) continue;
      count += 1;
      if (count >= maxMessages) {
        from = sSeq - 1;
        break;
      }
    }
    if (!(from > floor)) from = floor;
  }
  const liveSeqs = new Set(st.items.map((x) => x.seq));
  const seeded = [];
  for (const ev of events) {
    try {
      const type = String(ev?.type || "");
      const seq = Number(ev?.seq) || 0;
      if (type === "turn/start") {
        // 即使 seq <= from 也要应用：游标可能落在回合中间，不恢复 st.turn 会把后面的用户消息
        // 记到 turn 0，导致 userScore 缺失、整轮被误判 short-prose 跳过（复查 P2-2）。
        // 但不能把 live 已推进的回合号回滚（否则 trim 的分回合裁剪会漏掉 live 项）——
        // 只允许单调递增，并同步 turnStartSeq。
        const t = Number(ev.data?.turn) || 0;
        if (t > st.turn) {
          st.turn = t;
          st.turnStartSeq = seq || st.turnStartSeq;
        }
        continue;
      }
      if (seq <= from) continue;
      if (type === "user/message") {
        if (ev.data?.source?.kind !== "user") continue;
        const text = contentText(ev.data?.content);
        if (!text) continue;
        seeded.push({ seq, turn: st.turn, role: "user", text });
        // 无 firstLiveSeq 的兜底路径会把 live 段也当 seed：同一条不能重复计分。
        if (!liveSeqs.has(seq)) st.userScore.set(st.turn, (st.userScore.get(st.turn) || 0) + proseScore(text));
      } else if (type === "assistant/message") {
        const text = contentText(ev.data?.message?.content);
        if (!text) continue;
        seeded.push({ seq, turn: Number(ev.data?.turn) || st.turn, role: "assistant", text });
      } else if (type === "tool/call") {
        const callId = String(ev.data?.callId || "");
        const name = String(ev.data?.name || "");
        if (callId && name) st.toolNames.set(callId, name);
        if (name && isMemoryWriteCall(name, ev.data?.arguments, expandHome(cfg.memoriesRoot), session?.header?.cwd)) {
          st.memWrite.add(Number(ev.data?.turn) || st.turn);
        }
      } else if (type === "tool/result") {
        const text = contentText(ev.data?.message?.content);
        if (!text) continue;
        const name = st.toolNames.get(String(ev.data?.message?.toolCallId || "")) || "tool";
        seeded.push({
          seq,
          turn: Number(ev.data?.turn) || st.turn,
          role: "tool",
          name,
          text: `[${name}] ${text}`.slice(0, 2000),
        });
      }
    } catch {
      /* 单条坏事件不影响整体 */
    }
  }
  if (!seeded.length) return;
  // 与重启后先到的 live 事件合并：按 seq 去重（没有 firstLiveSeq 时 seedEnd 会覆盖 live 段，
  // 同一条可能两边都有），再按 seq 排序。
  const bySeq = new Map();
  for (const x of st.items) bySeq.set(x.seq, x);
  for (const x of seeded) bySeq.set(x.seq, x);
  st.items = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  // 与 live 路径同口径：trimSessionLog 已把未抽取积压放宽到 12× 窗口，不再按 1 窗裁。
  trimSessionLog(st, maxMessages, cfg.autoExtractMaxChars);
  debugLog("extract seeded history", { events: seeded.length, from, cursor: st.cursorSeq });
}

// 抽取 prompt 的对话部分：**前缀优先、绝不省略整条**（G1 复查 P1）。
// 返回 { text, used }：used 是真正进入 prompt 的前缀条数——游标只能推进到 used 的末条。
// 旧版「尾部优先 + 整条丢弃」会让被省掉的消息永久漏抽（游标照常越过）。现在超预算时
// 只截断当前条并在此收尾，余下消息留给下一次续抽窗口，游标按 used 推进。
export const TRANSCRIPT_LINE_CAP = 2000;
export const TRANSCRIPT_CAP_MARK = "…（中段已截断）…";
// G1 积压续抽的边界：一次 idle 的 maintenance 内最多跑几个窗口、总时长多少。
// 必须在同一个 runMaintenance 里循环——跨 job 续接会让 headless 在两次 maintenance
// 之间观察到 idle 直接退出（whenIdle 只等 activityDone 恒定），尾段照样丢。
export const EXTRACT_CONTINUATION_MAX_PASSES = 12;
export const EXTRACT_CONTINUATION_DEADLINE_MS = 300000;
// 缓冲上限（复查 P2）：窗口 48 时若只留 3×=144 条，500 条的长回合会在首次抽取前就丢掉
// 356 条头部（还没抽过却已删除）。当前回合的**未抽取**消息放宽到 12× 窗口（=12 窗续抽）；
// 字符上限同理（每窗 prompt 预算 × 12），否则 2000 字符的工具结果仍会在抽取前被成批丢弃。
export const EXTRACT_CURRENT_TURN_FACTOR = 12;
export const EXTRACT_CURRENT_TURN_CHARS_FACTOR = 12;
// 未抽取积压允许占用的字符额度（× autoExtractMaxChars）：间隔合并期间不裁待抽内容。
export const EXTRACT_BACKLOG_CHARS_FACTOR = 3;
// 超长单条（通常是助手长文本；工具结果入缓冲时已被截到 2000）保留头 + 尾：
// 命令退出码、`Error:`、总结行都在尾部，只留头会把结论切掉。
export function capTranscriptLine(line, cap = TRANSCRIPT_LINE_CAP) {
  if (line.length <= cap) return line;
  const keep = Math.max(0, cap - TRANSCRIPT_CAP_MARK.length);
  const head = Math.ceil(keep * 0.65);
  const tail = keep - head;
  return `${line.slice(0, head)}${TRANSCRIPT_CAP_MARK}${tail > 0 ? line.slice(-tail) : ""}`;
}

export function buildTranscript(items, maxChars) {
  const fmt = (x) => `[${x.role === "user" ? "用户" : x.role === "tool" ? "工具" : "助手"}] ${x.text}`;
  const lines = items.map(fmt);
  const total = lines.reduce((n, l) => n + l.length + 1, 0);
  if (total <= maxChars) return { text: lines.join("\n"), used: items.length };
  const noteFor = (used) =>
    `\n（本次窗口带前 ${used} 条（共 ${items.length} 条），按 ${maxChars} 字符预算截断/续抽；` +
    `余下部分由后续窗口继续。若回合本身超出缓冲上限，更早的消息会记入 droppedUnextracted，不会静默消失）`;
  // 预留说明行（used 越小时「余下」位数越多，多留 4 字符）。
  let budget = Math.max(0, maxChars - noteFor(items.length).length - 4);
  const out = [];
  let used = 0;
  const USER_CUT = "…（用户消息已截断）";
  const LINE_CUT = "…（已截断）";
  for (let i = 0; i < items.length; i++) {
    const line = items[i].role === "user" ? lines[i] : capTranscriptLine(lines[i]);
    const need = line.length + 1;
    if (need <= budget) {
      out.push(line);
      budget -= need;
      used = i + 1;
      continue;
    }
    // 放不下：截断当前条（保留一部分，游标可以安全越过它），然后收尾。
    // 非用户行若已被 capTranscriptLine 处理（含中段截断标记），二次截断也要保住尾部：
    // 退出码 / `Error:` / 总结行在尾部，只留头会把结论切掉（复查 P2）。
    const cut = items[i].role === "user" ? USER_CUT : LINE_CUT;
    const avail = Math.max(0, budget - 1);
    if (avail > cut.length + 8) {
      let piece;
      if (items[i].role !== "user" && line.includes(TRANSCRIPT_CAP_MARK)) {
        const keep = avail - cut.length;
        const tail = Math.min(Math.floor(keep * 0.35), 40);
        piece = `${line.slice(0, keep - tail)}${cut}${tail > 0 ? line.slice(-tail) : ""}`;
      } else {
        piece = `${line.slice(0, avail - cut.length)}${cut}`;
      }
      out.push(piece);
      used = i + 1;
    } else if (!out.length) {
      // 第一条就超预算：保证至少带一条，宁可只剩标记（否则 used=0 会让窗口永远原地打转）。
      out.push(`${line.slice(0, Math.max(0, budget - 1 - cut.length))}${cut}`);
      used = 1;
    }
    break;
  }
  if (!used) used = Math.min(1, items.length);
  return { text: out.join("\n") + noteFor(used), used };
}

// 一次轻量模型调用：把 chunks 拼成文本（以及本轮的工具调用）。
// 零依赖，不 import dsh-llm 的 assembler。
// 除了 abort 信号，再加一道 Promise.race 硬超时：某些 adapter 不响应 signal 时，
// for await 会永远挂着，runMaintenance 卡死会冻结整个 agent。
export async function streamLlmTurn(ctx, options, timeoutMs, signal) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let hardTimer;
  const onAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) ac.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const consume = async () => {
    let text = "";
    let sawDelta = false;
    let finish = null;
    const calls = [];
    debugLog("llm request", { provider: options.provider, model: options.model, aborted: ac.signal.aborted });
    let seen = 0;
    for await (const chunk of ctx.llm.stream({ ...options, signal: ac.signal })) {
      if (seen++ < 3) debugLog("llm chunk", chunk?.type);
      if (chunk?.type === "usage" || chunk?.type === "finish") debugLog("llm meta", chunk);
      if (chunk?.type === "text-delta") {
        text += String(chunk.text || "");
        sawDelta = true;
      } else if (!sawDelta && chunk?.type === "block-end" && chunk.block?.type === "text") {
        text += String(chunk.block.text || "");
      } else if (chunk?.type === "block-end" && chunk.block?.type === "tool-call") {
        calls.push(chunk.block);
      } else if (chunk?.type === "finish") {
        finish = chunk.reason;
      }
    }
    // 只把 stop / tool-calls 当成功；aborted/error/max-tokens 都不能推进游标，
    // 否则会静默丢掉这一轮。
    const kind = finish?.kind;
    if (finish && kind !== "stop" && kind !== "tool-calls") {
      const error = new Error(`llm finish=${kind}${finish.failure?.code ? `:${finish.failure.code}` : ""}`);
      // 带上已收到的正文：调用方可以从中抢救半截 JSON（max-tokens 截断时尤其有用），
      // 而不是只能整段丢弃。property 只增不改，其它调用方照旧只看 message。
      error.partial = text;
      error.finish = kind;
      throw error;
    }
    // finish=tool-calls 却没有组装出 block：协议故障，不能当成「无需保存」。
    if (kind === "tool-calls" && !calls.length) throw new Error("llm finish=tool-calls but no tool-call block");
    debugLog("llm done", { chars: text.length, calls: calls.length, aborted: ac.signal.aborted });
    return { text, calls, finish: kind || "" };
  };
  const hard = new Promise((_, reject) => {
    hardTimer = setTimeout(() => {
      ac.abort();
      reject(new Error(`llm hard timeout after ${timeoutMs + 2000}ms`));
    }, timeoutMs + 2000);
    hardTimer.unref?.();
  });
  const consumeP = consume();
  consumeP.catch(() => {});
  hard.catch(() => {});
  try {
    return await Promise.race([consumeP, hard]);
  } finally {
    clearTimeout(timer);
    clearTimeout(hardTimer);
    if (signal) signal.removeEventListener("abort", onAbort);
    ac.abort();
  }
}

export async function streamLlmText(ctx, options, timeoutMs, signal) {
  const { text } = await streamLlmTurn(ctx, options, timeoutMs, signal);
  return text;
}

// 模型输出里的一层 JSON 对象（允许 ```json 围栏与前后说明文字）。
export function jsonObjectOf(raw) {
  const s = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    const j = JSON.parse(s.slice(a, b + 1));
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

// 工具型记忆代理的一步：要么 {"tool":...}，要么最终 {"writes":[...]}。
export function parseAgentStep(raw) {
  const j = jsonObjectOf(raw);
  if (!j) return null;
  if (Array.isArray(j.writes)) return { writes: j.writes };
  const tool = String(j.tool || "").trim().toLowerCase();
  if (!tool) return null;
  return {
    tool,
    target: String(j.target || j.name || "").trim().slice(0, 200),
    query: String(j.query || j.q || "").trim().slice(0, 400),
  };
}

export function parseExtraction(raw, maxWrites = 2, { strict = false, descriptionMaxChars = 400 } = {}) {
  const parsed = jsonObjectOf(raw);
  if (!parsed) {
    // 非 agent 模式：输出不是合法 JSON 不能当成「无需保存」静默推进游标（原生只有 success 才推进）。
    if (strict) throw new Error("extraction output is not a JSON object");
    return [];
  }
  if (!Array.isArray(parsed.writes)) {
    // 合法 JSON 但没有 writes 数组（例如 {"tool":"list"} 或别的形状）：同样不是「无需保存」。
    if (strict) throw new Error("extraction output has no writes array");
    return [];
  }
  const list = Array.isArray(parsed?.writes) ? parsed.writes : [];
  const types = new Set(["user", "feedback", "project", "reference"]);
  const out = [];
  for (const w of list.slice(0, Math.max(1, maxWrites))) {
    if (!w || typeof w !== "object") continue;
    // 大小写/空白归一；未知 op 直接丢弃——把 "Replace" 当成 create 会把旧错误事实留在原处。
    const raw = String(w.op || "create").trim().toLowerCase();
    const op =
      raw === "update" || raw === "replace" || raw === "forget" || raw === "create" || raw === "" ? raw || "create" : "";
    if (!op) continue;
    const target = String(w.target || "").trim().slice(0, 200);
    const title = (String(w.title || "").replace(/[\r\n]+/g, " ").trim() || target).slice(0, 120);
    const description = capDescription(w.description, descriptionMaxChars).text;
    const body = capMemoryBody(String(w.body || "").trim()).body;
    // update/replace 缺 description 时沿用旧记忆的摘要（不能因此把一条纠正整条丢掉）；
    // create 没摘要就没法进索引，直接丢弃。forget 只需要 target，不要求 body。
    if (!title) continue;
    if (op !== "forget" && !body) continue;
    if (!description && op === "create") continue;
    out.push({
      op,
      target,
      title,
      description,
      // 类型缺失不在这里猜测：update/replace 由调用方回退到旧记忆的 type。
      type: types.has(String(w.type)) ? String(w.type) : "",
      body,
    });
  }
  // strict：模型确实给了 writes，但一条都没通过校验（未知 op / 缺 body / 缺摘要）——
  // 这不是「无需保存」，是输出不可用，必须让游标停住而不是静默跳过这一轮。
  if (strict && list.length > 0 && out.length === 0) {
    throw new Error("extraction output had writes but none were valid");
  }
  return out;
}

// 自动抽取落盘前的统一闸门：总开关/只读/坏状态文件，以及当前 Agent 预设是否被排除。
// 传入的 cfg 是发起请求时的快照；这里必须重读磁盘状态，覆盖模型调用/等锁期间的变更。
function extractionWriteBlocked(cfg, preset) {
  if (!cfg.enabled || !cfg.writeEnabled || isPresetExcluded(cfg, preset)) return true;
  const disk = readSettingsState(cfg);
  if (disk.error || disk.enabled === false) return true;
  return isPresetExcluded({ excludedAgentPresets: disk.excludedAgentPresets }, preset);
}

// 注意：这里不接收 signal，也不看 abort——「已完成模型窗口」即使在随后 abort 后也必须落盘；
// 「关闭后不写」只靠 cfg + _settings.json 判断（见下方两处复查）。
export function applyExtraction(writes, cfg, cwd, sessionId, preset = "") {
  if (!writes.length) return { written: 0 };
  // 兜底：开关在模型调用期间被关掉时，哪怕调用方已经拿到 writes，也绝不落盘。
  // cfg 是发请求那一刻的快照；这里直接读状态文件，不能依赖它。
  if (extractionWriteBlocked(cfg, preset)) {
    return { written: 0, disabled: true };
  }
  const dir = resolveWriteDir(cfg, cwd, "project");
  const root = expandHome(cfg.memoriesRoot);
  const readIndex = (mem) => (existsSync(mem) ? readUtf8Strict(mem) : "");
  return withLock(dir, async () => {
    let written = 0;
    let disabled = false;
    // 锁可能等了 10s；拿到锁后必须重新看开关，否则「等待期间被关闭」仍会写盘。
    if (extractionWriteBlocked(cfg, preset)) {
      return { written: 0, disabled: true };
    }
    for (const w of writes) {
      // 逐条写前复查：POST 关闭可能发生在两条 write 之间。
      if (extractionWriteBlocked(cfg, preset)) {
        disabled = true;
        break;
      }
      if (w.skip) {
        debugLog("extract skip", w.skip, `${w.op}:${w.target || w.title}`);
        continue;
      }
      const mem = join(dir, "MEMORY.md");
      // 索引非 UTF-8 时写回等于整文件重编码：放弃本条并记账（不能把索引悄悄改编码）。
      const rawIndex = readIndex(mem);
      if (rawIndex == null) {
        w.skip = "index not utf8";
        debugLog("extract skip", w.skip, mem);
        continue;
      }
      // forget（工具型代理才可能产出）：唯一精确命中才归档并删索引行；不做部分匹配。
      if (w.op === "forget") {
        const target = w.target || w.title;
        const f = findMemoryFileExact(dir, target);
        if (!f) {
          w.skip = "forget target not found";
          debugLog("extract forget target not found", target);
          continue;
        }
        const file = assertInside(root, f);
        const rel = file.slice(dir.length + 1).replace(/\\/g, "/");
        // 敏感段里的文件不是记忆：抽取（无人确认）绝不能归档它。
        const forgetSeg = sensitiveMemorySegment(rel);
        if (forgetSeg) {
          w.skip = `sensitive segment ${forgetSeg}`;
          debugLog("extract forget sensitive path", rel);
          continue;
        }
        const archiveDir = safeArchiveDir(dir);
        if (!archiveDir) {
          w.skip = "archive dir unsafe";
          continue;
        }
        let oldBuf;
        try {
          oldBuf = readFileSync(file);
          writeArchiveFile(archiveDir, `${basename(file, ".md")}-${Date.now()}.md`, oldBuf);
          unlinkSync(file);
        } catch (e) {
          w.skip = "forget archive failed";
          debugLog("forget failed", String(e?.message || e));
          continue;
        }
        try {
          writeIndexGuarded(mem, (cur) => toEol(removeIndexLine(cur, rel), detectEol(cur)));
        } catch (e) {
          // 索引写失败：把归档前的原始字节写回，避免「文件没了、索引还在」。
          try {
            writeFileSync(file, oldBuf);
          } catch {
            /* noop */
          }
          w.skip = "index write failed";
          continue;
        }
        written++;
        continue;
      }
      // 自动抽取无人确认：只认精确目标。update/replace 找不到就跳过，绝不落到 create 生成重复条目；
      // create 只有精确同名才转 update，避免子串标题把新事实追加进旧记忆。
      // replace 已经由 refineReplaces 预解析出唯一文件（slug 精确），这里直接用它。
      const hit = w.op === "replace" ? w.file || null : findMemoryFileExact(dir, w.op === "create" ? w.title : w.target || w.title);
      if (w.op !== "create" && !hit) {
        w.skip = "target not found";
        debugLog("extract target not found", w.op, w.target || w.title);
        continue;
      }
      if (hit) {
        const file = assertInside(root, hit);
        // replace 的 w.file 来自 refineReplaces，可能绕过 findMemoryFilesExact 的过滤：
        // 落盘前统一再核一次敏感段。
        const hitSeg = sensitiveMemorySegment(relInDir(dir, file));
        if (hitSeg) {
          w.skip = `sensitive segment ${hitSeg}`;
          debugLog("extract skip sensitive target", relInDir(dir, file));
          continue;
        }
        // 目标记忆非 UTF-8/BOM 时同样拒绝改写：renderMemory 输出 UTF-8，重写会丢原始字节。
        const rawTarget = readUtf8Strict(file);
        if (rawTarget == null) {
          w.skip = "target not utf8";
          debugLog("extract skip", w.skip, file);
          continue;
        }
        const rec = parseMemory(rawTarget, file);
        const rel = file.slice(dir.length + 1).replace(/\\/g, "/");
        const slug = basename(file, ".md");
        const titles = indexTitles(rawIndex);
        // update 不改索引标题：模型每次只看到标题，不能据此把标题重命名。
        const title = titles.get(slug.toLowerCase()) || rec.name || slug;
        // update 只追加/合并正文，绝不用模型的新正文整段覆盖旧事实；
        // replace 是唯一允许整段替换的路径，且只在模型明确声明「用户纠正了错误事实」时出现。
        const oldBody = String(rec.body || "").trim();
        const addBody = String(w.body || "").trim();
        const body =
          w.op === "replace"
            ? addBody
            : !oldBody
              ? addBody
              : addBody.includes(oldBody)
                ? addBody
                : oldBody.includes(addBody)
                  ? oldBody
                  : `${oldBody}\n\n${addBody}`;
        if (w.op === "replace") {
          // 精修时读到的是锁外快照；拿到锁后目标被改过就放弃（归档保住旧内容，下轮重来）。
          if (w.oldBody && String(rec.body || "").trim() !== String(w.oldBody).trim()) {
            w.skip = "replace target changed";
            debugLog("replace target changed, skip", w.target || w.title);
            continue;
          }
          // 归档失败就不替换：没有备份的整段覆盖不可接受。
          // _archive 为 symlink/普通文件时同样放弃：归档可能写到记忆根外。
          const archiveDir = safeArchiveDir(dir);
          if (!archiveDir) {
            w.skip = "archive dir unsafe";
            debugLog("replace archive dir unsafe, skip", dir);
            continue;
          }
          try {
            // 归档原始字节（readText→atomicWrite 会把 GBK/BOM/CRLF 改写成 UTF-8+LF）。
            writeArchiveFile(archiveDir, `${slug}-${Date.now()}.md`, readFileSync(file));
          } catch (e) {
            w.skip = "replace archive failed";
            debugLog("replace archive failed, skip", String(e?.message || e));
            continue;
          }
        }
        // 沿用原文件行尾：CRLF 记忆更新后仍是 CRLF。
        // 外部写者（ZCode）不参与目录锁：写前乐观并发检查，内容变了就放弃。
        if (readUtf8Strict(file) !== rawTarget) {
          w.skip = "target changed by external writer";
          continue;
        }
        atomicWrite(
          file,
          toEol(
            updateMemoryText(rawTarget, {
              slug,
              description: capDescription(w.description || rec.description || "", cfg.descriptionMaxChars).text,
              type: w.type || rec.type || "project",
              body,
              sessionId: rec.originSessionId || sessionId,
            }),
            detectEol(rawTarget),
          ),
        );
        try {
          writeIndexGuarded(mem, (cur) =>
            toEol(
              upsertIndexLine(cur, rel, indexLine({ title, slug: rel.replace(/\.md$/, ""), description: capDescription(w.description || rec.description || "", cfg.descriptionMaxChars).text })),
              detectEol(cur),
            ),
          );
        } catch (e) {
          // 索引写失败：恢复旧正文，否则记忆已改、索引还是旧摘要。
          try {
            atomicWrite(file, rawTarget);
          } catch {
            /* noop */
          }
          w.skip = "index write failed";
          continue;
        }
        written++;
        continue;
      }
      // create：slug 冲突（同名文件已存在但按标题没找到）时加序号，绝不覆盖。
      const base = slugify(w.title);
      let name = base;
      for (let n = 2; existsSync(join(dir, `${name}.md`)) || name === "memory"; n++) {
        name = `${base}-${n}`;
      }
      if (!isSafeMemoryPath(`${name}.md`)) {
        w.skip = "sensitive path";
        debugLog("extract skip sensitive create", name);
        continue;
      }
      const file = assertInside(root, join(dir, `${name}.md`));
      atomicWrite(
        file,
        renderMemory({ name, description: w.description, type: w.type || "project", body: w.body, sessionId }),
      );
      try {
        writeIndexGuarded(mem, (cur) =>
          toEol(
            upsertIndexLine(cur, `${name}.md`, indexLine({ title: w.title, slug: name, description: w.description })),
            detectEol(cur),
          ),
        );
      } catch (e) {
        try {
          unlinkSync(file);
        } catch {
          /* noop */
        }
        w.skip = "index write failed";
        continue;
      }
      written++;
    }
    return disabled ? { written, disabled: true } : { written };
  });
}

// ---------- 抽取可观测性 ----------
// 状态文件放在 memoriesRoot 根目录（不在 global/memory 或 projects/*/memory 里），
// walkMd/collect 永远扫不到它，不会变成一条记忆。
export function extractStatePath(cfg) {
  return join(expandHome(cfg.memoriesRoot), "_extract-state.json");
}

export function readExtractState(cfg) {
  try {
    const j = JSON.parse(readFileSync(extractStatePath(cfg), "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch {
    return {};
  }
}

// 节流键必须是「状态文件路径」：readCfg() 每次返回新对象，用 cfg 做 WeakMap 键永远不会命中。
export const stateWrites = new Map(); // file -> { key, at }

export function writeExtractState(cfg, patch) {
  try {
    const file = extractStatePath(cfg);
    // 跳过的回合非常高频：同一原因 60s 内不重复落盘，避免 turn-stopping 每轮多两次 syscall。
    const key = `${patch.lastSkipReason || ""}|${patch.lastOutcome || ""}`;
    // 带游标的状态更新不能被 60s 节流吞掉：连续两个短回合都跳过时，第二次推进的
    // cursorBySession 必须落盘，否则重启后会重复分析（复查 P3）。
    if (!patch.lastOutcome && !patch.cursorBySession) {
      const last = stateWrites.get(file);
      const now = Date.now();
      if (last && last.key === key && now - last.at < 60000) return;
      stateWrites.set(file, { key, at: now });
    } else {
      stateWrites.delete(file);
    }
    const dir = dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    // 读失败不能当成空状态：否则一次瞬时读取错误就会把游标/统计整体擦掉。
    let prev = {};
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        if (parsed && typeof parsed === "object") prev = parsed;
      } catch {
        return;
      }
    }
    atomicWrite(file, `${JSON.stringify({ ...prev, ...patch }, null, 2)}\n`);
  } catch (e) {
    debugLog("state write failed", String(e?.message || e));
  }
}

// replace 是唯一破坏性路径：抽取模型只看得到标题/摘要，看不到旧正文，直接让它在盲状态下
// 整段重写会丢掉旧记忆里仍然成立的其它事实。这里补一次聚焦调用：把旧正文给它，
// 要求输出完整新正文；失败就跳过 replace（保留旧记忆），宁可不改也不改坏。
// replace 的二次调用有独立 system prompt：抽取 system 要求输出 {"writes":[...]}，
// 两者混用会让真实模型按 writes 格式回答，导致 body 为空、replace 永远被跳过。
export const REWRITE_SYSTEM = [
  "你在维护一条长期记忆，用户明确纠正了其中的错误事实。",
  "输出**替换后的完整正文**：保留旧正文里仍然成立的其它事实，只改被纠正的部分；不要只保留被纠正的那一句。",
  "feedback/project 保留 **Why:** 与 **How to apply:** 的结构；相对时间换算成绝对日期。",
  '只输出严格 JSON：{"body":"完整新正文","description":"一句 hook","type":"user|feedback|project|reference"}',
].join("\n");

export async function rewriteReplacement(ctx, cfg, selection, oldBody, rec, transcript, info) {
  const prompt =
    `## 要替换的记忆（旧正文，标题：${rec.name || "(无)"}）\n${oldBody.slice(0, 12000)}\n\n` +
    `## 本回合对话（用户在其中纠正了这条记忆里的错误事实）\n${String(transcript || "").slice(-Math.min(cfg.autoExtractMaxChars, 12000))}\n\n` +
    "用户明确纠正了这条记忆里的错误事实。请输出**替换后的完整正文**：" +
    "保留旧正文里仍然成立的其它事实，只改被纠正的部分，不要缩减成只写被纠正的那一句；" +
    "feedback/project 保留 **Why:** 与 **How to apply:** 的结构。\n" +
    `只输出严格 JSON：{"body":"完整新正文","description":"一句 hook（60–80 字符）","type":"user|feedback|project|reference"}（description 硬上限 ${cfg.descriptionMaxChars} 字符）`;
  const text = await streamLlmText(
    ctx,
    {
      provider: selection.provider,
      model: selection.model,
      system: REWRITE_SYSTEM,
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      maxTokens: 6000,
      temperature: 0.1,
    },
    cfg.autoExtractTimeoutMs,
    info.signal,
  );
  const s = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  let j;
  try {
    j = JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
  // 旧正文上限 12000，替换结果同样放宽到 12000，避免长记忆被截尾。
  // replace 的旧正文窗口 12000；同样要防半个代理对。
  const body = dropTrailingHighSurrogate(String(j?.body || "").trim().slice(0, REPLACE_BODY_MAX_CHARS));
  if (!body) return null;
  const types = new Set(["user", "feedback", "project", "reference"]);
  return {
    body,
    description: capDescription(j?.description, cfg.descriptionMaxChars).text,
    type: types.has(String(j?.type)) ? String(j?.type) : "",
  };
}

export async function refineReplaces(ctx, cfg, selection, writes, transcript, info) {
  // 每条 replace 都精修（最多 maxWrites 条）。旧版只修 1 条、其余静默 skip，
  // 会让第二条纠正永久丢失而游标照常前进；现在只对「目标本身无效」跳过。
  for (const w of writes) {
    if (w.op !== "replace") continue;
    if (info.signal?.aborted) throw new Error("extract aborted");
    const dir = resolveWriteDir(cfg, info.cwd, "project");
    // replace 只认 slug：同标题的两条记忆不能靠标题猜是哪一条。
    const hits = findMemoryFilesExact(dir, w.target || w.title, { slugOnly: true });
    if (hits.length !== 1) {
      w.skip = hits.length ? "replace target ambiguous" : "replace target not found";
      continue;
    }
    const file = assertInside(expandHome(cfg.memoriesRoot), hits[0]);
    const rec = parseMemory(readText(file), file);
    const oldBody = String(rec.body || "").trim();
    if (!oldBody) {
      w.skip = "replace target empty";
      continue;
    }
    // 超长记忆不精修：旧正文 slice(0,12000) 会让模型看不到尾部事实，整段替换 = 静默丢尾部。
    // 显式跳过并留下原因（status 的 lastWrites 能看到），宁可不改也不改坏。
    if (oldBody.length > 12000) {
      w.skip = "replace target too long";
      debugLog("replace target too long, skip", w.target || w.title, oldBody.length);
      continue;
    }
    // 精修失败（超时/非法 JSON/空正文）必须让整次抽取失败、不推进游标：
    // 吞掉后游标越过这一轮，用户的纠正就永久丢了；失败会按既有重试/毒丸机制处理。
    const refined = await rewriteReplacement(ctx, cfg, selection, oldBody, rec, transcript, info);
    if (!refined?.body) throw new Error("replace rewrite returned no body");
    w.body = refined.body;
    if (refined.description) w.description = refined.description;
    w.type = refined.type || rec.type || "project";
    w.file = file;
    w.oldBody = oldBody;
  }
}

export const EXTRACT_TAIL = "输出最终 JSON（writes 默认最多 5 条，上限由 autoExtractMaxWrites 配置）；只保存对话中明确出现、且未来仍有用的事实。";

// ---------- 工具型记忆代理用到的本地工具（只读 + forget 归档） ----------
export function extractToolList(cfg, cwd) {
  const pool = strictProjectPool(cfg, cwd).filter((it) => it.scope === "project");
  if (!pool.length) return "项目记忆为空。";
  return pool
    .slice(0, 200)
    .map(
      (it) =>
        `- ${it.title || it.name}（${it.name}）${it.updated ? `(${it.updated})` : ""}${it.description ? `：${it.description}` : ""}`,
    )
    .join("\n");
}

export function extractToolSearch(cfg, cwd, query) {
  if (!query) return "需要 query。";
  const hits = pick(query, strictProjectPool(cfg, cwd).filter((it) => it.scope === "project"), 5, { minScore: 0, minRatio: 0 });
  if (!hits.length) return "没有匹配的记忆。";
  return hits
    .map(
      ({ it, score }) =>
        `### ${it.title || it.name}（${it.name}）· 匹配 ${Math.round(score)}\n` +
        `${it.description ? `> ${it.description}\n` : ""}${it.body.slice(0, 600)}`,
    )
    .join("\n\n");
}

export function extractToolRead(cfg, cwd, target) {
  if (!target) return "需要 target。";
  const dir = resolveWriteDir(cfg, cwd, "project");
  const file = findMemoryFileExact(dir, target);
  if (!file) return `未找到记忆「${target}」。可先用 list/search 找准确名字。`;
  const rec = parseMemory(readText(file), file);
  return `${rec.description ? `> ${rec.description}\n\n` : ""}${rec.body.slice(0, 4000)}${rec.body.length > 4000 ? "\n…（已截断）" : ""}`;
}

// 破坏性操作不在这里执行（两阶段）：工具只确认目标，真正归档由最终 writes 的
// op:"forget" 在 applyExtraction 里完成，保证「模型中途 abort/超时/轮数耗尽」不会删掉记忆。
export function extractToolForget(cfg, cwd, target) {
  if (!target) return "需要 target。";
  const dir = resolveWriteDir(cfg, cwd, "project");
  const file = findMemoryFileExact(dir, target);
  if (!file) return `未找到记忆「${target}」；最终 writes 里不要包含它。`;
  const rec = parseMemory(readText(file), file);
  const slug = basename(file, ".md");
  return (
    `确认目标「${slug}」：${rec.description || "(无摘要)"}\n` +
    `请把 {"op":"forget","target":"${slug}"} 放进最终 writes（只需要 target）；本工具只确认，不执行归档。`
  );
}

// 多轮工具循环：每轮一次轻量调用，直到模型输出最终 writes 或轮数用尽。
export async function runMemoryAgent(ctx, cfg, selection, basePrompt, info, system) {
  const rounds = Math.max(1, Math.min(8, cfg.autoExtractAgentRounds));
  // 总时限：单轮超时 × 2（至少 30s）。多轮不能让 headless 的 whenIdle 无限等下去。
  const deadline = Date.now() + Math.max(30000, cfg.autoExtractTimeoutMs * 2);
  let scratch = "";
  let sawAnyStep = false;
  for (let round = 1; round <= rounds; round++) {
    if (info.signal?.aborted) throw new Error("extract aborted");
    const remaining = deadline - Date.now();
    if (remaining < 5000) break;
    const prompt =
      `${basePrompt}\n\n` +
      (scratch ? `## 工具结果\n${scratch}\n\n` : "") +
      `## 下一步（第 ${round}/${rounds} 轮）\n` +
      (round === rounds
        ? '这是最后一轮：必须输出最终 JSON {"writes":[...]}（没有要保存的就输出 {"writes":[]}）。'
        : '只输出一个 JSON：一个工具调用，或最终 {"writes":[...]}。');
    const text = await streamLlmText(
      ctx,
      {
        provider: selection.provider,
        model: selection.model,
        system: system || buildExtractSystem(cfg),
        messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
        maxTokens: 8000,
        temperature: 0.2,
      },
      Math.min(cfg.autoExtractTimeoutMs, remaining),
      info.signal,
    );
    const step = parseAgentStep(text);
    debugLog("extract agent round", round, step ? (step.writes ? "writes" : step.tool) : "unparsed");
    if (!step) {
      scratch += `\n（第 ${round} 轮输出无法解析，已忽略：${String(text).slice(0, 200)}）`;
      continue;
    }
    sawAnyStep = true;
    if (Array.isArray(step.writes)) return { writes: step.writes };
    // 最后一轮不再执行工具：否则会出现「工具做了、最终结果没提交」的半截动作。
    if (round === rounds) break;
    let result = "";
    try {
      if (step.tool === "read") result = extractToolRead(cfg, info.cwd, step.target);
      else if (step.tool === "search") result = extractToolSearch(cfg, info.cwd, step.query);
      else if (step.tool === "list") result = extractToolList(cfg, info.cwd);
      else if (step.tool === "forget") result = extractToolForget(cfg, info.cwd, step.target);
      else result = `未知工具「${step.tool}」，可用：list/search/read/forget。`;
    } catch (e) {
      result = `工具执行失败：${String(e?.message || e)}`;
    }
    scratch += `\n[tool:${step.tool}] ${String(result).slice(0, 2500)}`;
    // 工具结果也要有预算：保留最近的 12k，避免 scratch 把 prompt 撑爆。
    if (scratch.length > 12000) scratch = `…（较早的工具结果已省略）\n${scratch.slice(-9000)}`;
  }
  // 全部轮次都解析不出任何 JSON：这不是「模型判断无需保存」，而是输出/协议故障。
  // 抛错让游标保留、走失败重试，而不是静默丢掉这一整段对话（原生只有 success 才推进）。
  if (!sawAnyStep) throw new Error("memory agent produced no parseable output");
  // 只调了工具、始终没给最终 writes：它从未做出「不保存」的决定，同样不能推进游标。
  throw new Error("memory agent exhausted rounds without final writes");
}

// 抽取代理可见的工具：只读记忆工具。写仍由最终 writes JSON 走 applyExtraction，
// 这样索引同步、skip 原因、replace 二次确认、配额都只有一条路径。
export const NATIVE_EXTRACT_TOOLS = ["memory_list", "memory_recall", "memory_read"];

// dsh < 0.2.2-rc.3 的 tools.execute 只收单个调用、返回单 result（没有 batch.results）。
// 一旦探测到这种形状就永久退回 JSON 动作模式，避免每回合白打一轮工具请求。
export let nativeToolsUnsupported = false;

export function extractToolSchemas(ctx, agent) {
  try {
    const allow = new Set(NATIVE_EXTRACT_TOOLS);
    // DSH 0.2.3+ 移除了 ctx.tools.schemas()（tool 执行器改根注册表），改用
    // ctx.tools.getAll(agent)；更老的 DSH 只有 schemas()。两者都返回本 agent 可见的工具定义。
    const list =
      typeof ctx.tools?.getAll === "function"
        ? ctx.tools.getAll(agent)
        : typeof ctx.tools?.schemas === "function"
          ? ctx.tools.schemas(agent)
          : [];
    return (list || [])
      .filter((s) => s && allow.has(s.name))
      .map((s) => ({ name: s.name, description: s.description, parameters: s.parameters }));
  } catch {
    return [];
  }
}

// 工具结果回灌的预算：只保留文本块，单条最多 2500 字符，避免一次 read 把上下文撑爆。
export function clipToolResultContent(content, maxChars = 2500) {
  if (!(maxChars > 0)) return [{ type: "text", text: "（工具结果预算已用尽，已省略正文）" }];
  const blocks = Array.isArray(content) ? content : [];
  const out = [];
  let budget = maxChars;
  for (const b of blocks) {
    if (!b || b.type !== "text") continue;
    let text = String(b.text || "");
    if (!text) continue;
    if (text.length > budget) text = `${text.slice(0, Math.max(0, budget))}\n…（已截断）`;
    out.push({ type: "text", text });
    budget -= text.length;
    if (budget <= 0) break;
  }
  return out.length ? out : [{ type: "text", text: "（工具没有返回文本）" }];
}

// 真 tool-calling 抽取：流事件里的 block-end(tool-call) → ctx.tools.execute → tool 消息回灌。
// 硬约束：
//   1. 每条 tool_use 紧跟一条 tool_result（跳过的调用也要有结果），否则 DeepSeek 适配器 INVALID_REQUEST；
//   2. 同参数重复调用短路（name+arguments 去重），否则白烧 token；
//   3. 最后一轮不再声明工具，强制模型交最终 JSON；
//   4. 没有可用工具（toolSet 被裁剪 / 老版本）时返回 null，调用方退回 JSON 动作模式。
export async function runMemoryToolAgent(ctx, cfg, selection, basePrompt, info, system) {
  if (!info?.agent || typeof ctx.tools?.execute !== "function" || nativeToolsUnsupported) return null;
  const schemas = extractToolSchemas(ctx, info.agent);
  if (!schemas.length) return null;
  debugLog("extract native tools", schemas.map((s) => s.name).join(","));
  const rounds = Math.max(2, Math.min(8, cfg.autoExtractAgentRounds));
  const deadline = Date.now() + Math.max(30000, cfg.autoExtractTimeoutMs * 2);
  const provider = selection.provider;
  const model = selection.model;
  const messages = [{ role: "user", content: [{ type: "text", text: basePrompt }] }];
  const seen = new Set(); // name+arguments 去重
  let toolCharsLeft = Math.max(0, cfg.autoExtractToolChars); // 工具结果累计预算（跨轮）
  let parseFailures = 0;
  for (let round = 1; round <= rounds; round++) {
    if (info.signal?.aborted) throw new Error("extract aborted");
    const remaining = deadline - Date.now();
    if (remaining < 5000) break;
    const lastRound = round === rounds;
    const turn = await streamLlmTurn(
      ctx,
      {
        provider,
        model,
        system: system || buildExtractSystem(cfg),
        messages: lastRound
          ? [
              ...messages,
              {
                role: "user",
                content: [{ type: "text", text: '这是最后一轮：不要再调用工具，只输出最终 JSON {"writes":[...]}。' }],
              },
            ]
          : messages,
        ...(lastRound ? {} : { tools: schemas }),
        maxTokens: 8000,
        temperature: 0.2,
      },
      Math.min(cfg.autoExtractTimeoutMs, remaining),
      info.signal,
    );
    // 同一轮出现重复 callId（畸形流/网关重放）时必须改写成唯一 id：assistant 与 tool
    // 两端要逐字一致，否则 DeepSeek 适配器报 duplicate tool call id，且按 callId 映射的
    // 结果会互相覆盖。调用数量硬上限 32（防御异常流）；超过 6 的仍写回消息但标为跳过，
    // 不能悄悄丢掉——否则模型看不到自己多要的那几个结果。
    const rawCalls = Array.isArray(turn.calls) ? turn.calls.slice(0, 32) : [];
    const usedIds = new Set();
    const calls = rawCalls.map((c, i) => {
      const base = String(c?.id ?? "");
      let id = base || `call-${round}-${i}`;
      if (usedIds.has(id)) id = `${id}~${round}-${i}`;
      usedIds.add(id);
      return id === c?.id ? c : { ...c, id };
    });
    if (!calls.length) {
      try {
        return parseExtraction(turn.text, cfg.autoExtractMaxWrites, { strict: true, descriptionMaxChars: cfg.descriptionMaxChars });
      } catch (e) {
        // 输出不可解析 ≠ 无需保存：给一次纠正机会，仍失败就抛错让游标停住。
        // 最后一轮没有下一次请求，continue 只会让 for 结束并报成 "exhausted"，
        // 所以末轮直接抛出解析错误（更准确，也不会白烧）。
        if (lastRound || ++parseFailures > 1) throw e;
        messages.push(
          {
            role: "assistant",
            id: randomUUID(),
            source: { kind: "model", provider, model },
            content: [{ type: "text", text: String(turn.text || "").slice(0, 2000) }],
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: '上一轮输出无法解析。只输出严格 JSON {"writes":[...]}（没有就 {"writes":[]}），不要围栏或说明。',
              },
            ],
          },
        );
        continue;
      }
    }
    // 模型把最终 writes 和工具调用混在同一轮：文本里已有合法 writes 就直接采纳，
    // 不要丢掉它再去执行工具（下一轮未必还能拿到同一结论）。
    if (String(turn.text || "").trim()) {
      try {
        return parseExtraction(turn.text, cfg.autoExtractMaxWrites, { strict: true, descriptionMaxChars: cfg.descriptionMaxChars });
      } catch {
        /* 不是合法 writes，继续按工具调用处理 */
      }
    }
    // 最后一轮不执行工具：执行了也没有下一轮把结果交回模型，属于白跑。
    if (lastRound) {
      throw new Error("memory tool agent: last round returned tool calls instead of final writes");
    }
    // 本轮全部调用一次性写进同一条 assistant 消息，再按顺序回灌各自的 tool_result。
    messages.push({
      role: "assistant",
      id: randomUUID(),
      source: { kind: "model", provider, model },
      content: [
        ...(turn.text ? [{ type: "text", text: String(turn.text) }] : []),
        ...calls.map((c) => ({ type: "tool-call", id: c.id, name: c.name, arguments: c.arguments })),
      ],
    });
    const fresh = [];
    const skipped = new Map(); // callId -> 未执行原因
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      if (i >= 6) {
        skipped.set(c.id, "单轮调用超过 6 个，本次跳过（请合并成更少的调用）");
        continue;
      }
      const key = `${c.name}:${String(c.arguments || "")}`;
      if (!NATIVE_EXTRACT_TOOLS.includes(c.name)) skipped.set(c.id, "工具不在白名单（只允许 memory_list/recall/read）");
      else if (seen.has(key)) skipped.set(c.id, "同参数重复调用，已跳过");
      else {
        seen.add(key);
        fresh.push(c);
      }
    }
    let resultsById = new Map();
    if (fresh.length) {
      try {
        const batch = await ctx.tools.execute({ calls: fresh, signal: info.signal, agent: info.agent });
        if (!Array.isArray(batch?.results)) {
          // 旧版 dsh（< 0.2.2-rc.3）的单调用 execute：没有 batch 形状。
          // 标记后本次退回 JSON 动作模式（调用方看到 null），后续回合不再尝试。
          nativeToolsUnsupported = true;
          debugLog("extract native tools unsupported (legacy single-call execute), fallback");
          return null;
        }
        resultsById = new Map(batch.results.map((r) => [r.callId, r.result]));
      } catch (e) {
        // 执行层失败也要给每个调用回一条错误结果，不能留下悬挂的 tool_use。
        debugLog("extract tool execute failed", String(e?.message || e));
        for (const c of fresh) skipped.set(c.id, `工具执行失败：${String(e?.message || e).slice(0, 200)}`);
      }
    }
    for (const c of calls) {
      const res = resultsById.get(c.id);
      let content;
      if (res) {
        content = clipToolResultContent(res.content, Math.min(2500, toolCharsLeft));
        // 累计预算：跨轮共享，避免 5 轮 × 6 次 read 把请求撑到 60k。
        for (const b of content) toolCharsLeft -= b.type === "text" ? String(b.text || "").length : 0;
        if (toolCharsLeft < 0) toolCharsLeft = 0;
      } else {
        content = [{ type: "text", text: skipped.get(c.id) || "工具没有返回结果" }];
      }
      messages.push({
        role: "tool",
        id: randomUUID(),
        source: { kind: "tool", callId: c.id },
        toolCallId: c.id,
        isError: res ? res.isError : true,
        content,
      });
    }
    debugLog("extract tools", round, calls.map((c) => c.name).join(","), `fresh=${fresh.length}`);
  }
  throw new Error("memory tool agent exhausted rounds without final writes");
}

// 抽取只写 cwd 项目：fallbackCwd 的项目记忆只读，不能进 manifest 冒充可更新目标，
// 也不能占用 80 条配额（否则真项目/全局条目被挤掉，update 还会 target not found）。
export function strictProjectPool(cfg, cwd) {
  const strictDirs = scopesStrict(cfg.memoriesRoot, cwd, cfg);
  const dirs = strictDirs.map((d) => pathKey(d.dir));
  // 先按写目录构建再 collect：不能先把外部只读库全量 walk/parse 一遍再过滤（无效 IO，
  // 也让抽取路径间接看到外部内容）。
  return collect(cfg.memoriesRoot, cwd, cfg, null, strictDirs.map((d) => ({ ...d, external: false }))).filter((it) => {
    const k = pathKey(it.file);
    return dirs.some((d) => pathIsUnder(k, d));
  });
}

export function trimManifestText(text, budget) {
  const s = String(text || "");
  if (!s || s.length <= budget) return s;
  if (budget <= 0) return "- …（记忆清单过长，已省略）";
  const lines = s.split("\n");
  const out = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 1 > budget) break;
    out.push(l);
    used += l.length + 1;
  }
  if (out.length < lines.length) out.push("- …（记忆清单过长，已省略部分条目）");
  return out.join("\n");
}

export async function runExtraction(ctx, cfg, selection, items, info) {
  if (!items.length) return { writes: 0, written: 0 };
  // 关闭后不再发起模型调用/写盘；游标由调用方按 coveredSeq 越过本窗。
  if (extractionWriteBlocked(cfg, info?.preset || "")) {
    return { writes: 0, written: 0, coveredSeq: items[items.length - 1].seq, disabled: true };
  }
  const pool = strictProjectPool(cfg, info.cwd);
  // 配额：项目记忆优先（各自按 mtime），剩余额度给全局；上限对齐原生 200 条。
  const byMtime = (a, b) => b.mtimeMs - a.mtimeMs;
  const chosen = [
    ...pool.filter((x) => x.scope === "project").sort(byMtime),
    ...pool.filter((x) => x.scope !== "project").sort(byMtime),
  ].slice(0, 200);
  const fullManifest = chosen
    .map((it) => {
      const type = it.type ? `[${it.type}] ` : "";
      const desc = it.description ? `：${it.description}` : "";
      // 标出 scope：抽取只写项目目录，标了 [全局] 的条目不该被当成 update/replace 目标。
      const scope = it.scope && it.scope !== "project" ? "[全局] " : "";
      // 带 mtime（本地日期）：帮助模型判断哪条陈旧、该 update 还是新建（原生 zCe 也带时间）。
      const when = it.updated ? ` (${it.updated})` : "";
      return `- ${scope}${type}${it.title || it.name}（${it.name}）${when}${desc}`;
    })
    .join("\n");
  // 预算口径：autoExtractMaxChars 覆盖整个 user prompt。system/尾句/包装行先扣，
  // 再给对话至少保留 min(2000, 一半) 额度，剩余才是 manifest 上限——manifest 不能无界，
  // 否则 200 字符地板会让总 prompt 明显超限。
  // v0.11：system 从 1.5KB 中文摘要变成复用 Memory 规则 + Notes，长度必须实测；
  // 再留 200 字符余量（tool 请求里的 schema 走 tools 字段，但保守起见一起算）。
  // 预算按「可能走的最长 system」算：开工具代理时 native 可能失败回退 legacy。
  const sysNative = buildExtractSystem(cfg, "native", items.length);
  const sysLegacy = buildExtractSystem(cfg, "legacy", items.length);
  const sysNone = buildExtractSystem(cfg, "none", items.length);
  const systemLen =
    Math.max(cfg.autoExtractToolAgent ? sysNative.length : 0, cfg.autoExtractToolAgent ? sysLegacy.length : 0, sysNone.length) +
    200;
  const overhead = systemLen + EXTRACT_TAIL.length + 80;
  const dialogueReserve = Math.min(2000, Math.floor(cfg.autoExtractMaxChars / 2));
  const manifest = trimManifestText(fullManifest, Math.max(0, cfg.autoExtractMaxChars - overhead - dialogueReserve));
  const transcriptBudget = Math.max(200, cfg.autoExtractMaxChars - manifest.length - overhead);
  const { text: transcript, used } = buildTranscript(items, transcriptBudget);
  // 游标只能推进到真正进入 prompt 的前缀末条（used 条）——否则被截掉/忽略的消息永久漏抽。
  const coveredSeq = used > 0 ? items[Math.min(used, items.length) - 1].seq : 0;
  const basePrompt = `## 已有记忆\n${manifest || "（空）"}\n\n## 本回合对话\n${transcript}`;
  let writes;
  if (cfg.autoExtractToolAgent) {
    // 优先真 tool-calling；工具不可用（被 preset 裁剪/老版本/无 agent）时退回 JSON 动作多轮。
    // 两条路径各用各的 system：回退后必须带 `{"tool":"list"}` 协议说明。
    const native = cfg.autoExtractNativeTools
      ? await runMemoryToolAgent(ctx, cfg, selection, basePrompt, info, sysNative)
      : null;
    if (native) {
      writes = native;
    } else {
      debugLog("extract native tools unavailable, fallback to JSON agent");
      const result = await runMemoryAgent(ctx, cfg, selection, basePrompt, info, sysLegacy);
      writes = parseExtraction(JSON.stringify(result), cfg.autoExtractMaxWrites, { descriptionMaxChars: cfg.descriptionMaxChars });
    }
  } else {
    const text = await streamLlmText(
      ctx,
      {
        provider: selection.provider,
        model: selection.model,
        // 抽取是轻量 JSON 任务：不继承主回合的 reasoningEffort，避免推理 token 吃满
        // maxTokens 后正文为空（2026-12-05 headless 实测：只收到 usage/finish）。
        system: sysNone,
        messages: [{ role: "user", content: [{ type: "text", text: `${basePrompt}\n\n${EXTRACT_TAIL}` }] }],
        maxTokens: 8000,
        temperature: 0.2,
      },
      cfg.autoExtractTimeoutMs,
      info.signal,
    );
    writes = parseExtraction(text, cfg.autoExtractMaxWrites, { strict: true, descriptionMaxChars: cfg.descriptionMaxChars });
  }
  debugLog("extract", { writes: writes.length, agent: cfg.autoExtractToolAgent, head: writes.map((w) => w.op).join(","), covered: coveredSeq });
  if (!writes.length) return { writes: 0, written: 0, coveredSeq };
  // replace 要二次确认（附旧正文）；其余 op 直接落盘。
  if (writes.some((w) => w.op === "replace")) {
    await refineReplaces(ctx, cfg, selection, writes, transcript, info);
  }
  const applied = await applyExtraction(writes, cfg, info.cwd, info.sessionId, info.preset || "");
  debugLog("extract applied", writes.map((w) => `${w.op}:${w.title}${w.skip ? `(skip:${w.skip})` : ""}`));
  // 逐条 skip 原因以前只进 debug；存进状态文件后 status 能解释「这条为什么没写」。
  const writeInfo = writes.slice(0, Math.max(4, cfg.autoExtractMaxWrites)).map((w) => ({
    op: String(w.op || ""),
    title: String(w.title || w.target || "").slice(0, 120),
    skip: String(w.skip || ""),
  }));
  return { writes: writes.length, written: applied?.written || 0, writeInfo, coveredSeq };
}

// 抽取游标持久化：按 sessionId 存已抽取到的 seq。同一会话恢复后不会重抽旧区间
// （seq 在会话内单调递增；这是与原生唯一的差异——原生游标只在进程内）。
export function mergedCursorMap(cfg, sessionId, seq, createdAt) {
  const sid = String(sessionId || "");
  const created = sessionCreatedMs(createdAt);
  if (!sid || !(seq > 0) || !created) return undefined;
  const state = readExtractState(cfg);
  const map = state.cursorBySession && typeof state.cursorBySession === "object" ? { ...state.cursorBySession } : {};
  const prev = map[sid] && typeof map[sid] === "object" && map[sid].createdAt === created ? Number(map[sid].seq) || 0 : 0;
  map[sid] = { seq: Math.max(prev, seq), createdAt: created };
  const keys = Object.keys(map);
  if (keys.length > 64) for (const k of keys.slice(0, keys.length - 64)) delete map[k];
  return map;
}

// 按当前游标切一窗未抽取消息。turn-stopping 与 startPending 共用：
// 失败/abort 重跑时必须重新切窗，否则会把上次已抽过的消息再送一遍。
export function extractWindowFor(st, turn, maxMessages) {
  const windowAll = st.items
    .filter((x) => x.seq > st.cursorSeq && x.turn <= turn)
    .sort((a, b) => a.seq - b.seq);
  // 窗口必须连续（游标是单个高水位，跳项就等于永久丢掉中间部分）。
  // 若最新一条用户消息落在标准窗口外，就把窗口扩到包含它（最多 3×）；更远则留给下轮。
  let take = maxMessages;
  const lastUser = windowAll.filter((x) => x.role === "user").pop();
  if (lastUser) {
    const uIdx = windowAll.findIndex((x) => x.seq === lastUser.seq);
    if (uIdx >= take && uIdx + 1 <= maxMessages * 3) take = uIdx + 1;
  }
  return windowAll.slice(0, take).map((x) => ({ ...x }));
}

// 未抽取积压的统计补丁：成功/失败/abort/跳过都要按当前游标重算。
// 游标前进后旧计数就是脏的，不能让它继续显示（也不能硬编码 0）。
export function backlogPatch(st, turn) {
  let count = 0;
  let through = 0;
  for (const x of st.items) {
    if (x.seq > st.cursorSeq && x.turn <= turn) {
      count += 1;
      if (x.seq > through) through = x.seq;
    }
  }
  return { backlogCount: count, backlogThroughSeq: through };
}

// 在 agent 真正 idle 时启动一次抽取。必须同步调用 runMaintenance：
// 这样 whenIdle() 会把它算作活动（headless 会等抽取完成再退出）。
export function startPending(ctx, readCfg, agent, st) {
  if (!st || !st.pending || st.extracting) return;
  if (!agent || agent.status !== "idle") return;
  const c = readCfg();
  const preset = presetOfAgent(ctx, agent);
  const excludedNow = isPresetExcluded(c, preset);
  if (!c.enabled || !c.writeEnabled || !c.autoExtract || excludedNow) {
    // 关闭后不再抽取：把游标越过这段待抽内容，避免重开后补抽关闭期间/关闭前的积压。
    const dropThrough = Number(st.pending.throughSeq) || 0;
    st.pending = null;
    if (!c.enabled || excludedNow) {
      st.cursorSeq = Math.max(st.cursorSeq, dropThrough, st.turnStartSeq || 0, ...st.items.map((x) => x.seq));
      st.items = st.items.filter((x) => x.seq > st.cursorSeq);
      // 游标必须落盘：只在内存推进的话，关闭后进程重启，恢复会话的 seed 仍可能
      // 从旧游标把关闭前/关闭期的消息补抽出来。
      const session = agent.session;
      const cursorMap = mergedCursorMap(
        c,
        session?.header?.id ?? session?.header?.sessionId,
        st.cursorSeq,
        session?.header?.createdAt,
      );
      if (cursorMap) {
        writeExtractState(c, {
          cursorBySession: cursorMap,
          lastSkipReason: !c.enabled ? "disabled" : "preset-excluded",
          lastSkipAt: new Date().toISOString(),
          lastCwd: session?.header?.cwd || "",
          lastLimit: "",
          lastWrites: [],
        });
      }
    }
    return;
  }
  // abort 连续重试没有意义（父 signal 可能永久处于 aborted）：最多 2 次，之后等新回合。
  if ((st.abortRetries || 0) >= 2) {
    st.pending = null;
    return;
  }
  // 失败退避期内不要因为「新回合又结束」立刻重试（finally 里的定时器到点会自己续上）。
  if ((st.nextRetryAt || 0) > Date.now()) return;
  // 已有等下一条输入时不要启动 maintenance：runMaintenance 会把新输入 latch 在 inbox 里。
  if (agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length) return;
  // 重新切窗：可能上一次已经推进了游标（成功），此时区间为空，不必再跑。
  const { turn, selection, info } = st.pending;
  const items = extractWindowFor(st, turn, c.autoExtractMaxMessages);
  if (!items.length) {
    st.pending = null;
    return;
  }
  const throughSeq = items[items.length - 1].seq;
  const snapshot = st.pending;
  st.pending = null;
  st.extracting = true;
  st.lastAttemptAt = Date.now();
  st.agent = agent;
  const ac = new AbortController();
  st.extractAbort = ac;
  activeExtractionAborts.add(ac);
  let job;
  // 本轮已完成的窗口计数/写入累计放到 job 外面：abort/失败分支也要能如实展示
  // 「abort/失败之前已经写了 N 条」，而不是一律清零（复查 P3）。
  let runWrites = 0;
  let runWritten = 0;
  const runWriteInfo = [];
  // 失败窗的末条 seq：毒丸区间要指向真正失败的位置；多窗 job 里不能用第一窗的末条
  // （那一段已经成功抽取并推进过游标）。
  let failThroughSeq = 0;
  try {
    job = agent.runMaintenance(async (signal) => {
      const onAbort = () => ac.abort();
      if (signal.aborted) ac.abort();
      else signal.addEventListener("abort", onAbort, { once: true });
      try {
        // 同一 maintenance 里按游标连续切窗：积压超过一个窗口时，抽完一窗立刻续下一窗，
        // 直到本回合末条被覆盖（或触到上限/时限）。游标是单高水位，所以窗口永远从
        // cursorSeq 之后取下一条，不会跳项；每窗成功即提交游标，崩溃/abort 只重跑剩余部分。
        const startedAt = Date.now();
        let passes = 0;
        let totalWrites = 0;
        let totalWritten = 0;
        const allWriteInfo = [];
        let capped = "";
        for (;;) {
          const cc = readCfg();
          const presetNow = presetOfAgent(ctx, agent);
          const presetExcludedNow = isPresetExcluded(cc, presetNow);
          // 开关可能在本轮抽取期间被关掉：不再发起下一窗，也不让当前窗落盘。
          // 关闭后的未抽取内容直接越过（关闭期间的对话不该在重开后补抽）。
          if (!cc.enabled || !cc.writeEnabled || !cc.autoExtract || presetExcludedNow) {
            const blockReason = !cc.enabled ? "disabled" : presetExcludedNow ? "preset-excluded" : "disabled";
            capped = blockReason;
            ac.abort();
            st.cursorSeq = Math.max(st.cursorSeq, st.turnStartSeq || 0, ...st.items.map((x) => x.seq));
            st.items = st.items.filter((x) => x.seq > st.cursorSeq);
            st.pending = null;
            const disabledCursor = mergedCursorMap(cc, info.sessionId, st.cursorSeq, info.createdAt);
            writeExtractState(cc, {
              lastSkipReason: blockReason,
              lastSkipAt: new Date().toISOString(),
              lastCwd: info.cwd || "",
              lastLimit: "",
              ...backlogPatch(st, turn),
              lastWrites: [],
              ...(disabledCursor ? { cursorBySession: disabledCursor } : {}),
            });
            break;
          }
          const win = extractWindowFor(st, turn, cc.autoExtractMaxMessages);
          if (!win.length) break;
          failThroughSeq = win[win.length - 1].seq;
          const prevCursor = st.cursorSeq;
          const out = (await runExtraction(ctx, cc, selection, win, { ...info, signal: ac.signal, agent, preset: presetNow })) || {
            writes: 0,
            written: 0,
          };
          // 成功（包括模型判断"无需保存"）才推进游标；只越过真正进入 prompt 的前缀
          // （buildTranscript 返回 used），被预算截掉的尾部留给下一窗，绝不静默跳过。
          const covered = Number(out.coveredSeq) > 0 ? Number(out.coveredSeq) : win[win.length - 1].seq;
          st.cursorSeq = Math.max(st.cursorSeq, covered);
          st.lastExtractAt = Date.now();
          passes += 1;
          totalWrites += out.writes || 0;
          totalWritten += out.written || 0;
          if (Array.isArray(out.writeInfo)) allWriteInfo.push(...out.writeInfo);
          runWrites = totalWrites;
          runWritten = totalWritten;
          runWriteInfo.splice(0, runWriteInfo.length, ...allWriteInfo);
          const cursorMap = mergedCursorMap(cc, info.sessionId, st.cursorSeq, info.createdAt);
          writeExtractState(cc, {
            lastRunAt: new Date().toISOString(),
            lastOutcome: totalWritten > 0 ? "ok" : totalWrites > 0 ? "no-target" : "empty",
            writes: totalWrites,
            written: totalWritten,
            consecutiveFailures: 0,
            lastError: "",
            lastSessionId: info.sessionId || "",
            lastCwd: info.cwd || "",
            lastSkipReason: "",
            // 整段被裁掉的未抽取事件数：0 也写，避免旧会话的计数残留。
            droppedUnextracted: st.droppedUnextracted || 0,
            droppedThroughSeq: st.droppedThroughSeq || 0,
            lastWrites: allWriteInfo.slice(0, Math.max(4, cc.autoExtractMaxWrites)),
            // 成功即清掉历史毒丸，避免 status 长期展示过期区间。
            lastPoison: { throughSeq: 0, error: "", at: "" },
            // 按当前游标重算剩余积压：本窗跑完可能已清空，也可能还有后续窗口。
            ...backlogPatch(st, turn),
            // 这一窗没有触顶；旧的「续抽触顶」不能留到这次成功之后。
            lastLimit: "",
            ...(cursorMap ? { cursorBySession: cursorMap } : {}),
          });
          if (ac.signal.aborted) throw new Error("extract aborted between windows");
          // 防御：前缀窗口至少覆盖 1 条；覆盖不到就停手，避免同一 idle 内原地打转。
          if (st.cursorSeq <= prevCursor) {
            capped = "no-progress";
            break;
          }
          if (passes >= EXTRACT_CONTINUATION_MAX_PASSES) {
            capped = "passes";
            break;
          }
          if (Date.now() - startedAt >= EXTRACT_CONTINUATION_DEADLINE_MS) {
            capped = "deadline";
            break;
          }
          // 还有未抽取消息才续窗（包含更早回合的积压：turn 条件覆盖 x.turn <= turn）。
          if (!st.items.some((x) => x.seq > st.cursorSeq && x.turn <= turn)) break;
          debugLog("extract continuation", { pass: passes + 1, cursor: st.cursorSeq });
        }
        // 触顶/超时后仍有未抽取消息：**不推进游标**（不伪造「已抽」），写进状态让 status
        // 可见；下一回合的 turn-stopping 会继续，进程重启后 G2 的 seed 恢复也从游标继续。
        const bp = backlogPatch(st, turn);
        if (bp.backlogCount) {
          const cc = readCfg();
          const cursorMap2 = mergedCursorMap(cc, info.sessionId, st.cursorSeq, info.createdAt);
          writeExtractState(cc, {
            lastRunAt: new Date().toISOString(),
            lastOutcome: "backlog",
            // 「为什么没抽完」只记在 lastLimit；lastSkipReason 是「这轮根本没抽」的字段。
            lastLimit: capped || "backlog",
            lastSkipReason: "",
            lastSessionId: info.sessionId || "",
            lastCwd: info.cwd || "",
            ...bp,
            ...(cursorMap2 ? { cursorBySession: cursorMap2 } : {}),
          });
          debugLog("extract backlog remains", {
            count: bp.backlogCount,
            through: bp.backlogThroughSeq,
            why: capped || "backlog",
          });
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    });
  } catch {
    // 新回合刚好抢占 idle：还原快照，下个回合的 turn-stopping 会再次带上它。
    st.pending ??= snapshot;
    st.extracting = false;
    st.extractAbort = null;
    activeExtractionAborts.delete(ac);
    return;
  }
  job
    .then(
      () => {
        st.extractFailures = 0;
        st.abortRetries = 0;
        st.nextRetryAt = 0;
        debugLog("extract ok", { seq: agent.session?.seq });
      },
      (e) => {
        if (ac.signal.aborted) {
          // 用户抢跑/会话取消：不是毒丸，保留游标等下轮。
          // 同时还原快照（若期间没有更新的快照）：延迟后重跑，不丢排队机会。
          // 但必须有上限：父 signal 永久 aborted 时无上限重试会变成紧循环（实测饿死事件循环）。
          st.abortRetries = (st.abortRetries || 0) + 1;
          if (st.abortRetries < 2) st.pending ??= snapshot;
          debugLog("extract aborted", { retries: st.abortRetries });
          writeExtractState(readCfg(), {
            lastRunAt: new Date().toISOString(),
            lastOutcome: "aborted",
            // abort 前已完成的窗口/写入不能丢：状态要如实反映进度（复查 P3）。
            writes: runWrites,
            written: runWritten,
            consecutiveFailures: st.extractFailures || 0,
            lastError: "",
            lastSkipReason: "",
            lastSessionId: info.sessionId || "",
            lastCwd: info.cwd || "",
            droppedUnextracted: st.droppedUnextracted || 0,
            droppedThroughSeq: st.droppedThroughSeq || 0,
            lastWrites: runWriteInfo.slice(0, Math.max(4, readCfg().autoExtractMaxWrites)),
            lastLimit: "",
            ...backlogPatch(st, turn),
          });
          return;
        }
        st.extractFailures = (st.extractFailures || 0) + 1;
        debugLog("extract failed", `#${st.extractFailures}`, String(e?.message || e));
        // 未到毒丸阈值时保留快照：延迟后重试同一区间，而不是等新回合才带上。
        // 必须有退避：否则瞬时故障会在几毫秒内连打 3 次直接写毒丸、整段记忆被永久跳过。
        if (st.extractFailures < 3) {
          st.pending ??= snapshot;
          st.nextRetryAt = Date.now() + Math.min(30000, 5000 * 2 ** (st.extractFailures - 1));
        }
        // 连续失败到上限即丢弃这段：先把毒丸区间写进状态，才能解释「某段为什么被永久跳过」。
        const poison = st.extractFailures >= 3;
        if (poison) {
          // 只暂停自动重试，绝不推进游标/丢弃区间：15 秒内持续故障（429/限流/断网）
          // 很常见，把它当成「这段记忆永久跳过」代价太大。下一回合的 turn-stopping
          // 会重新切窗再试（失败计数归零），记忆最多延迟，不会丢。
          st.extractFailures = 0;
        }
        // 不再写游标：毒丸只是暂停，不是丢弃。
        writeExtractState(readCfg(), {
          lastRunAt: new Date().toISOString(),
          lastOutcome: "failed",
          // 失败前已完成的窗口/写入不能丢：与 abort 分支一样如实展示进度。
          writes: runWrites,
          written: runWritten,
          consecutiveFailures: poison ? 3 : st.extractFailures,
          lastError: String(e?.message || e).slice(0, 300),
          lastSkipReason: "",
          lastSessionId: info.sessionId || "",
          lastCwd: info.cwd || "",
          droppedUnextracted: st.droppedUnextracted || 0,
          droppedThroughSeq: st.droppedThroughSeq || 0,
          lastWrites: runWriteInfo.slice(0, Math.max(4, readCfg().autoExtractMaxWrites)),
          lastLimit: "",
          ...backlogPatch(st, turn),
          ...(poison
            ? {
                lastPoison: {
                  throughSeq: failThroughSeq || throughSeq,
                  error: String(e?.message || e).slice(0, 300),
                  at: new Date().toISOString(),
                },
              }
            : {}),
        });
      },
    )
    .finally(() => {
      st.extracting = false;
      activeExtractionAborts.delete(ac);
      if (st.extractAbort === ac) st.extractAbort = null;
      if (!st.pending || st.agent?.status !== "idle") return;
      // 退避重试：abort/失败后不能在同一 idle 里紧循环（实测可饿死事件循环）。
      const wait = Math.max(0, (st.nextRetryAt || 0) - Date.now());
      if (wait <= 0) {
        startPending(ctx, readCfg, st.agent, st);
        return;
      }
      if (st.retryTimer) return;
      st.retryTimer = setTimeout(() => {
        st.retryTimer = null;
        if (st.pending && st.agent?.status === "idle") startPending(ctx, readCfg, st.agent, st);
      }, wait);
      st.retryTimer.unref?.();
    });
}

// 监听所有会话事件，维护最近消息缓冲；turn-stopping 时决定是否抽取。
// 注意：turn-stopping 是"回合即将关闭"的串行钩子，必须尽快返回，所以这里只记录快照。
export function registerAutoExtract(ctx, readCfg) {
  if (typeof ctx.on !== "function") return;

  ctx.on("session/event", (session, event) => {
    try {
      const st = sessionLog(session);
      const type = String(event?.type || "");
      // 总开关关闭期间：不缓冲对话，游标直接越过。这样重开后不会把关闭期间的
      // 内容补抽成记忆。游标**每个事件都落盘**（不做 5s 节流）：5s 内重启/崩溃恢复
      // 也必须保证 seed 回填不到关闭期的对话，这是隐私承诺。
      const cNow = readCfg();
      const excludedNow = isPresetExcluded(cNow, presetOfSession(ctx, session));
      if (!cNow.enabled || excludedNow) {
        const seq = Number(event?.seq) || 0;
        if (type === "turn/start") {
          st.turn = Number(event.data?.turn) || st.turn;
          st.turnStartSeq = seq || st.turnStartSeq;
        }
        if (seq > st.cursorSeq) st.cursorSeq = seq;
        if (st.items.length) st.items = st.items.filter((x) => x.seq > st.cursorSeq);
        st.pending = null;
        if (excludedNow) st.extractAbort?.abort();
        if (seq > 0) {
          const sid = session?.header?.id ?? session?.header?.sessionId;
          const cursorMap = mergedCursorMap(cNow, sid, st.cursorSeq, session?.header?.createdAt);
          if (cursorMap) {
            writeExtractState(cNow, {
              cursorBySession: cursorMap,
              lastSkipReason: !cNow.enabled ? "disabled" : "preset-excluded",
              lastSkipAt: new Date().toISOString(),
              lastCwd: session?.header?.cwd || "",
              lastLimit: "",
              lastWrites: [],
            });
          }
        }
        return;
      }
      if (type === "turn/start") {
        st.turn = Number(event.data?.turn) || st.turn;
        st.turnStartSeq = Number(event.seq) || st.turnStartSeq;
        // 防止长会话里 per-turn 记录无限增长（游标之前的轮次已经不可能再抽取）。
        if (st.userScore.size > 50) {
          for (const k of st.userScore.keys()) if (k < st.turn - 20) st.userScore.delete(k);
          for (const k of st.memWrite) if (k < st.turn - 20) st.memWrite.delete(k);
        }
        if (st.toolNames.size > 200) st.toolNames.clear();
        return;
      }
      if (type === "user/message") {
        // 只把真人输入算进对话；agent.inject / 记忆提示等上下文不算。
        if (event.data?.source?.kind !== "user") return;
        const text = contentText(event.data?.content);
        if (!text) return;
        st.items.push({ seq: Number(event.seq) || 0, turn: st.turn, role: "user", text });
        st.userScore.set(st.turn, (st.userScore.get(st.turn) || 0) + proseScore(text));
        trimSessionLog(st, readCfg().autoExtractMaxMessages, readCfg().autoExtractMaxChars);
        return;
      }
      if (type === "assistant/message") {
        const text = contentText(event.data?.message?.content);
        if (!text) return;
        st.items.push({ seq: Number(event.seq) || 0, turn: Number(event.data?.turn) || st.turn, role: "assistant", text });
        trimSessionLog(st, readCfg().autoExtractMaxMessages, readCfg().autoExtractMaxChars);
        return;
      }
      if (type === "tool/call") {
        const turn = Number(event.data?.turn) || st.turn;
        const callId = String(event.data?.callId || "");
        const name = String(event.data?.name || "");
        if (callId) st.toolNames.set(callId, name);
        if (isMemoryWriteCall(name, event.data?.arguments, expandHome(readCfg().memoriesRoot), session.header?.cwd)) {
          st.memWrite.add(turn);
        }
        return;
      }
      if (type === "tool/result") {
        // 工具输出是环境事实（版本、路径、命令报错）的主要来源；不带它，抽取会漏掉一大类记忆。
        const msg = event.data?.message;
        const text = contentText(msg?.content);
        if (!text) return;
        const name = st.toolNames.get(String(msg?.toolCallId || "")) || "tool";
        st.items.push({
          seq: Number(event.seq) || 0,
          turn: Number(event.data?.turn) || st.turn,
          role: "tool",
          name,
          text: `[${name}] ${text}`.slice(0, 2000),
        });
        trimSessionLog(st, readCfg().autoExtractMaxMessages, readCfg().autoExtractMaxChars);
      }
    } catch {
      /* 会话事件观察失败不能影响主流程 */
    }
  });

  ctx.on("agent/turn-stopping", (payload) => {
    try {
      const c = readCfg();
      const agent = payload?.agent;
      const session = agent?.session;
      if (!session) return;
      const excludedNow = isPresetExcluded(c, presetOfAgent(ctx, agent));
      // 总开关关闭：不排抽取，把游标越过本回合末尾并**无条件落盘**（每回合一次，
      // 成本极低）；5s 内重启的 seed 也不会回填关闭期内容。
      // 被排除的预设同口径：跳过本回合并推进游标，解除排除后不补抽隔离期的对话。
      if (!c.enabled || excludedNow) {
        const st = sessionLog(session);
        const seq = Number(session.seq) || 0;
        if (seq > st.cursorSeq) st.cursorSeq = seq;
        if (st.items.length) st.items = st.items.filter((x) => x.seq > st.cursorSeq);
        st.pending = null;
        if (excludedNow) st.extractAbort?.abort();
        if (seq > 0) {
          const sid = session.header?.id ?? session.header?.sessionId;
          const cursorMap = mergedCursorMap(c, sid, st.cursorSeq, session.header?.createdAt);
          if (cursorMap) {
            writeExtractState(c, {
              cursorBySession: cursorMap,
              lastSkipReason: !c.enabled ? "disabled" : "preset-excluded",
              lastSkipAt: new Date().toISOString(),
              lastCwd: session.header?.cwd || "",
              lastLimit: "",
              lastWrites: [],
            });
          }
        }
        return;
      }
      // writeEnabled / autoExtract 关闭不是「总开关关闭」：保留旧语义（缓冲留着，
      // 重新打开后仍可抽取），不推进游标、不丢弃积压。
      if (!c.writeEnabled || !c.autoExtract) return;
      if (typeof agent.whenIdle !== "function" || typeof agent.runMaintenance !== "function") return;
      // 子代理不单独抽记忆，避免把委派过程写进项目记忆。
      if (session.header?.origin === "subagent" || (session.header?.delegationDepth || 0) > 0) return;
      // G2/P3：恢复的会话可能先发 turn-stopping 再发 live 事件——必须在这里创建 log，
      // 否则首个 turn-stopping 直接 return，seed 恢复永远不触发。
      const st = sessionLog(session);
      // 正在抽取时也要记录新快照（不要直接 return）：否则「抽取中又完成一轮」会永久漏抽。
      // 新快照覆盖之前的 pending，当前 run 结束后 finally 里会接着跑最新区间。
      // 没有 cwd 时不写：resolveWriteDir 会退回进程 cwd，可能把记忆写进错误项目。
      if (!session.header?.cwd) return;
      // G2：恢复的会话 seed 事件不会重放 session/event——首个回合关闭时补一次历史缓冲。
      seedLogFromHistory(st, session, c);
      const turn = Number(payload.turn) || st.turn;
      const turnItems = st.items.filter((x) => x.turn === turn);
      const turnLastSeq = turnItems.length
        ? Math.max(...turnItems.map((x) => x.seq))
        : st.turnStartSeq || st.cursorSeq;
      // 游标之前是否还有更早回合的未抽取积压。有积压时跳过本轮也不能把游标推过它们。
      const olderBacklog = st.items.some((x) => x.seq > st.cursorSeq && x.turn < turn);
      // 对齐 ZCode：本轮已直接写过记忆（Write/Edit/memory_*），或用户文本太短，
      // 本轮不抽取；没有更早积压时把游标推进到本回合末尾，避免下轮重复分析。
      const score = st.userScore.get(turn) || 0;
      const skipReason = st.memWrite.has(turn) ? "direct-write" : score < c.autoExtractMinUserWords ? "short-prose" : "";
      if (skipReason) {
        if (!olderBacklog) st.cursorSeq = Math.max(st.cursorSeq, turnLastSeq);
        // 游标推进也必须落盘：否则重启后这一轮会被 seed 重新分析（复查 P3）。
        const skipCursor = mergedCursorMap(
          c,
          session.header?.id ?? session.header?.sessionId,
          st.cursorSeq,
          session.header?.createdAt,
        );
        // 观测用：让 /memory status 能回答"为什么这轮没抽"。
        writeExtractState(c, {
          lastSkipReason: skipReason,
          lastSkipAt: new Date().toISOString(),
          lastCwd: session.header?.cwd || "",
          droppedUnextracted: st.droppedUnextracted || 0,
          droppedThroughSeq: st.droppedThroughSeq || 0,
          lastLimit: "",
          // 跳过可能把游标推过积压（同回合直写）：积压计数必须跟着游标清掉。
          ...backlogPatch(st, turn),
          lastWrites: [],
          ...(skipCursor ? { cursorBySession: skipCursor } : {}),
        });
        return;
      }
      if (typeof ctx.llm?.stream !== "function") return;
      const selection =
        c.autoExtractProvider && c.autoExtractModel
          ? { provider: c.autoExtractProvider, model: c.autoExtractModel }
          : agent.model?.current?.();
      if (!selection?.provider || !selection?.model) return;
      // 最小间隔（默认 5 分钟：把期间几个回合的对话合并成一次抽取）。跳过时不动游标，
      // 消息留到下次一起抽。两个例外：
      //   1. 失败重试不受约束——否则连续 3 次失败要跨 15 分钟才判毒丸（backlog-state 实测）；
      //   2. 积压已经够一整个抽取窗口时立即抽——否则会话缓冲迟早要裁「待抽内容」，
      //      而游标随后会越过被裁的消息 → 永久漏抽（审查实测 P0）。
      const backlog = backlogStats(st);
      const backlogBig = backlog.chars >= c.autoExtractMaxChars || backlog.count >= c.autoExtractMaxMessages;
      // 上一次「尝试」也算间隔起点：抽取被新消息 abort 时 lastExtractAt 不更新，否则快速
      // 连续对话里间隔永远不生效（每回合都抽）。
      const lastRun = Math.max(st.lastExtractAt || 0, st.lastAttemptAt || 0);
      if (!(st.extractFailures > 0) && !backlogBig && c.autoExtractMinIntervalMs > 0 && Date.now() - lastRun < c.autoExtractMinIntervalMs) {
        writeExtractState(c, {
          lastSkipReason: "interval",
          lastSkipAt: new Date().toISOString(),
          lastCwd: session.header?.cwd || "",
          droppedUnextracted: st.droppedUnextracted || 0,
          droppedThroughSeq: st.droppedThroughSeq || 0,
          lastLimit: "",
          ...backlogPatch(st, turn),
          lastWrites: [],
        });
        return;
      }

      // 从最早的未抽取消息开始取一窗：积压超过窗口时先抽旧的，游标只推进到实际送进模型的最后一条。
      // 窗口不在这里固化：pending 只记 turn，startPending 时按当时的 cursorSeq 重新切，
      // 否则「抽取中完成的新回合」重跑时会把已经抽过的消息再送一遍。
      const items = extractWindowFor(st, turn, c.autoExtractMaxMessages);
      if (!items.length) {
        if (!olderBacklog) {
          st.cursorSeq = Math.max(st.cursorSeq, turnLastSeq);
          const emptyCursor = mergedCursorMap(
            c,
            session.header?.id ?? session.header?.sessionId,
            st.cursorSeq,
            session.header?.createdAt,
          );
          if (emptyCursor) {
            writeExtractState(c, { cursorBySession: emptyCursor, lastLimit: "", ...backlogPatch(st, turn) });
          }
        }
        return;
      }
      const throughSeq = items[items.length - 1].seq;
      const info = {
        cwd: session.header?.cwd,
        sessionId: session.header?.id ?? session.header?.sessionId,
        createdAt: session.header?.createdAt,
        // 当前会话的 Agent 预设：抽取模型调用期间若被加入排除名单，applyExtraction 会拒绝落盘。
        preset: presetOfAgent(ctx, agent),
      };
      st.agent = agent;
      // 只记录待抽取快照；真正启动在 agent 进入 idle 的同步事件里。
      // 若在 turn-stopping 里 whenIdle().then(...)，headless 的 whenIdle 会先 resolve 并退出，
      // maintenance 还没启动就被终止（2026-12-05 实测 finish=aborted，正文为空）。
      st.pending = { turn, selection, info, throughSeq };
      // 新回合到达：清掉上一段的退避/abort 计数，允许立即重试。
      st.abortRetries = 0;
      st.nextRetryAt = 0;
      if (agent.status === "idle") startPending(ctx, readCfg, agent, st);
    } catch {
      /* 调度失败不能影响回合关闭 */
    }
  });

  // idle 是同步事件：在这里启动 maintenance，headless 的 whenIdle() 才会等抽取完成。
  ctx.on("agent/status", ({ agent, status }) => {
    if (status !== "idle" || !agent?.session) return;
    const st = sessionLogs.get(agent.session);
    if (st) startPending(ctx, readCfg, agent, st);
  });

  // 用户发新消息时让路：不要为了抽取把下一轮输入卡在 inbox 里。
  ctx.on("agent/inbox/inserted", ({ agent, message }) => {
    if (message?.source?.kind !== "user") return;
    const st = agent?.session ? sessionLogs.get(agent.session) : null;
    if (!st) return;
    // 让路：abort 进行中的抽取，但保留 pending 快照（不要置空）。
    // abort 不推进游标，finally 里会在下一次 idle 重跑同一区间；之前直接清空会把
    // 这次排队机会整个丢掉——用户此后再无新回合时，这一轮就永远不被抽取。
    st.extractAbort?.abort();
  });
}
