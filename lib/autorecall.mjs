// autorecall.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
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
import { debugLog, isSubagentSession, pathKey, readScopes } from "./base.mjs";
import { activeRecallAborts, autoRecallStats, recallIdleCleanups } from "./state.mjs";
import { collect, foldMirrorCopies, pick } from "./memory.mjs";
import { rootTag } from "./write.mjs";
import { readSettingsState } from "./settings-state.mjs";
import { isPresetExcluded, presetOfAgent, presetOfSession } from "./preset-gate.mjs";
import { contentText, jsonObjectOf, streamLlmText } from "./extract.mjs";

// ===================== 自动召回（对齐 ZCode 的 semantic recall） =====================
// ZCode 在每次真实用户输入后跑一个选择器：把记忆清单（文件名 + description）给模型，
// 最多挑 5 条明确相关的文件，把正文作为一条 user 消息插到下一步的 inbox 里。
// 关键差异：它不靠模型自己想起来调 memory_recall，也不把全部正文塞进上下文。
// 本实现用 runtime-context/form=recall 消息（DSH 已声明该 source 形状）走 next-step
// inbox；选择失败时退回插件本地的关键词打分，保证没有模型路由也能工作。
// 上限随 autoRecallMaxFiles 走：写死 5 会让调大配额的用户仍然只拿到 5 条。
export function recallSelectorSystem(maxFiles) {
  const cap = Math.max(1, Math.min(50, Number(maxFiles) || 5));
  return [
  "You are selecting memories that will be useful to the coding agent as it processes a user's query.",
  "The first message lists the available memory files. Each line starts with a number (#12), followed by type, scope-qualified path, age and description.",
  `Return a JSON object {"selected":[<number>, ...]} with the numbers of memories that are clearly useful for the query (up to ${cap}).`,
  "Use the leading #number of the line, not the path: if line #7 matches, return 7.",
  "Only include memories you are certain will be helpful based on the name and description. If unsure, leave it out.",
  "Be especially conservative with [user] and [project] overview memories: match on what the query IS ABOUT, not on surface keyword overlap.",
  "Do not select memories that were already recalled earlier in this conversation.",
  "Output JSON only, no prose.",
  ].join("\n");
}

export const RECALL_INSTRUCTION =
  "Retrieved for possible relevance — use only if it actually applies to what the user asked.";

// 清单行：ZCode 的 zCe 形状，但文件名换成**跨 scope/跨根唯一**的 key：
// `main:<scope>:<rel>` / `ext-<根短标识>:<scope>:<rel>`。项目库与 global、DSH 根与
// ZCode 根出现同名 `foo.md` 时，选择器返回的 key 不会串到另一条。
export function recallKeyOf(it) {
  const scope = String(it.scope || "project");
  if (it.external === true) return `ext-${rootTag(String(it.root || ""))}:${scope}:${it.rel}`;
  return `main:${scope}:${it.rel}`;
}

export function recallManifestLine(it, index) {
  // 行号放最前面：选择器只需回收 `#n` 里的数字，输出与路径深度、条目数无关
  //（v1.4.2 起主格式；旧版让模型抄 identifier，长路径/多条目下容易超预算或被截断）。
  const tag = Number(index) > 0 ? `#${Number(index)} ` : "";
  const type = it.type ? `[${it.type}] ` : "";
  let when = "";
  try {
    when = new Date(Number(it.mtimeMs) || Date.now()).toISOString();
  } catch {
    when = "";
  }
  // description 截 160：对齐「索引行约 200 字符」的口径，也把清单体积压下来。
  const desc = it.description ? `: ${String(it.description).replace(/\s+/g, " ").slice(0, 160)}` : "";
  return `- ${tag}${type}${recallKeyOf(it)} (${when})${desc}`;
}

