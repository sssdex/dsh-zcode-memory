// viewer.mjs — 从 index.js 拆分（v1.5.0）。零依赖：只 import node: 内置模块与本地 lib。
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
import { DEFAULTS, expandHome, findProjectDirInfo, isPlainDir, isRealDirChain, pathKey, readText } from "./base.mjs";
import { dropTrailingHighSurrogate } from "./index-render.mjs";
import { indexTitles, listWorkspaceDirs, localDate, parseMemory, walkMd } from "./memory.mjs";
import { rootTag } from "./write.mjs";

// 查看器是整库快照（所有正文塞进一个 HTML）：单条与总量都要有上限，
// 否则一个超大库会在生成时把进程内存打满。记忆正文本身有 6000 字上限，
// 这里只兜底历史/外部库里异常大的文件。
export const VIEWER_BODY_CAP = 20000;
export const VIEWER_TOTAL_CAP = 4 * 1024 * 1024;
// 描述/标题/名字也封顶：100×200KB 的 description 同样能把 HTML 撑到几十 MB。
export const VIEWER_DESC_CAP = 500;
export const VIEWER_TITLE_CAP = 300;
export const VIEWER_NAME_CAP = 200;

export function collectForViewer(cfg) {
  const out = [];
  // 同一物理文件只导出一次：重复根/根重叠/根内 junction 不应让查看器翻倍。
  const seenFiles = new Set();
  const label = String(cfg.externalLabel || DEFAULTS.externalLabel);
  const multiExt = new Set((cfg.extraReadRoots || []).map((x) => pathKey(x.root))).size > 1;
  const base = expandHome(cfg.memoriesRoot);
  const fallbackKey =
    cfg.injectProject && cfg.fallbackCwd
      ? pathKey(findProjectDirInfo(base, cfg.fallbackCwd, cfg.workspaceIdentity, false)?.dir || "")
      : "";
  let used = 0;
  const addDir = (dir, scope, workspace, readOnly = false) => {
    if (!isPlainDir(dir)) return;
    const isRo = readOnly || (fallbackKey !== "" && pathKey(dir) === fallbackKey);
    const files = [];
    walkMd(dir, files);
    const titles = indexTitles(readText(join(dir, "MEMORY.md")));
    for (const f of files) {
      if (used >= VIEWER_TOTAL_CAP) return;
      const fk = pathKey(resolve(f));
      if (seenFiles.has(fk)) continue;
      seenFiles.add(fk);
      const rec = parseMemory(readText(f), f);
      if (!rec.body && !rec.description) continue;
      const slug = basename(f, ".md");
      let updated = "";
      try {
        updated = localDate(lstatSync(f).mtimeMs);
      } catch {
        /* ignore */
      }
      let body = String(rec.body || "");
      const room = Math.min(VIEWER_BODY_CAP, Math.max(0, VIEWER_TOTAL_CAP - used));
      if (body.length > room) body = `${dropTrailingHighSurrogate(body.slice(0, room))}\n\n…（正文过长，查看器已截断）`;
      used += body.length;
      out.push({
        workspace,
        scope,
        readOnly: isRo,
        title: String(titles.get(slug.toLowerCase()) || rec.name || "").slice(0, VIEWER_TITLE_CAP),
        name: String(rec.name || "").slice(0, VIEWER_NAME_CAP),
        description: String(rec.description || "").slice(0, VIEWER_DESC_CAP),
        body,
        type: rec.type,
        updated,
      });
    }
  };
  for (const ws of listWorkspaceDirs(cfg)) addDir(ws.dir, "project", ws.label);
  const mainGlobal = join(base, "global", "memory");
  if (isRealDirChain(base, mainGlobal)) addDir(mainGlobal, "global", "全局");
  for (const ex of cfg.extraReadRoots || []) {
    const exBase = expandHome(ex.root);
    if (!exBase) continue;
    const tag = multiExt ? ` · ${rootTag(exBase)}` : "";
    for (const ws of listWorkspaceDirs({ ...cfg, memoriesRoot: exBase })) {
      addDir(ws.dir, "project", `${ws.label}（${label} 只读${tag}）`, true);
    }
    const exGlobal = join(exBase, "global", "memory");
    if (isRealDirChain(exBase, exGlobal)) addDir(exGlobal, "global", `${label} 全局（只读${tag}）`, true);
  }
  return out;
}

