// preset-gate.mjs — Agent 预设级记忆隔离（不读、不写）。零依赖。
//
// 排除名单由设置页写入 <memoriesRoot>/_settings.json 的 excludedAgentPresets。
// 身份优先取宿主注册表的实时组合（composedPreset）/ 会话记录（presetForSession），
// 再回退到 session.header.agentPreset 与日志里的 agent-preset/selected。DSH 0.3.0
// 的真实会话首行 header 带 agentPreset；注册表路径让还没有 header 字段的会话也能判定。

export const EXCLUDED_AGENT_PRESETS_MAX = 200;
export const EXCLUDED_AGENT_PRESET_ID_MAX_CHARS = 200;

// 宿主 0.3.x 的 agentPresets 注册表在预设组隔离域里：插件根 ctx.get('agentPresets')
// 在真机上可能取不到，必须由 apply 通过可选 ctx.inject(['agentPresets'], ...) 捕获后
// 绑定到这里。保留 ctx.get / ctx.agentPresets 作为旧宿主与单元测试的回退。
const boundRegistries = new WeakMap();
export function bindPresetRegistry(ctx, getter) {
  if (ctx && typeof getter === "function") boundRegistries.set(ctx, getter);
}
function registryOf(ctx) {
  try {
    const getter = boundRegistries.get(ctx);
    if (getter) {
      const reg = getter();
      if (reg) return reg;
    }
  } catch {
    /* 绑定的 getter 失败时继续回退 */
  }
  try {
    return typeof ctx?.get === "function" ? ctx.get("agentPresets") : ctx?.agentPresets;
  } catch {
    return undefined;
  }
}

// 严格校验（读状态文件与 HTTP POST 共用）：非法项不能静默丢弃，否则被写错的
// 预设 ID 会悄悄变成「不排除」。合法项 trim、去重并保序。
export function validateExcludedAgentPresets(value) {
  if (!Array.isArray(value)) return { ok: false, reason: "excludedAgentPresets 必须是字符串数组" };
  if (value.length > EXCLUDED_AGENT_PRESETS_MAX) {
    return { ok: false, reason: `excludedAgentPresets 最多 ${EXCLUDED_AGENT_PRESETS_MAX} 项` };
  }
  const out = [];
  const seen = new Set();
  for (const raw of value) {
    if (typeof raw !== "string") return { ok: false, reason: "excludedAgentPresets 只能包含字符串" };
    const id = raw.trim();
    if (!id) return { ok: false, reason: "excludedAgentPresets 不能包含空预设 ID" };
    if (id.length > EXCLUDED_AGENT_PRESET_ID_MAX_CHARS) {
      return { ok: false, reason: `预设 ID 最长 ${EXCLUDED_AGENT_PRESET_ID_MAX_CHARS} 字符` };
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return { ok: true, value: out };
}

export function isPresetExcluded(cfg, preset) {
  const id = String(preset ?? "").trim();
  if (!id) return false;
  return Array.isArray(cfg?.excludedAgentPresets) && cfg.excludedAgentPresets.includes(id);
}

// 同步解析一个会话/Agent 的预设 ID；取不到返回 ""（不会被误判为排除）。
export function presetOfSession(ctx, session, agent) {
  try {
    const reg = registryOf(ctx);
    if (agent?.ctx && reg && typeof reg.composedPreset === "function") {
      const composed = reg.composedPreset(agent.ctx);
      if (typeof composed === "string" && composed.trim() !== "") return composed.trim();
    }
    if (reg && typeof reg.presetForSession === "function") {
      const recorded = reg.presetForSession(session);
      if (typeof recorded === "string" && recorded.trim() !== "") return recorded.trim();
    }
  } catch {
    /* 注册表不可用/未挂载：回退到 header 与日志。 */
  }
  try {
    const headerPreset = session?.header?.agentPreset;
    if (typeof headerPreset === "string" && headerPreset.trim() !== "") return headerPreset.trim();
  } catch {
    /* ignore */
  }
  try {
    const events = typeof session?.snapshotEvents === "function" ? session.snapshotEvents() : undefined;
    if (Array.isArray(events)) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const e = events[i];
        if (e?.type === "agent-preset/selected" && typeof e.data?.agentPreset === "string") {
          const id = e.data.agentPreset.trim();
          if (id) return id;
        }
      }
    }
  } catch {
    /* ignore */
  }
  return "";
}

export function presetOfAgent(ctx, agent) {
  return presetOfSession(ctx, agent?.session, agent);
}

// 统一拒绝文案：工具/命令/守卫/自动流程共用，便于测试辨认命中的是预设闸门。
export function excludedPresetReason(cfg, preset) {
  if (!isPresetExcluded(cfg, preset)) return "";
  return `当前 Agent 预设「${preset}」已被设置为不读取和写入记忆，已拒绝。`;
}

export function memoryAccessDenied(cfg, ctx, agent) {
  const preset = presetOfAgent(ctx, agent);
  return excludedPresetReason(cfg, preset);
}

export function sessionMemoryAccessDenied(cfg, ctx, session) {
  const preset = presetOfSession(ctx, session);
  return excludedPresetReason(cfg, preset);
}

// 设置页用：从宿主 agentPresets 注册表读取当前可用预设（id / 显示名 / 说明 / 是否损坏）。
// 注册表缺失、list() 抛错或超时都返回 []，不能拖垮设置页的其他开关。
export async function listAgentPresets(ctx, timeoutMs = 5000) {
  const reg = registryOf(ctx);
  if (!reg || typeof reg.list !== "function") return [];
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref?.();
  });
  let rows;
  try {
    rows = await Promise.race([Promise.resolve(reg.list()), timeout]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
  if (!Array.isArray(rows)) return [];
  let defaultId = "";
  try {
    if (typeof reg.defaultId === "string") defaultId = reg.defaultId;
  } catch {
    /* ignore */
  }
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row !== "object" || typeof row.id !== "string") continue;
    const id = row.id.trim();
    if (!id || id.length > EXCLUDED_AGENT_PRESET_ID_MAX_CHARS || seen.has(id)) continue;
    seen.add(id);
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim().slice(0, 200) : id;
    const description = typeof row.description === "string" ? row.description.trim().slice(0, 500) : "";
    const item = { id, name };
    if (description) item.description = description;
    if (row.broken) item.broken = true;
    if (defaultId && id === defaultId) item.isDefault = true;
    out.push(item);
  }
  return out;
}