// 按整行裁到 cap 字符；首行本身超限时按字符硬切（不切半个代理对）。
export function cutRecallBody(body, cap) {
  const s = String(body || "").replace(/\r\n/g, "\n").trim();
  if (!(cap > 0) || s.length <= cap) return { text: s, truncated: false };
  const lines = s.split("\n");
  const out = [];
  let n = 0;
  for (const line of lines) {
    const add = (out.length ? 1 : 0) + line.length;
    if (n + add > cap) break;
    out.push(line);
    n += add;
  }
  let text = out.join("\n");
  if (!text) {
    let cut = s.slice(0, Math.max(0, cap));
    const code = cut.charCodeAt(cut.length - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut = cut.slice(0, -1);
    text = cut;
  }
  return { text, truncated: text.length < s.length };
}

// 与 ZCode 的 memoryHeader 一致：旧记忆提醒「是当时观察，不是当前事实」。
export function recallHeader(it, nowMs) {
  const days = Math.max(0, Math.floor((nowMs - (Number(it.mtimeMs) || nowMs)) / 86400000));
  return days <= 1
    ? `Memory: ${it.rel}:`
    : `This memory is ${days} days old. Memories are point-in-time observations, not live state — ` +
        `claims about code behavior or file:line citations may be outdated. Verify against current code before asserting as fact.\n\n` +
        `Memory: ${it.rel}:`;
}

// 组装注入文本，按剩余预算逐条取舍。返回实际消费的条目（写回 recalled/chars 用）。
export function buildRecallText(picked, nowMs, budget, perFileCap) {
  const unlimited = !(budget > 0);
  let remaining = unlimited ? Infinity : budget;
  const entries = [];
  const used = [];
  for (const it of picked) {
    if (!unlimited && remaining <= 80) break;
    const cap = Number(perFileCap) > 0 ? Math.min(perFileCap, unlimited ? perFileCap : remaining) : perFileCap;
    const { text, truncated } = cutRecallBody(it.body, cap);
    if (!text) continue;
    const suffix = truncated
      ? `\n\n> This memory file was truncated (${cap} characters). Use memory_read to view the complete file at: ${it.file}`
      : "";
    const block = `${entries.length === 0 ? `${RECALL_INSTRUCTION}\n\n` : ""}${recallHeader(it, nowMs)}\n${text}${suffix}`;
    if (!unlimited && block.length > remaining) {
      if (entries.length === 0) continue; // 第一条都放不下：宁可本轮不注入
      break;
    }
    entries.push(block);
    used.push({ it, text: block });
    if (!unlimited) remaining -= block.length;
  }
  return { text: entries.join("\n\n"), used };
}

// 选择器回答解析：首选 {"selected":[3,17]}（清单行号），兼容旧格式
// {"selected_memories":["<key>"]}（存量测试/模型自行改回字符串时仍能解析）。
// 返回 { ok, tokens }：ok=true 表示拿到了完整 JSON（空数组也算明确回答「都不要」）；
// ok=false 时 tokens 是从**截断**正文里抢救出的完整元素，可能为空。
export function recallSelectionOf(raw) {
  const parsed = jsonObjectOf(raw);
  if (parsed) {
    // 容忍模型把单个值写成标量；两个键同时出现时优先非空的（空数组 = 明确「都不要」，
    // 但另一键里有内容说明它确实选了，不能因为键序把选择吞掉）。
    const asList = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? null : [v]);
    const a = asList(parsed.selected);
    const b = asList(parsed.selected_memories);
    const list = a && a.length ? a : b && b.length ? b : a || b;
    return list ? { ok: true, tokens: list } : { ok: false, tokens: [] };
  }
  const s = String(raw || "");
  const at = s.search(/"(?:selected|selected_memories)"\s*:\s*\[/);
  if (at < 0) return { ok: false, tokens: [] };
  // 逐字符扫描，区分「字符串内」与「数组结构」：
  // - 字符串里的 `]` 不能当成数组闭合（否则 `{"selected_memories":["build2],` 会捞出错的名字）；
  // - 数字必须被逗号/右括号/空白完整收尾，截断在数字中间不采信；
  // - 字符串必须闭合成对，截断在字符串中间不采信。
  const tokens = [];
  let inStr = false;
  let esc = false;
  let buf = "";
  for (let i = s.indexOf("[", at) + 1; i > 0 && i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') {
        inStr = false;
        tokens.push(buf);
        buf = "";
      } else buf += ch;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      buf = "";
      continue;
    }
    if (ch === "]") break;
    if (ch === "," || /\s/.test(ch)) continue;
    if (/[-0-9]/.test(ch)) {
      let j = i;
      let num = "";
      while (j < s.length && /[-0-9]/.test(s[j])) num += s[j++];
      // 末尾没有分隔符 = 数字可能被截断（"1" 原本可能是 17），宁可不采信。
      if (/^-?\d+$/.test(num) && j < s.length && /[,\]\s]/.test(s[j])) tokens.push(Number(num));
      i = j - 1;
      continue;
    }
    break; // 非预期字符：停止，绝不猜
  }
  return { ok: false, tokens };
}

