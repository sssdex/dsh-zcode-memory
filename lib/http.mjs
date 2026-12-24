// http.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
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
import { abortActiveRecalls, autoRecallStats } from "./state.mjs";
import { writeSettingsState } from "./settings-state.mjs";
import { listAgentPresets, validateExcludedAgentPresets } from "./preset-gate.mjs";
import { SETTINGS_SCAN_TTL_MS, parseSettingsPage, scanSettingsIndex, settingsLightSnapshot, settingsScanKey, settingsSnapshot } from "./viewer.mjs";

export function isLoopbackAddress(addr) {
  const v = String(addr || "").trim().toLowerCase();
  if (v === "") return true; // 内部协议（dsh-app://）分发没有 TCP peer
  if (v === "::1") return true;
  if (v.startsWith("::ffff:")) return /^::ffff:127\./.test(v) || v === "::ffff:127.0.0.1";
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v);
}

export function isLoopbackHostName(value) {
  const v = String(value || "").toLowerCase().replace(/^\[|\]$/g, "");
  return v === "localhost" || v === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v);
}

// 本机信任判定：不只看可伪造的 Host，还要看 TCP 对端地址、Origin 与 Sec-Fetch-Site。
// 目标：跨站网页无法盲 POST（CSRF），非 loopback 部署也不会把记忆正文暴露给远端。
export function trustedRequest(req) {
  const remote = req.socket?.remoteAddress;
  const internal = !remote;
  // 没有 TCP 对端通常是宿主内部协议（dsh-app://）分发；但不能因此跳过 Host/Origin：
  // UDS/命名管道/宿主适配层也可能没有 remoteAddress，必须继续校验。
  if (!internal && !isLoopbackAddress(remote)) return false;
  const host = String(req.headers?.host ?? "").trim();
  if (host !== "") {
    // Host 可能带端口、IPv6 方括号；0.0.0.0 是监听地址，不是可访问目标，拒绝。
    const bare = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    // 内部协议可能用 app/dsh-app 作为 Host 名；公网 Host 一律拒绝。
    if (!isLoopbackHostName(bare) && !(internal && (bare === "app" || bare === "dsh-app"))) return false;
  }
  const origin = String(req.headers?.origin ?? "").trim();
  if (origin !== "") {
    if (origin.toLowerCase() === "null") return false;
    let ok = false;
    try {
      const u = new URL(origin);
      if (u.protocol === "dsh-app:") {
        ok = true;
      } else if (u.protocol === "http:" || u.protocol === "https:") {
        // 同源必须 host + port 都对上；只比对 hostname 会让本机其他端口的网页
        // （或恶意本地页面）也能盲 POST。内部协议没有 Host 时按 loopback 源放行。
        const hostName = String(host).replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
        const hostPort = (/^\[[^\]]+\]:(\d+)$/.exec(host) || /^[^:]+:(\d+)$/.exec(host) || [])[1] || "";
        const originPort = u.port || (u.protocol === "https:" ? "443" : "80");
        ok = isLoopbackHostName(u.hostname)
          && (internal && hostName === ""
            ? true
            : (hostName === "" || (u.hostname.replace(/^\[|\]$/g, "").toLowerCase() === hostName.toLowerCase()))
              && (hostPort === "" ? originPort === (u.protocol === "https:" ? "443" : "80") : hostPort === originPort));
      }
    } catch {
      ok = false;
    }
    if (!ok) return false;
  }
  const site = String(req.headers?.["sec-fetch-site"] ?? "").toLowerCase();
  // 只放行同源/用户直接导航；cross-site、same-site 都拒绝。
  if (site !== "" && site !== "same-origin" && site !== "none") return false;
  return true;
}

export function httpError(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

export async function readJsonBody(req, limitBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw httpError(413, "too_large", "请求体过大");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") throw httpError(400, "bad_request", "请求体为空");
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(400, "bad_request", "JSON 无效");
  }
}

