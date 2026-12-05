// N3 沙箱授权生命周期：同 session 只注册一次、配置换根撤旧授新、关插件/关写入撤权、
// 插件卸载撤销全部授权、sandboxPolicy 缺失静默。
// 用法: node sandbox-grants.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const root1 = mkdtempSync(join(tmpdir(), "zcm-grant1-"));
const root2 = mkdtempSync(join(tmpdir(), "zcm-grant2-"));
const log = [];
const cleanups = [];
const policy = {
  registerWritableRoot(session, dir) {
    log.push(`grant ${dir}`);
    return () => log.push(`dispose ${dir}`);
  },
};

const handlers = new Map();
const reg = { sections: [], contexts: [], tools: [], commands: [], handlers };
const ctx = {
  systemPrompt: { section: () => {}, context: () => {} },
  tools: { register: () => {} },
  commands: { register: () => {} },
  get: (name) => {
    if (name === "sandboxPolicy") return policy;
    if (name === "agents") return undefined;
    return undefined;
  },
  effect: (fn) => {
    const d = fn();
    cleanups.push(d);
    return d;
  },
  on: (ev, fn) => {
    if (!handlers.has(ev)) handlers.set(ev, []);
    handlers.get(ev).push(fn);
  },
  llm: { stream: async function* () {} },
};
const cfg = { memoriesRoot: root1, enabled: true, writeEnabled: true };
mod.apply(ctx, cfg);

const emit = (ev, ...args) => { for (const fn of handlers.get(ev) || []) fn(...args); };
const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 300)}` : ""));
};
const session = { header: { id: "sess-grant", cwd: process.cwd() }, origin: "user", delegationDepth: 0 };
const agent = { session, status: "idle", inbox: { nextTurn: [], nextStep: [] } };

// 1. created 注册；status 幂等。
emit("agent/created", { agent, source: "fresh" });
emit("agent/status", { agent, status: "running" });
emit("agent/status", { agent, status: "idle" });
check(log.length === 1 && log[0].startsWith("grant"), "one grant per session", log);

// 2. 改 memoriesRoot：撤旧根、授新根。
cfg.memoriesRoot = root2;
emit("agent/status", { agent, status: "running" });
check(log.length === 3 && log[1] === `dispose ${root1}` && log[2] === `grant ${root2}`, "root change revokes old and grants new", log);

// 3. enabled=false：撤权且不再授。
cfg.enabled = false;
emit("agent/status", { agent, status: "idle" });
check(log.length === 4 && log[3] === `dispose ${root2}`, "disabling plugin revokes grant", log);
emit("agent/status", { agent, status: "running" });
check(log.length === 4, "disabled plugin does not grant", log);

// 4. writeEnabled=false：同样不授。
cfg.enabled = true;
cfg.writeEnabled = false;
emit("agent/status", { agent, status: "idle" });
check(log.length === 4, "writeEnabled=false does not grant", log);

// 5. 重新打开：恢复授权。
cfg.writeEnabled = true;
emit("agent/status", { agent, status: "running" });
check(log.length === 5 && log[4] === `grant ${root2}`, "re-enabled session gets grant again", log);

// 6. 插件卸载：effect 清理必须撤销仍持有的授权。
check(cleanups.length === 1, "one plugin cleanup registered", cleanups.length);
for (const fn of cleanups) fn();
check(log[log.length - 1] === `dispose ${root2}`, "plugin unload disposes live grants", log);

// 7. sandboxPolicy 缺失：apply 与事件都不抛。
{
  const h2 = new Map();
  const ctx2 = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: () => {} },
    commands: { register: () => {} },
    on: (ev, fn) => {
      if (!h2.has(ev)) h2.set(ev, []);
      h2.get(ev).push(fn);
    },
    llm: { stream: async function* () {} },
  };
  let threw = false;
  try {
    mod.apply(ctx2, { memoriesRoot: root1, enabled: true });
    for (const fn of h2.get("agent/created") || []) fn({ agent, source: "fresh" });
    for (const fn of h2.get("agent/status") || []) fn({ agent, status: "idle" });
  } catch {
    threw = true;
  }
  check(!threw, "missing sandboxPolicy must be silent");
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
if (!fails.length) {
  try {
    rmSync(root1, { recursive: true, force: true });
    rmSync(root2, { recursive: true, force: true });
  } catch {}
}
process.exit(fails.length ? 1 : 0);