// token → 条目：整数按清单行号（1-based），字符串按唯一键优先、裸名仅在无冲突时兜底。
// 裸名冲突的键直接删掉：宁可少注入一条，也不能把 global/ZCode 库里的同名文件当成项目记忆。
export function recallPicker(items, c) {
  const byKey = new Map();
  const ambiguous = new Set();
  const add = (rawKey, it) => {
    const key = String(rawKey || "").trim().toLowerCase();
    if (!key) return;
    const prev = byKey.get(key);
    if (prev && prev.file !== it.file) {
      ambiguous.add(key);
      byKey.delete(key);
      return;
    }
    if (!ambiguous.has(key)) byKey.set(key, it);
  };
  for (const it of items) {
    add(recallKeyOf(it), it);
    add(`${it.scope}:${it.rel}`, it);
    add(it.rel, it);
    add(it.name, it);
    add(`${it.name}.md`, it);
    add(basename(String(it.rel || "")), it);
  }
  return (tokens) => {
    const out = [];
    const seen = new Set();
    for (const token of tokens) {
      let it;
      if (typeof token === "number") {
        it = Number.isInteger(token) && token >= 1 && token <= items.length ? items[token - 1] : undefined;
      } else {
        // 字符串一律先按名字/键解析：纯数字的字符串可能是**文件名**（`2024.md`），
        // 不能直接当行号；只有查不到时才退回「#n 被模型写成字符串」的容忍路径。
        const raw = String(token ?? "").trim().replace(/^\.\//, "");
        it = byKey.get(raw.toLowerCase());
        if (!it && /^#?\d+$/.test(raw)) {
          const n = Number(raw.replace("#", ""));
          it = n >= 1 && n <= items.length ? items[n - 1] : undefined;
        }
      }
      if (!it || seen.has(it.file)) continue;
      seen.add(it.file);
      out.push(it);
      if (out.length >= c.autoRecallMaxFiles) break;
    }
    return out;
  };
}

// 序号回答约 10–30 token；800 是给思考型模型留的余量（预算与 reasoning 共用）。
export const RECALL_SELECTOR_MAX_TOKENS = 800;
export const RECALL_QUERY_MAX_CHARS = 2000;

export async function pickRecallWithLlm(ctx, c, selection, items, query, signal, manifestText) {
  // 清单只渲染一次：runRecall 里为预算算过行，再在这里重排会形成「两处渲染 + 位置型编号」
  // 的结构性耦合，任一侧加过滤就会错位。
  const manifest = typeof manifestText === "string" ? manifestText : items.map((it, i) => recallManifestLine(it, i + 1)).join("\n");
  const pick = recallPicker(items, c);
  // 超长输入（整段粘贴）不进选择器：清单已经很长，query 没必要整段外发/计费。
  const askQuery = String(query || "").slice(0, RECALL_QUERY_MAX_CHARS);
  // 两次尝试共享一个总时限：重试不能把 autoRecallTimeoutMs 变成 2 倍。
  const totalMs = Math.max(1000, Number(c.autoRecallTimeoutMs) || 20000);
  const startedAt = Date.now();
  const ask = (maxTokens) => {
    const left = totalMs - (Date.now() - startedAt);
    if (left < 500) throw new Error("recall selector deadline exceeded");
    return streamLlmText(
      ctx,
      {
        provider: selection.provider,
        model: selection.model,
        system: recallSelectorSystem(c.autoRecallMaxFiles),
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Available memories:\n${manifest}\n\nSelect memories relevant to:\n${askQuery}`,
              },
            ],
          },
        ],
        maxTokens,
        temperature: 0,
      },
      left,
      signal,
    );
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw = "";
    try {
      raw = await ask(RECALL_SELECTOR_MAX_TOKENS * (attempt + 1));
    } catch (error) {
      if (signal?.aborted) throw error;
      // 只有 max-tokens（预算被 reasoning/啰嗦吃光）才值得抢救与重试；
      // aborted/error 的 partial 只是失败调用的残片，采信它等于把失败当成功。
      const tooLong = /max-tokens/.test(String(error?.message || ""));
      if (!tooLong) throw error;
      const partial = recallSelectionOf(error?.partial || "");
      if (partial.tokens.length) {
        debugLog("auto recall selector salvaged on error", { tokens: partial.tokens.length });
        return pick(partial.tokens);
      }
      // partial 是完整的空数组也不当「明确都不要」：这次调用本身失败了。
      if (attempt === 1) throw error;
      debugLog("auto recall selector retry", { maxTokens: RECALL_SELECTOR_MAX_TOKENS * 2 });
      continue;
    }
    const parsed = recallSelectionOf(raw);
    if (parsed.ok) return pick(parsed.tokens); // 空数组 = 模型明确说「都不相关」
    if (parsed.tokens.length) {
      debugLog("auto recall selector salvaged", { tokens: parsed.tokens.length });
      return pick(parsed.tokens);
    }
    // 输出不是 JSON：换更大预算也不会变，抛出去让调用方走关键词兜底。
    throw new Error("recall selector returned no JSON");
  }
  return [];
}

export function pickRecallByKeywords(c, items, query) {
  try {
    return pick(query, items, c.autoRecallMaxFiles, { minScore: 0, minRatio: c.minMatchRatio })
      .filter((x) => (Number(x.score) || 0) > 0)
      .map((x) => x.it);
  } catch {
    return [];
  }
}

export function registerAutoRecall(ctx, readCfg) {
  if (typeof ctx.on !== "function") return;
  // 每会话召回状态：已注入过的文件（不重复注入）、累计字符预算、在途选择器、待清理消息。
  // Map 上限 16 会话：召回状态很小，但不能随长进程无限增长。
  const states = new Map();
  const stateOf = (sid) => {
    let st = states.get(sid);
    if (st) {
      // 命中即移到队尾（LRU）：否则 FIFO 会先淘汰长期活跃的会话，连带丢掉 pendingIds
      //（撤回能力）与 recalled/chars（重复注入、绕过预算）。
      states.delete(sid);
      states.set(sid, st);
      return st;
    }
    st = {
      turn: 0,
      recalled: new Set(),
      chars: 0,
      inflight: null,
      pendingIds: new Map(), // id → 该消息注入的 pathKey[]，撤回时可回滚 recalled
      items: null,
      itemsAt: 0,
      itemsKey: "",
      gen: undefined,
    };
    states.set(sid, st);
    while (states.size > 16) {
      // 优先淘汰既没有在途选择器、也没有待撤回消息的；
      // 全是活跃的才退化成最旧淘汰（不能无限增长）。
      let victim;
      for (const [key, s] of states) {
        if (key === sid) continue;
        if (!s.inflight && s.pendingIds.size === 0) {
          victim = key;
          break;
        }
      }
      if (victim === undefined) {
        for (const key of states.keys()) {
          if (key !== sid) {
            victim = key;
            break;
          }
        }
      }
      if (victim === undefined) break;
      states.delete(victim);
    }
    return st;
  };
  const agentsOf = () => {
    try {
      return typeof ctx.get === "function" ? ctx.get("agents") : ctx.agents;
    } catch {
      return undefined;
    }
  };
  const sidOf = (session) => String(session?.header?.id ?? session?.header?.sessionId ?? "");

  const inject = (agent, st, text, files) => {
    if (typeof agent?.inbox?.prepend !== "function") return false;
    // 与 createUserMessage 一样冻结：inbox/session 之后会把它当不可变消息保存。
    const block = Object.freeze({ type: "text", text });
    const content = Object.freeze([block]);
    const message = Object.freeze({
      id: randomUUID(),
      role: "user",
      content,
      // DSH 的 MessageSourceMap 声明了 runtime-context + form=recall：作为上下文提醒
      // 呈现，不会被当成真人输入（自动抽取只看 source.kind === "user"）。
      source: Object.freeze({ kind: "runtime-context", form: "recall" }),
    });
    agent.inbox.prepend("next-step", message);
    // 记下 chars：撤回时要连预算一起回滚，否则「注入-撤回」反复几次就把会话预算耗光，
    // 而模型一个字都没看到。
    st.pendingIds.set(message.id, { files: Array.isArray(files) ? files : [], chars: String(text || "").length });
    return true;
  };

  // 撤回一条未领取的召回：把文件放回 recalled、预算退回。
  const undoPending = (st, entry) => {
    for (const f of entry?.files || []) st.recalled.delete(f);
    const n = Number(entry?.chars) || 0;
    if (n > 0) st.chars = Math.max(0, st.chars - n);
  };

  // 关掉召回时：撤掉已排队但未被领取的消息，并把它们从 recalled 里放回去
  //（模型没看到 ≠ 已召回；否则这些文件在本会话里永远不会再被召回）。
  const dropPendingFor = (sid, st) => {
    if (!st.pendingIds.size) return;
    const agent = agentFor(sid);
    const canRemove = typeof agent?.inbox?.remove === "function";
    if (canRemove) {
      for (const [id, entry] of st.pendingIds) {
        try {
          agent.inbox.remove(id);
          undoPending(st, entry);
        } catch {
          /* 删不掉就保留 recalled/预算，避免下一轮重复注入 */
        }
      }
    }
    st.pendingIds.clear();
  };
  const dropPending = () => {
    for (const [sid, st] of states) dropPendingFor(sid, st);
  };
  recallIdleCleanups.add(dropPending);

  const agentFor = (sid) => {
    const svc = agentsOf();
    if (typeof svc?.get === "function") return svc.get(sid);
    // 老版本/测试桩只有 list()：按 session id 找，不依赖 get 是否存在。
    if (typeof svc?.list === "function") return (svc.list() || []).find((a) => sidOf(a?.session) === sid);
    return undefined;
  };

  const runRecall = (session, agent, query, turn, st) => {
    const c = readCfg();
    if (!c.enabled || !c.autoRecall) return;
    if (isSubagentSession(session)) return;
    // 被排除的预设：不扫描记忆、不调选择器、不向 inbox 注入。
    if (isPresetExcluded(c, presetOfSession(ctx, session, agent))) return;
    // 剩余空间不足 80 字符时 buildRecallText 必然 break：这里提前退出，
    // 否则每个输入都会付费调一次选择器却永远注入不了（预算死区）。
    if (c.autoRecallTotalChars > 0 && st.chars >= c.autoRecallTotalChars - 80) return;
    // 清单缓存 60s：collect() 会读所有记忆正文；同一会话连续对话里没必要每轮重扫。
    // key 用**解析后的实际目录**（含 external 根、fallback、ancestor 结果），而不是原始配置字段：
    // 热更 config 里的 cwd/identity/injectProject 等都会改变真实读取范围，必须让缓存失效。
    let scopeKey;
    try {
      scopeKey = readScopes(c, session?.header?.cwd)
        .map((s) => `${s.scope}:${pathKey(s.dir)}`)
        .join("|");
    } catch {
      scopeKey = `${session?.header?.cwd || ""}|${(c.extraReadRoots || []).map((x) => x.root).join("~")}`;
    }
    const nowMs = Date.now();
    if (!st.items || st.itemsKey !== scopeKey || nowMs - st.itemsAt > 60000) {
      st.items = collect(c.memoriesRoot, session?.header?.cwd, c).filter((it) => it.body || it.description);
      st.itemsAt = nowMs;
      st.itemsKey = scopeKey;
    }
    // 跨根镜像折叠：与 memory_recall 共用 foldMirrorCopies（无序、可写副本优先），
    // 避免同一事实注入两遍，也不依赖 readScopes() 的目录顺序。
    const items = foldMirrorCopies(st.items);
    const fresh = items.filter((it) => !st.recalled.has(pathKey(it.file)));
    if (!fresh.length) return;
    // 清单：mtime 倒序，最多 200 条，并受 autoRecallManifestChars 字符预算约束。
    // 预算耗尽后更老的条目不再交给选择器（关键词兜底也只用这份清单）。
    const sorted = [...fresh].sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0));
    const manifestCap = c.autoRecallManifestChars > 0 ? c.autoRecallManifestChars : 0;
    const manifestItems = [];
    const manifestLines = [];
    let manifestUsed = 0;
    for (const it of sorted) {
      if (manifestItems.length >= 200) break;
      const line = recallManifestLine(it, manifestItems.length + 1);
      if (manifestCap && manifestUsed + line.length + 1 > manifestCap) break;
      manifestItems.push(it);
      manifestLines.push(line);
      manifestUsed += line.length + 1;
    }
    if (!manifestItems.length) {
      // 预算小到一行都装不下（例如误把 manifestChars 调到 100）：至少保留最新一条，
      // 否则选择器和关键词兜底都看不到任何条目，等于把功能静默关死。
      const line = recallManifestLine(sorted[0], 1);
      manifestItems.push(sorted[0]);
      manifestLines.push(line);
      debugLog("auto recall manifest cap too small", { cap: manifestCap, line: line.length });
    }
    const manifestText = manifestLines.join("\n");
    const selection =
      c.autoRecallProvider && c.autoRecallModel
        ? { provider: c.autoRecallProvider, model: c.autoRecallModel }
        : c.autoExtractProvider && c.autoExtractModel
          ? { provider: c.autoExtractProvider, model: c.autoExtractModel }
          : agent?.model?.current?.();
    const ac = new AbortController();
    st.inflight = ac;
    activeRecallAborts.add(ac);
    void (async () => {
      let picked = [];
      try {
        // keyword 模式完全跳过模型：本地打分是毫秒级，能赶上「单步就回答」的回合，
        // 代价是只认字面/同义词命中，不做语义选择。默认 auto 保持 ZCode 的选择器精度。
        const keywordOnly = c.autoRecallSelector === "keyword";
        if (!keywordOnly && selection?.provider && selection?.model && typeof ctx.llm?.stream === "function") {
          try {
            picked = await pickRecallWithLlm(ctx, c, selection, manifestItems, query, ac.signal, manifestText);
          } catch (error) {
            debugLog("auto recall selector failed", String(error?.message || error));
            autoRecallStats.selectorFailed++;
            if (ac.signal.aborted) return;
            // 选择器坏了不能连关键词兜底一起丢：本地打分零成本，至少还能召回。
            autoRecallStats.keywordHits++;
            picked = pickRecallByKeywords(c, manifestItems, query);
          }
        } else {
          autoRecallStats.keywordHits++;
          picked = pickRecallByKeywords(c, manifestItems, query);
        }
        if (ac.signal.aborted) return;
        picked = picked.filter((it) => !st.recalled.has(pathKey(it.file)));
        if (!picked.length) return;
        // 注入前复查：开关可能在这几秒内被关掉；回合可能已经结束/换轮。
        const live = readCfg();
        if (!live.enabled || !live.autoRecall) return;
        // readCfg 的跨进程刷新有 1s 节流；注入是唯一会写进上下文的地方，这里直读一次
        // 设置文件，另一进程刚关掉时不至于再审进一条召回。
        try {
          const disk = readSettingsState(live);
          if (disk.error || disk.enabled === false || disk.autoRecall === false) return;
          // 另一进程刚把本预设加入排除名单：直读的状态也参与注入前复查。
          if (isPresetExcluded({ excludedAgentPresets: disk.excludedAgentPresets }, presetOfSession(ctx, session, agent))) return;
        } catch {
          /* 读不了就按进程内状态走 */
        }
        if (st.inflight !== ac) return;
        if (st.turn !== turn) return;
        const liveAgent = agentFor(sidOf(session));
        if (!liveAgent || (agent && liveAgent !== agent)) return;
        if (isPresetExcluded(live, presetOfAgent(ctx, liveAgent))) return;
        if (String(liveAgent.status ?? "").toLowerCase() === "idle") return;
        const budget = live.autoRecallTotalChars > 0 ? live.autoRecallTotalChars - st.chars : 0;
        const { text, used } = buildRecallText(picked, Date.now(), budget, live.autoRecallPerFileChars);
        if (!text || !used.length) return;
        const files = used.map(({ it }) => pathKey(it.file));
        if (!inject(liveAgent, st, text, files)) return;
        for (const f of files) st.recalled.add(f);
        st.chars += text.length;
        autoRecallStats.injected++;
        autoRecallStats.files += used.length;
        autoRecallStats.lastInjectedAt = Date.now();
        debugLog("auto recall injected", { files: used.map((x) => x.it.rel), chars: text.length });
      } finally {
        if (st.inflight === ac) st.inflight = null;
        activeRecallAborts.delete(ac);
      }
    })().catch((error) => {
      // 注入阶段任何抛错（inbox 已关闭、agent 被 dispose、宿主 agents.get 抛错）都不能
      // 变成 unhandled rejection：Node 直接退出、Electron 主进程会留一条拒绝。
      debugLog("auto recall failed", String(error?.message || error));
    });
  };

  ctx.on("session/event", (session, event) => {
    try {
      const type = String(event?.type || "");
      const sid = sidOf(session);
      if (!sid) return;
      // 子代理会话不召回，也不该占用 16 个状态槽（否则会把活跃主会话挤出去）。
      if (isSubagentSession(session)) return;
      // 被排除的预设同样不占状态槽；若设置刚改过，立即中止在途召回并撤回
      // 已排队但未被领取的召回消息（否则模型下一步仍可能读到已注入的记忆）。
      // 只在真正可能触发召回的 turn/start、user/message 上读配置，避免每个流事件都 normCfg。
      if (type === "turn/start" || type === "user/message") {
        const cNow = readCfg();
        if (isPresetExcluded(cNow, presetOfSession(ctx, session))) {
          const old = states.get(sid);
          if (old) {
            if (old.inflight) {
              try {
                old.inflight.abort();
              } catch {
                /* noop */
              }
              old.inflight = null;
            }
            dropPendingFor(sid, old);
          }
          return;
        }
      }
      const st = stateOf(sid);
      // compaction 会换 contentGeneration：旧召回正文已被摘要遮蔽，允许重新召回；
      // 字符预算不重置（成本保护优先，宁可少召回也不再重复烧一轮）。
      const gen = Number(session?.surface?.contentGeneration) || 0;
      if (st.gen !== undefined && st.gen !== gen) st.recalled.clear();
      st.gen = gen;
      if (type === "turn/start") {
        const t = Number(event.data?.turn);
        if (Number.isFinite(t)) st.turn = t;
        return;
      }
      if (type !== "user/message") return;
      // 只认真人输入：注入的 runtime-context（本插件自己的召回）、工具结果等一律跳过。
      if (event.data?.source?.kind !== "user") return;
      const text = contentText(event.data?.content).trim();
      if (!text) return;
      const c = readCfg();
      if (!c.enabled || !c.autoRecall) return;
      if (text.length < (c.autoRecallMinChars || 2)) return;
      if (text.startsWith("/")) return; // 斜杠命令不是查询
      if (text.startsWith("<system-reminder")) return;
      const t = Number(event.data?.turn);
      if (Number.isFinite(t)) st.turn = t;
      const turn = st.turn;
      const agent = agentFor(sid);
      if (!agent) return;
      // 最新输入优先：上一轮选择器还没完成时直接丢弃（纯读，abort 无副作用）。
      if (st.inflight) {
        try {
          st.inflight.abort();
        } catch {
          /* noop */
        }
        st.inflight = null;
      }
      // 到这里才算「本回合真的跑过召回流程」：短输入/斜杠命令/关闭状态都不计入，
      // 否则注入率分母会被无关输入撑大。
      autoRecallStats.turns++;
      runRecall(session, agent, text, turn, st);
    } catch {
      /* 召回失败不能影响主流程 */
    }
  });

  // 回合结束：选择器还没回来的直接放弃；已经注入但没被领取的召回消息从 inbox 撤掉，
  // 避免被下一轮当成上下文（ZCode 只在同一轮生效）。
  ctx.on("agent/turn-stopping", ({ agent }) => {
    try {
      const sid = sidOf(agent?.session);
      const st = sid ? states.get(sid) : null;
      if (!st) return;
      if (st.inflight) {
        st.inflight.abort();
        st.inflight = null;
      }
      if (st.pendingIds.size && typeof agent?.inbox?.remove === "function") {
        for (const [id, entry] of st.pendingIds) {
          try {
            agent.inbox.remove(id);
            // 撤回成功 = 模型从未看到这条召回：文件放回 recalled、预算退回。
            undoPending(st, entry);
          } catch {
            /* 删不掉就保留 recalled/预算，避免下一轮重复注入 */
          }
        }
        st.pendingIds.clear();
      }
    } catch {
      /* noop */
    }
  });

  ctx.on("agent/inbox/claimed", ({ message }) => {
    if (!message?.id) return;
    for (const st of states.values()) st.pendingIds.delete(message.id);
  });
}
