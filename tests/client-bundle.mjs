// Client bundle 冒烟：确认 client.js 能被 __ModuleLoader__ 加载、不 require 宿主私有包、
// 并在 apply 时注册 settings.section。用法: node tests/client-bundle.mjs [client.js 路径]
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const clientPath = process.argv[2] || join(here, "../client.js");
const pkg = JSON.parse(readFileSync(join(here, "../package.json"), "utf8"));
const code = readFileSync(clientPath, "utf8");

const fails = [];
const ok = (cond, msg, extra) => { if (!cond) fails.push(msg + (extra === undefined ? "" : ` (got ${JSON.stringify(extra).slice(0, 200)})`)); };
const eq = (a, b, msg) => ok(a === b, `${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

// ---- 1) package.json 的 client 声明 ----
ok(pkg.exports && pkg.exports["./client"] === "./client.js", "exports['./client'] must point at client.js", pkg.exports);
ok(pkg.files && pkg.files.includes("client.js"), "files must ship client.js", pkg.files);
ok(pkg.dsh && pkg.dsh.client && pkg.dsh.client.platform === "web", "dsh.client.platform must be web", pkg.dsh);
ok(Array.isArray(pkg.dsh?.client?.inject) && pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-slots"),
  "dsh.client.inject must list ui-slots", pkg.dsh?.client?.inject);
ok(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-locale"),
  "dsh.client.inject must list locale", pkg.dsh?.client?.inject);

// ---- 2) 在 vm 里跑 bundle：document/window 全部桩 ----
let captured = null;
const styleEl = { setAttribute() {}, textContent: "", remove() {} };
const documentStub = {
  head: { appendChild() {} },
  createElement: () => styleEl,
  querySelectorAll: () => [],
  currentScript: null,
  baseURI: "http://127.0.0.1/",
};
const sandbox = {
  window: { __ModuleLoader__: { load: (m) => { captured = m } } },
  document: documentStub,
  location: { href: "http://127.0.0.1/" },
  URL,
  console,
  fetch: async () => ({ json: async () => ({ ok: true }) }),
};
vm.createContext(sandbox);
try {
  vm.runInContext(code, sandbox, { filename: clientPath });
} catch (e) {
  fails.push(`bundle threw: ${e && e.message}`);
}

ok(!!captured, "bundle did not call __ModuleLoader__.load");
if (captured) {
  ok(captured.id === pkg.name, "loader id must equal package name", captured.id);
  ok(typeof captured.factory === "function", "loader factory missing");

  // 极简 React 桩：只覆盖 client 用到的 hook；createElement 记录树，
  // 遇到函数组件就立即调用（测试要能看到 MemoryItem 内部的节点）。
  const makeElement = (type, props, ...children) => {
    if (typeof type === "function") return type({ ...(props || {}), children });
    return { type, props, children };
  };
  const React = {
    createElement: makeElement,
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  };
  const requireStub = (id) => {
    if (id === "react") return React;
    // 硬约束：不许 require 宿主的 @deepseek-ai/*（版本会变，且 bundle 里解析不到）。
    throw new Error(`unexpected require: ${id}`);
  };

  let instance = null;
  try {
    instance = captured.factory(requireStub);
  } catch (e) {
    fails.push(`factory threw: ${e && e.message}`);
  }
  if (instance) {
    ok(typeof instance.apply === "function", "factory must return { apply }");
    ok(Array.isArray(instance.inject) && instance.inject.includes("slots") && instance.inject.includes("locale"),
      "client must inject slots + locale", instance.inject);

    const registrations = [];
    const localeCalls = [];
    const ctx = {
      effect: (fn) => { fn(); },
      locale: {
        register: (...args) => localeCalls.push(args),
        bind: () => (key) => key,
      },
      slots: {
        inject: (name, fn) => fn(),
        register: (opts, component) => { registrations.push({ opts, component }); return () => {}; },
      },
    };
    try {
      instance.apply(ctx);
    } catch (e) {
      fails.push(`apply threw: ${e && e.message}`);
    }
    ok(localeCalls.length === 1 && localeCalls[0][0] === "dsh-zcode-memory", "locale namespace", localeCalls[0]?.[0]);
    ok(localeCalls[0]?.[1]?.zh && localeCalls[0]?.[1]?.en, "both zh/en dictionaries registered");
    // 静态 t('...') 键必须两份字典都有——之前只靠肉眼，变异的缺键测试抓不住。
    {
      const dicts = localeCalls[0]?.[1] || {};
      const keys = new Set(
        [...code.matchAll(/\bt\('([A-Za-z0-9_.]+)'/g)]
          .map((m) => m[1])
          // `t('err.' + code)` / `t('type.' + it.type)` 是动态前缀，不是完整键。
          .filter((k) => !k.endsWith('.')),
      );
      for (const key of keys) {
        ok(dicts.zh && dicts.zh[key] !== undefined, `zh missing locale key: ${key}`);
        ok(dicts.en && dicts.en[key] !== undefined, `en missing locale key: ${key}`);
      }
      // 动态拼的 err.* / state.* 也要完整——静态正则抓不到它们。
      for (const code of ["forbidden", "unsupported_media_type", "bad_request", "too_large", "method_not_allowed", "read_failed", "write_failed"]) {
        ok(dicts.zh && dicts.zh["err." + code] !== undefined, `zh missing err.${code}`);
        ok(dicts.en && dicts.en["err." + code] !== undefined, `en missing err.${code}`);
      }
      for (const code of ["symlink", "not-file", "too-large", "invalid", "read"]) {
        ok(dicts.zh && dicts.zh["state." + code] !== undefined, `zh missing state.${code}`);
        ok(dicts.en && dicts.en["state." + code] !== undefined, `en missing state.${code}`);
      }
    }

    const reg = registrations.find((r) => r.opts && r.opts.name === "settings.section");
    ok(!!reg, "settings.section was not registered");
    if (reg) {
      ok(reg.opts.id === "dsh-zcode-memory", "section id", reg.opts.id);
      ok(typeof reg.opts.label === "function", "section label must be a function");
      ok(typeof reg.component === "function", "section component must be a function");
      // 走一次渲染：没有数据时应输出 loading，而不是抛错。
      try {
        const tree = reg.component({ t: (key) => key, sessionId: "s1" });
        ok(!!tree && tree.type === "div", "loading render shape", tree && tree.type);
      } catch (e) {
        fails.push(`component render threw: ${e && e.message}`);
      }

      // 再走一次「已加载」渲染：覆盖开关、清单、展开正文三个分支。
      // useState 按调用顺序回填：1=view，6=openKey，其余用初始值。
      const item = {
        scope: "project",
        workspace: "zcode",
        workspaceId: "zcode-0123456789abcdef",
        slug: "topic",
        rel: "a/topic.md",
        title: "A 版",
        name: "topic-a",
        description: "示例摘要",
        type: "project",
        updated: "2026-12-05",
        chars: 12,
        truncated: false,
        body: "项目正文。",
      };
      // 同一工作区、同 basename、不同子目录：rel 必须让 React key 不撞。
      const item2 = { ...item, rel: "b/topic.md", title: "B 版", name: "topic-b", body: "另一份正文。", readOnly: true };
      const view = {
        ok: true,
        enabled: true,
        configEnabled: true,
        stateEnabled: null,
        stateError: "",
        memoriesRoot: "C:/memories",
        counts: { total: 2, project: 2, global: 0, readOnly: 1, writable: 1 },
        page: { offset: 0, limit: 200, returned: 2, hasMore: false },
        items: [item, item2],
      };
      const renderWith = (stateView) => {
        let call = 0;
        const ReactStateful = {
          createElement: makeElement,
          useState: (initial) => {
            call += 1;
            if (call === 1) return [stateView, () => {}];
            if (call === 6) return [`project\u0000zcode-0123456789abcdef\u0000a/topic.md`, () => {}];
            return [initial, () => {}];
          },
          useEffect: () => {},
          useCallback: (fn) => fn,
          useRef: (value) => ({ current: value }),
        };
        const loaded = captured.factory((id) => {
          if (id === "react") return ReactStateful;
          throw new Error(`unexpected require: ${id}`);
        });
        let component = null;
        loaded.apply({
          effect: (fn) => { fn(); },
          locale: ctx.locale,
          slots: {
            inject: (name, fn) => fn(),
            register: (opts, comp) => { component = comp; return () => {}; },
          },
        });
        ok(typeof component === "function", "stateful render must register a component");
        return component({ t: (key) => key });
      };
      const findClass = (node, cls) => {
        if (!node || typeof node !== "object") return null;
        if (Array.isArray(node)) {
          for (const child of node) {
            const hit = findClass(child, cls);
            if (hit) return hit;
          }
          return null;
        }
        if (node.props && node.props.className === cls) return node;
        for (const child of node.children || []) {
          const hit = findClass(child, cls);
          if (hit) return hit;
        }
        return null;
      };
      // className 可以是多类名（如 `dsh-zmem-badge dsh-zmem-badgeRo`）。
      const findClassHas = (node, cls) => {
        if (!node || typeof node !== "object") return null;
        if (Array.isArray(node)) {
          for (const child of node) {
            const hit = findClassHas(child, cls);
            if (hit) return hit;
          }
          return null;
        }
        if (node.props && String(node.props.className || "").split(/\s+/).includes(cls)) return node;
        for (const child of node.children || []) {
          const hit = findClassHas(child, cls);
          if (hit) return hit;
        }
        return null;
      };
      const findAllClass = (node, cls, out = []) => {
        if (!node || typeof node !== "object") return out;
        if (Array.isArray(node)) {
          for (const child of node) findAllClass(child, cls, out);
          return out;
        }
        if (node.props && node.props.className === cls) out.push(node);
        for (const child of node.children || []) findAllClass(child, cls, out);
        return out;
      };
      try {
        const loadedTree = renderWith(view);
        const switchNodes = findAllClass(loadedTree, "dsh-zmem-switch");
        ok(switchNodes.length === 2, "loaded view must render the master and auto-recall switches", switchNodes.length);
        ok(switchNodes[1] && switchNodes[1].props["aria-label"] === "recall.label", "second switch must be auto-recall",
          switchNodes[1] && switchNodes[1].props["aria-label"]);
        ok(!!findClass(loadedTree, "dsh-zmem-switch"), "loaded view must render the switch");
        // 页首 GitHub 仓库链接：图标 + 小字提示。
        const repo = findClass(loadedTree, "dsh-zmem-repo");
        ok(!!repo, "loaded view must render the GitHub repo link");
        if (repo) {
          eq(repo.props.href, "https://github.com/sssdex/dsh-zcode-memory", "repo link href");
          eq(repo.props.target, "_blank", "repo link must open in a new window");
          ok(/noopener/.test(String(repo.props.rel)), "repo link must set rel=noopener", repo.props.rel);
          ok(!!findClass(repo, "dsh-zmem-repoIcon"), "repo link must render the GitHub icon");
          ok(!!findClass(repo, "dsh-zmem-repoText"), "repo link must render the star hint text");
        }
        const heads = findAllClass(loadedTree, "dsh-zmem-itemHead");
        eq(heads.length, 2, "loaded view must render both memory rows");
        ok(!!findClassHas(loadedTree, "dsh-zmem-badgeRo"), "readOnly rows must render the read-only badge");
        const controls = heads.map((x) => x.props["aria-controls"]).filter(Boolean);
        eq(new Set(controls).size, controls.length, "body ids must be unique across same-basename rows");
        eq(controls.length, 1, "only the expanded row may point at a body");
        ok(!heads[1].props["aria-controls"], "collapsed rows must not have a dangling aria-controls");
        ok(!heads.some((x) => findClass(x, "dsh-zmem-body")), "body must be a sibling, not inside role=button");
        const wrap = findClass(loadedTree, "dsh-zmem-bodyWrap");
        ok(wrap && wrap.props.id === controls[0], "aria-controls must point at the rendered body", wrap && wrap.props.id);
        ok(!!findClass(loadedTree, "dsh-zmem-body"), "expanded row must render the body");
        const moreTree = renderWith({ ...view, page: { ...view.page, hasMore: true } });
        ok(!!findClass(moreTree, "dsh-zmem-moreBtn"), "hasMore must render the load-more button");
        const disabledTree = renderWith({ ...view, enabled: false, configEnabled: false });
        const sw = findClass(disabledTree, "dsh-zmem-switch");
        ok(sw && sw.props.disabled === true, "config hard-off must disable the switch", sw && sw.props.disabled);

        // Agent 预设开关：打开=允许（默认），关闭=禁止读写；注册表缺失但已保存的预设仍显示以便恢复。
        const presetTree = renderWith({
          ...view,
          excludedAgentPresets: ["codex-ptc-lite", "retired-preset"],
          availableAgentPresets: [
            { id: "standard", name: "Standard", description: "Default preset" },
            { id: "codex-ptc-lite", name: "Codex-PTC-lite", description: "PTC coding preset" },
          ],
        });
        const presetSwitches = findAllClass(presetTree, "dsh-zmem-switch");
        eq(presetSwitches.length, 5, "preset card adds one switch per registered or saved-excluded preset");
        const presetRows = findAllClass(presetTree, "dsh-zmem-presetRow");
        eq(presetRows.length, 3, "two registered presets plus one unregistered saved exclusion");
        if (presetRows.length === 3) {
          const swOf = (row) => findClass(row, "dsh-zmem-switch");
          eq(swOf(presetRows[0])?.props["aria-checked"], "true", "allowed preset switch is on");
          eq(swOf(presetRows[1])?.props["aria-checked"], "false", "excluded preset switch is off");
          eq(swOf(presetRows[2])?.props["aria-checked"], "false", "saved exclusion missing from registry stays off");
          eq(swOf(presetRows[0])?.props["aria-label"], "presets.allow", "preset switch uses the translated allow label");
          ok(!findClassHas(presetRows[0], "dsh-zmem-presetDenied"), "allowed preset has no blocked badge");
          ok(!!findClassHas(presetRows[1], "dsh-zmem-presetDenied"), "excluded preset shows blocked badge");
          ok(!!findClassHas(presetRows[2], "dsh-zmem-presetDenied"), "unregistered saved exclusion shows blocked badge");
          ok(!!findClass(presetRows[2], "dsh-zmem-badge"), "unregistered saved exclusion shows unregistered badge");
          ok(!findClass(presetRows[1], "dsh-zmem-badge"), "registered excluded preset has no unregistered badge");
        }
      } catch (e) {
        fails.push(`loaded component render threw: ${e && e.message}`);
      }
    }
  }
}

console.log(fails.length ? `FAIL ${fails.length}:\n - ` + fails.join("\n - ") : "ALL PASS");
process.exit(fails.length ? 1 : 0);