// 自包含 HTML：左侧工作区/记忆列表 + 搜索，右侧正文预览。零依赖，浏览器直接打开。
export function memoryViewerHtml(items) {
  const data = JSON.stringify(items).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ZCode 记忆查看器</title>
<style>
:root{color-scheme:dark;--bg:#0f1115;--panel:#171a21;--line:#2a2f3a;--fg:#e6e8ee;--dim:#98a0b3;--accent:#7aa2ff}
*{box-sizing:border-box}
body{margin:0;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--fg)}
#app{display:flex;height:100vh}
aside{width:380px;min-width:280px;border-right:1px solid var(--line);background:var(--panel);display:flex;flex-direction:column}
header{padding:14px 16px;border-bottom:1px solid var(--line)}
h1{font-size:15px;margin:0 0 8px;font-weight:600}
#count{color:var(--dim);font-weight:400;font-size:12px;margin-left:6px}
input{width:100%;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:#0f1217;color:var(--fg);outline:none}
input:focus{border-color:var(--accent)}
#list{overflow:auto;padding:6px}
.item{padding:9px 10px;border-radius:8px;cursor:pointer;border:1px solid transparent}
.item:hover{background:#1d212a}
.item.active{background:#202838;border-color:#33405a}
.item .t{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.item .m{color:var(--dim);font-size:12px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
main{flex:1;overflow:auto;padding:28px 34px}
main h2{margin:0 0 6px;font-size:20px}
main .meta{color:var(--dim);font-size:12px;margin-bottom:14px}
main .hook{color:var(--accent);margin:0 0 16px}
pre{white-space:pre-wrap;word-break:break-word;font:13px/1.65 "Cascadia Code",Consolas,monospace;background:#0c0e13;border:1px solid var(--line);border-radius:10px;padding:16px}
.empty{color:var(--dim);margin-top:40px}
@media(max-width:720px){#app{flex-direction:column}aside{width:auto;height:45vh;border-right:0;border-bottom:1px solid var(--line)}main{padding:18px}}
</style></head><body>
<div id="app"><aside><header><h1>ZCode 记忆<span id="count"></span></h1><input id="q" placeholder="搜索标题、摘要、正文…"></header><div id="list"></div></aside><main id="view"></main></div>
<script>
const DATA = ${data};
const list=document.getElementById('list'), view=document.getElementById('view'), q=document.getElementById('q'), count=document.getElementById('count');
let active=-1;
function matches(it, needle){ if(!needle) return true; const n=needle.toLowerCase(); return [it.title,it.description,it.body,it.name,it.workspace].some(function(x){return String(x||'').toLowerCase().indexOf(n)>=0;}); }
function render(){ const needle=q.value.trim(); list.innerHTML=''; let shown=0; DATA.forEach(function(it,idx){ if(!matches(it,needle)) return; shown++; const d=document.createElement('div'); d.className='item'+(idx===active?' active':''); d.onclick=function(){show(idx);}; const t=document.createElement('div'); t.className='t'; t.textContent=it.title||it.name; const m=document.createElement('div'); m.className='m'; m.textContent=(it.scope==='global'?'全局':it.workspace)+' · '+(it.updated||'')+(it.readOnly?' · 只读':'')+(it.description?' · '+it.description:''); d.appendChild(t); d.appendChild(m); list.appendChild(d); }); count.textContent=' · '+shown+' 条'; if(shown===0){ view.innerHTML='<div class="empty">没有匹配的记忆</div>'; } }
function show(idx){ active=idx; const it=DATA[idx]; view.innerHTML=''; const h=document.createElement('h2'); h.textContent=it.title||it.name; const meta=document.createElement('div'); meta.className='meta'; meta.textContent=(it.scope==='global'?'全局':it.workspace)+' · '+(it.updated||'')+(it.readOnly?' · 只读':'')+(it.type?' · '+it.type:''); const hook=document.createElement('div'); hook.className='hook'; hook.textContent=it.description||''; const pre=document.createElement('pre'); pre.textContent=it.body||''; view.appendChild(h); view.appendChild(meta); if(it.description) view.appendChild(hook); view.appendChild(pre); render(); }
q.addEventListener('input',render); render(); if(DATA.length) show(0);
</script></body></html>`;
}
// 单条展示预算：正文 1,600，摘要/标题等也限长——否则一个 20,000 字的 description
// 会把响应撑大，和「一次 GET 不拖几 MB」的目标矛盾。
export const SETTINGS_BODY_CAP = 1600;
export const SETTINGS_DESC_CAP = 500;
export const SETTINGS_TITLE_CAP = 300;
export const SETTINGS_NAME_CAP = 200;
export const SETTINGS_TYPE_CAP = 40;
// 设置页默认只返回最新 200 条（总共可能上千条）；客户端可翻页。
export const SETTINGS_PAGE_LIMIT = 200;
export const SETTINGS_PAGE_MAX = 500;
// 设置页扫描结果的缓存 TTL：同一页面翻页/重复刷新不重复 walk；索引变化会按 key 立即
// 失效，TTL 只兜底「正文被外部直接改写、索引没动」的边角情况。
export const SETTINGS_SCAN_TTL_MS = 3000;

// 按「相对路径」建索引标题映射：子目录同名文件（a/topic.md 与 b/topic.md）不能
// 都取 basename 的 Map（后一条会覆盖前一条），设置页标题会错。
export function indexTitlesByRel(md) {
  const map = new Map();
  const re = /^[ \t]*[-*][ \t]*\[(.+?)\]\((.+?\.md)\)/gm;
  let m;
  while ((m = re.exec(md))) {
    const rel = String(m[2]).replace(/\\/g, "/").replace(/^\.\//, "");
    if (!rel || rel.includes("..") || isAbsolute(rel)) continue;
    map.set(rel.toLowerCase(), m[1].trim());
  }
  return map;
}

// 第一遍只 walk + stat（不读正文），按 mtime 倒序；翻页后只 parse 当前页，
// 避免「上千条记忆时每次 GET 都把所有正文读一遍」。
export function scanSettingsIndex(cfg) {
  const entries = [];
  let project = 0;
  let global = 0;
  let readOnly = 0;
  // 同一物理文件只统计一次：重复根/根重叠/根内 junction 仍会出现在目录枚举里。
  const seenFiles = new Set();
  const base = expandHome(cfg.memoriesRoot);
  // fallbackCwd 是只读次级 scope：它也是主根下的一个工作区目录，但可写性不同，
  // 设置页必须同样标 readOnly，否则用户会以为能在这里改。
  const fallbackKey =
    cfg.injectProject && cfg.fallbackCwd
      ? pathKey(findProjectDirInfo(base, cfg.fallbackCwd, cfg.workspaceIdentity, false)?.dir || "")
      : "";
  const addDir = (dir, scope, workspace, workspaceId, ro = false) => {
    if (!isPlainDir(dir)) return;
    const isRo = ro || (fallbackKey !== "" && pathKey(dir) === fallbackKey);
    const files = [];
    walkMd(dir, files);
    const indexText = readText(join(dir, "MEMORY.md"));
    const titles = indexTitles(indexText);
    const titlesRel = indexTitlesByRel(indexText);
    for (const full of files) {
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const fk = pathKey(resolve(full));
      if (seenFiles.has(fk)) continue;
      seenFiles.add(fk);
      entries.push({ full, dir, scope, workspace, workspaceId, readOnly: isRo, mtimeMs: st.mtimeMs, titles, titlesRel });
      if (isRo) readOnly += 1;
      if (scope === "global") global += 1;
      else project += 1;
    }
  };
  for (const ws of listWorkspaceDirs(cfg)) addDir(ws.dir, "project", ws.label, ws.id);
  const mainGlobal = join(base, "global", "memory");
  if (isRealDirChain(base, mainGlobal)) addDir(mainGlobal, "global", "", "global");
  // 额外只读根（如 ZCode 的 memoriesRoot）：设置页照常展示，但工作区名带「只读」标记，
  // 且 POST/写工具永远不会落到这些目录。workspaceId 带根短标识，避免两个外部库同名
  // 工作区/同名 rel 在客户端撞 key；多个**不同**外部根时显示名也带短标识。
  const label = String(cfg.externalLabel || DEFAULTS.externalLabel);
  const multiExt = new Set((cfg.extraReadRoots || []).map((x) => pathKey(x.root))).size > 1;
  for (const ex of cfg.extraReadRoots || []) {
    const exBase = expandHome(ex.root);
    if (!exBase) continue;
    const rt = rootTag(exBase);
    const tagSuffix = multiExt ? ` · ${rt}` : "";
    for (const ws of listWorkspaceDirs({ ...cfg, memoriesRoot: exBase })) {
      addDir(ws.dir, "project", `${ws.label}（${label} 只读${tagSuffix}）`, `ex:${rt}:${ws.id}`, true);
    }
    const exGlobal = join(exBase, "global", "memory");
    if (isRealDirChain(exBase, exGlobal)) addDir(exGlobal, "global", `${label} 全局（只读${tagSuffix}）`, `ex:${rt}:global`, true);
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.full.localeCompare(b.full));
  return { entries, total: entries.length, project, global, readOnly, writable: entries.length - readOnly };
}

export function readSettingsPage(entries, offset, limit) {
  const items = [];
  for (const e of entries.slice(offset, offset + limit)) {
    const rec = parseMemory(readText(e.full), e.full);
    // 不跳过「只有 frontmatter / 空正文」的文件：跳过会让 counts 与 items 不同源，
    // 客户端按 items.length 翻页时就会重复条目、甚至“加载更多”原地打转。
    const rel = e.full.slice(e.dir.length + 1).replace(/\\/g, "/");
    const slug = basename(e.full, ".md");
    const body = String(rec.body || "");
    const clipped = body.length > SETTINGS_BODY_CAP ? dropTrailingHighSurrogate(body.slice(0, SETTINGS_BODY_CAP)) : body;
    items.push({
      scope: e.scope,
      workspace: e.workspace,
      workspaceId: e.workspaceId,
      // 外部只读根（ZCode 记忆）的条目在设置页标出来，避免误以为可在这里改。
      readOnly: e.readOnly === true,
      slug,
      // rel 是同一工作区内的唯一键（子目录可有同名文件）；客户端拿它做 React key。
      rel,
      // 先按 rel 查（子目录同名各取各的标题），再回退 basename/name/slug。
      title: String(e.titlesRel?.get(rel.toLowerCase()) || e.titles.get(slug.toLowerCase()) || rec.name || slug).slice(0, SETTINGS_TITLE_CAP),
      name: String(rec.name || "").slice(0, SETTINGS_NAME_CAP),
      description: String(rec.description || "").slice(0, SETTINGS_DESC_CAP),
      type: String(rec.type || "").slice(0, SETTINGS_TYPE_CAP),
      updated: localDate(e.mtimeMs),
      mtimeMs: e.mtimeMs,
      chars: body.length,
      truncated: clipped.length < body.length,
      body: clipped,
    });
  }
  return items;
}

export function parseSettingsPage(query) {
  const intOf = (v, d) => {
    // query.get() 缺省返回 null；Number(null)=0 会被误当成「limit=0」→ 只回 1 条。
    if (v == null || String(v).trim() === "") return d;
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 0 ? n : d;
  };
  const offset = intOf(query.get("offset"), 0);
  const rawLimit = intOf(query.get("limit"), SETTINGS_PAGE_LIMIT);
  // limit=0 不是「只回一条」也不是「不限」，按未传处理（默认 200）。
  const limit = Math.min(SETTINGS_PAGE_MAX, rawLimit > 0 ? rawLimit : SETTINGS_PAGE_LIMIT);
  return { offset, limit };
}

// 设置页扫描缓存 key：目录集合 + 每个 MEMORY.md 的 mtime/size。保存/更新/删除/reindex
// 都会改 MEMORY.md，所以常见写入能立即失效；正文被外部直接改写但索引没动时由 TTL 兜底。
// 只做 readdir + stat，不 walk 文件，成本远低于全量扫描。
export function settingsScanKey(cfg) {
  // 影响条目内容/标注的配置也进 key：热改 externalLabel、fallbackCwd、identity 后
  // 不能再命中 3 秒内的旧快照。
  const parts = [
    pathKey(expandHome(cfg.memoriesRoot)),
    String(cfg.externalLabel || ""),
    cfg.injectProject ? "p1" : "p0",
    cfg.injectGlobal ? "g1" : "g0",
    String(cfg.fallbackCwd || ""),
    String(cfg.workspaceIdentity || ""),
    new Set((cfg.extraReadRoots || []).map((x) => pathKey(x.root))).size > 1 ? "m1" : "m0",
  ];
  const addDir = (dir) => {
    let sig = "-";
    try {
      const st = statSync(join(dir, "MEMORY.md"));
      sig = `${st.mtimeMs}:${st.size}`;
    } catch {
      /* 没有索引文件 */
    }
    parts.push(pathKey(dir), sig);
  };
  const base = expandHome(cfg.memoriesRoot);
  for (const ws of listWorkspaceDirs(cfg)) addDir(ws.dir);
  const mainGlobal = join(base, "global", "memory");
  if (isRealDirChain(base, mainGlobal)) addDir(mainGlobal);
  for (const ex of cfg.extraReadRoots || []) {
    const exBase = expandHome(ex.root);
    if (!exBase) continue;
    for (const ws of listWorkspaceDirs({ ...cfg, memoriesRoot: exBase })) addDir(ws.dir);
    const exGlobal = join(exBase, "global", "memory");
    if (isRealDirChain(exBase, exGlobal)) addDir(exGlobal);
  }
  return parts.join("\u0000");
}

export function settingsSnapshot(cfg, toggle, page, scanOverride) {
  const scan = scanOverride || scanSettingsIndex(cfg);
  const offset = Math.min(page.offset, scan.total);
  const items = readSettingsPage(scan.entries, offset, page.limit);
  return {
    ok: true,
    // enabled 是有效值；stateEnabled 是用户在设置页里的选择（null = 跟随 profile 配置）。
    enabled: cfg.enabled === true,
    configEnabled: cfg.configEnabled !== false,
    stateEnabled: typeof toggle.enabled === "boolean" ? toggle.enabled : null,
    // 自动召回开关：stateAutoRecall 是用户选择（null = 跟随 profile）。
    autoRecall: cfg.autoRecall === true,
    configAutoRecall: cfg.configAutoRecall !== false,
    stateAutoRecall: typeof toggle.autoRecall === "boolean" ? toggle.autoRecall : null,
    // 不读取、不写入记忆的 Agent 预设（设置页里的「访问关闭」项）。
    excludedAgentPresets: Array.isArray(cfg.excludedAgentPresets) ? [...cfg.excludedAgentPresets] : [],
    stateError: toggle.error || "",
    memoriesRoot: expandHome(cfg.memoriesRoot),
    // 外部只读根（诊断用）：客户端可忽略；列表条目另带 readOnly 标记。
    // tag 与 workspaceId 里的短标识一致，多个外部根同名工作区时可按 tag 对上。
    extraReadRoots: (cfg.extraReadRoots || []).map((x) => ({
      root: expandHome(x.root),
      cwd: x.cwd || "",
      identity: x.identity || "",
      tag: rootTag(expandHome(x.root)),
    })),
    // readOnly/writable 把「主根可写」与「外部只读」拆开：total 仍含只读条目。
    counts: {
      total: scan.total,
      project: scan.project,
      global: scan.global,
      readOnly: scan.readOnly || 0,
      writable: Number.isFinite(scan.writable) ? scan.writable : scan.total - (scan.readOnly || 0),
    },
    page: {
      offset,
      limit: page.limit,
      returned: items.length,
      hasMore: offset + page.limit < scan.total,
      // 显式给下一页起点：客户端不要用 items.length（历史版本在跳过空条目时会重复/死循环）。
      nextOffset: Math.min(offset + page.limit, scan.total),
    },
    items,
  };
}

// POST 只回开关状态，不回记忆列表：切换开关不该同步重扫全库。
export function settingsLightSnapshot(cfg, toggle) {
  return {
    ok: true,
    enabled: cfg.enabled === true,
    configEnabled: cfg.configEnabled !== false,
    stateEnabled: typeof toggle.enabled === "boolean" ? toggle.enabled : null,
    autoRecall: cfg.autoRecall === true,
    configAutoRecall: cfg.configAutoRecall !== false,
    stateAutoRecall: typeof toggle.autoRecall === "boolean" ? toggle.autoRecall : null,
    excludedAgentPresets: Array.isArray(cfg.excludedAgentPresets) ? [...cfg.excludedAgentPresets] : [],
    stateError: toggle.error || "",
  };
}