export const SETTINGS_ROUTE = "/dsh-zcode-memory-api";
// 只透传自己的 HTTP 错误码；Node 的 EPERM/EACCES 等不应直接进客户端（会带绝对路径）。
export const HTTP_ERROR_CODES = new Set([
  "forbidden",
  "bad_request",
  "too_large",
  "unsupported_media_type",
  "method_not_allowed",
  "read_failed",
  "write_failed",
]);

// 设置页的同源接口：GET 读快照（分页）+ 当前 Agent 预设列表，POST 写开关与
// 不读写记忆的预设名单（excludedAgentPresets）。
// webServer 缺失时静默降级——记忆功能不依赖这条路由存活。
// hooks.refresh(force) 让 GET/POST 读到其他进程刚写的状态；hooks.afterToggle 用来
// 在开关变化后立刻撤/补 sandbox 授权并 abort 在途抽取。
export function registerSettingsApi(ctx, readCfg, toggle, hooks = {}) {
  const refresh = (force) => { try { hooks.refresh?.(force); } catch { /* noop */ } };
  const afterToggle = (enabled) => { try { hooks.afterToggle?.(enabled); } catch { /* noop */ } };
  const afterExclusionsChanged = () => { try { hooks.afterExclusionsChanged?.(); } catch { /* noop */ } };
  // 每个插件实例一份缓存：多实例（A/B 同库）不会互相拿到对方缓存的旧条目。
  let scanCache = { key: "", at: 0, scan: null };
  try {
    ctx.inject(["webServer"], (scoped) => {
      scoped.effect(() => scoped.webServer.register({
        kind: "prefix",
        path: SETTINGS_ROUTE,
        handler(req, res) {
          const respond = (status, value) => {
            // 客户端关闭页面后，异步 POST 仍可能走到这里；已断开的响应不能再写，
            // 否则 writeHead/end 会抛，异步 catch 再 respond 一次形成未捕获拒绝。
            if (res.writableEnded || res.destroyed) return;
            res.writeHead(status, {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
              Vary: "Origin",
            });
            res.end(JSON.stringify(value));
          };
          if (!trustedRequest(req)) {
            respond(403, { ok: false, code: "forbidden", error: "只接受本机同源请求" });
            return;
          }
          const method = String(req.method ?? "GET").toUpperCase();
          if (method === "GET") {
            // 预设列表来自异步注册表（可能等 Host Loader 结算）：GET 走异步 IIFE，
            // 不阻塞 webServer 的其他请求，也保留 try/catch 的 500 响应。
            void (async () => {
              try {
                refresh(true);
                const url = new URL(String(req.url ?? SETTINGS_ROUTE), "http://127.0.0.1");
                const c = readCfg();
                const key = settingsScanKey(c);
                const now = Date.now();
                if (!scanCache.scan || scanCache.key !== key || now - scanCache.at > SETTINGS_SCAN_TTL_MS) {
                  scanCache = { key, at: now, scan: scanSettingsIndex(c) };
                }
                const availableAgentPresets = await listAgentPresets(ctx);
                respond(200, {
                  ...settingsSnapshot(c, toggle, parseSettingsPage(url.searchParams), scanCache.scan),
                  // 设置页逐项开关用；注册表不可用时为 []，已保存的 exclusion 仍在 excludedAgentPresets 里。
                  availableAgentPresets,
                  // 召回计数只在本进程内存里：重启清零，不落盘。给「注入率这么低」一个可核对的口径。
                  autoRecallStats: { ...autoRecallStats },
                });
              } catch (error) {
                respond(500, { ok: false, code: "read_failed", error: error && error.message ? error.message : String(error) });
              }
            })();
            return;
          }
          if (method === "POST") {
            // 跨站简单请求（text/plain、表单）不能带 application/json；强制它，
            // 浏览器就会先发预检，而本路由不响应 CORS，跨站写被挡下。
            const ct = String(req.headers?.["content-type"] ?? "").toLowerCase();
            if (!ct.startsWith("application/json")) {
              respond(415, { ok: false, code: "unsupported_media_type", error: "需要 Content-Type: application/json" });
              return;
            }
            void (async () => {
              try {
                const body = await readJsonBody(req);
                if (!body || typeof body !== "object" || Array.isArray(body)) {
                  respond(400, { ok: false, code: "bad_request", error: "请求体必须是 JSON 对象" });
                  return;
                }
                const hasEnabled = Object.prototype.hasOwnProperty.call(body, "enabled");
                const hasAutoRecall = Object.prototype.hasOwnProperty.call(body, "autoRecall");
                const hasExcluded = Object.prototype.hasOwnProperty.call(body, "excludedAgentPresets");
                if (!hasEnabled && !hasAutoRecall && !hasExcluded) {
                  respond(400, { ok: false, code: "bad_request", error: "需要 { enabled?: boolean, autoRecall?: boolean, excludedAgentPresets?: string[] }" });
                  return;
                }
                if ((hasEnabled && typeof body.enabled !== "boolean") || (hasAutoRecall && typeof body.autoRecall !== "boolean")) {
                  respond(400, { ok: false, code: "bad_request", error: "enabled / autoRecall 必须是布尔值" });
                  return;
                }
                const patch = {};
                if (hasEnabled) patch.enabled = body.enabled;
                if (hasAutoRecall) patch.autoRecall = body.autoRecall;
                if (hasExcluded) {
                  const checked = validateExcludedAgentPresets(body.excludedAgentPresets);
                  if (!checked.ok) {
                    respond(400, { ok: false, code: "bad_request", error: checked.reason });
                    return;
                  }
                  patch.excludedAgentPresets = checked.value;
                }
                // profile 的 enabled:false 是硬关闭：允许落盘，但快照里的有效值仍为 false，
                // 界面会显示「偏好已保存，但被 profile 配置压着」。autoRecall 同理。
                const cur = readCfg();
                const prevExcluded = (cur.excludedAgentPresets || []).join("\u0000");
                writeSettingsState(cur, patch, {
                  enabled: cur.enabled,
                  autoRecall: cur.autoRecall,
                  excludedAgentPresets: cur.excludedAgentPresets || [],
                });
                if (hasEnabled) {
                  toggle.enabled = body.enabled;
                  afterToggle(body.enabled);
                }
                if (hasAutoRecall) {
                  toggle.autoRecall = body.autoRecall;
                  // 关掉自动召回时立刻中止在途选择器，避免关掉后仍注入一条召回。
                  if (body.autoRecall === false) abortActiveRecalls();
                }
                if (hasExcluded) {
                  toggle.excludedAgentPresets = [...patch.excludedAgentPresets];
                  if (patch.excludedAgentPresets.join("\u0000") !== prevExcluded) afterExclusionsChanged();
                }
                toggle.error = "";
                refresh(true);
                respond(200, { ...settingsLightSnapshot(readCfg(), toggle), autoRecallStats: { ...autoRecallStats } });
              } catch (error) {
                const status = Number(error?.status) >= 400 ? Number(error.status) : 500;
                const code = error?.code && HTTP_ERROR_CODES.has(error.code) ? error.code : "write_failed";
                respond(status, { ok: false, code, error: error && error.message ? error.message : String(error) });
              }
            })();
            return;
          }
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(405, {
              Allow: "GET, POST",
              "Content-Type": "application/json; charset=utf-8",
            });
            res.end(JSON.stringify({ ok: false, code: "method_not_allowed", error: "method not allowed" }));
          }
        },
      }), "zcode-memory: settings route");
    });
  } catch (error) {
    ctx.logger?.warn?.(`zcode-memory: 设置页路由注册失败（开关不可用，记忆功能照常）：${error && error.message}`);
  }
}
