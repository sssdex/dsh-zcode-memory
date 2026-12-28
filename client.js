/**
 * dsh-zcode-memory —— Client 半边（设置页）。
 *
 * 只做两件事：
 *   1. 一个总开关：决定记忆功能是否注入上下文 / 自动抽取 / 写入 / 工具可用；
 *   2. 一份只读清单：展示 memoriesRoot 下所有工作区与全局的记忆（分页），点开看正文。
 *
 * 状态存在宿主侧（<memoriesRoot>/_settings.json），通过本插件的
 * `/dsh-zcode-memory-api` 同源路由读写 —— 与 dsh-advisors / dsh-memory-switch 同款做法：
 * 不走 Session 事件，因为这是界面偏好而不是对话内容。
 *
 * 注意：本文件是手写的 `__ModuleLoader__` bundle，**不能** require 宿主的
 * `@deepseek-ai/dsh-client-ui-primitives`（那些包会变，抛错会让整个 slot entry 崩掉）。
 * 控件全部自己写，样式只用 `--dsw-alias-*` 主题 token，类名一律 `dsh-zmem-` 前缀。
 */
window.__ModuleLoader__.load({
  id: 'dsh-zcode-memory',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 从加载本 bundle 的 <script src> 反推子路径部署前缀（同 dsh-advisors）。 */
    const detectAppBase = (doc) => {
      if (!doc) return ''
      const fromPath = (p) => {
        const m = /^(.*?)\/plugins\//.exec(String(p || ''))
        return m ? String(m[1]).replace(/\/+$/, '') : null
      }
      try {
        const src = doc.currentScript && doc.currentScript.src
        if (src) {
          const base = fromPath(new URL(src, doc.baseURI || location.href).pathname)
          if (base !== null) return base
        }
      } catch (e) { /* 非浏览器 */ }
      try {
        for (const el of doc.querySelectorAll('script[src]')) {
          const base = fromPath(new URL(el.src, doc.baseURI || location.href).pathname)
          if (base !== null) return base
        }
      } catch (e) { /* 极简 DOM */ }
      return ''
    }
    const APP_BASE = detectAppBase(typeof document === 'undefined' ? null : document)
    const absAppPath = (u) => {
      const s = String(u == null ? '' : u)
      if (!s || s[0] !== '/' || s[1] === '/') return s
      if (!APP_BASE || s === APP_BASE || s.indexOf(APP_BASE + '/') === 0) return s
      return APP_BASE + s
    }

    const NS = 'dsh-zcode-memory'
    const API = '/dsh-zcode-memory-api'
    const SECTION_ID = 'dsh-zcode-memory'
    const PAGE_SIZE = 200
    const REPO_URL = 'https://github.com/sssdex/dsh-zcode-memory'
    // GitHub mark（16×16 octicon），内联 SVG 是为了零依赖。
    const GITHUB_MARK = 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z'

    /** 页面右上角的仓库链接：Electron 里优先走宿主 openExternal，网页/浏览器交给 target=_blank。 */
    const openRepoLink = (event) => {
      try {
        const native = typeof window === 'undefined' ? null : window.electronNative
        if (native && typeof native.openExternal === 'function') {
          event.preventDefault()
          native.openExternal(REPO_URL)
        }
      } catch (e) { /* 宿主 bridge 不可用，保留默认 target=_blank */ }
    }

    const zh = {
      'section.label': 'ZCode 记忆',
      'page.title': 'ZCode 记忆',
      'page.repoTitle': '在 GitHub 上查看 dsh-zcode-memory',
      'page.repoHint': '喜欢就点个 Star ⭐',
      'page.intro': '这里展示 ZCode / WorkBuddy 的文件式长期记忆：索引常驻上下文，正文按需读取，回合结束后自动抽取；可选的自动召回会在每轮输入后挑几条相关记忆推进上下文。下面的开关控制整套记忆功能。',
      'page.loading': '读取记忆…',
      'page.retry': '重试',
      'page.failed': '读取失败：{message}',
      'page.saveFailed': '保存失败，请重试：{message}',

      'toggle.label': '启用记忆功能',
      'toggle.hint': '开启时：记忆索引注入上下文、回合结束自动抽取、记忆工具可用。关闭后不再注入、不再抽取，记忆工具与直写一律拒绝；记忆文件原样保留，随时可以重新打开。关闭期间产生的对话不会被补抽。',
      'toggle.configDisabled': 'profile 配置里写的是 enabled: false，设置页无法开启记忆功能。要恢复请改 DSH profile 配置。',
      'toggle.pending': '保存中…',
      'toggle.saved': '已保存',
      'toggle.stateOn': '当前：已开启',
      'toggle.stateOff': '当前：已关闭',
      'toggle.preferenceOnBlocked': '偏好：开；但 profile 配置把记忆功能硬关闭了，改回 profile 后生效。',

      'recall.label': '自动召回（ZCode 式）',
      'recall.hint': '开启时：每轮输入后用一个轻量模型调用，从索引里挑最多 5 条明确相关的记忆，把正文作为只读上下文推进下一步；单会话累计最多 61,440 字符，已注入过的不会重复。模型调用失败时退回本地关键词打分。',
      'recall.configDisabled': 'profile 配置里写的是 autoRecall: false，设置页无法开启自动召回。要恢复请改 DSH profile 配置。',
      'recall.stateOn': '当前：已开启',
      'recall.stateOff': '当前：已关闭',
      'recall.pending': '保存中…',
      'recall.masterOff': '总开关关闭时自动召回不会运行。',
      'recall.preferenceOnBlocked': '偏好：开；但 profile 配置把自动召回硬关闭了，改回 profile 后生效。',

      'presets.label': 'Agent 预设记忆访问',
      'presets.hint': '默认所有预设都能读取和写入记忆。关闭某个预设后，该预设的会话不会注入记忆或自动召回，也不会自动抽取写入；memory_* 工具、/memory 命令和直接写入记忆文件都会被拒绝。其它预设不受影响。',
      'presets.allow': '允许 {name} 读取和写入记忆',
      'presets.denied': '已禁止读写',
      'presets.unregistered': '当前注册表未提供',
      'presets.broken': '预设加载异常',
      'presets.empty': '当前没有从 Agent 预设注册表读到可用预设。',

      'list.title': '记忆清单',
      'list.hint': '这里列出所有工作区和全局的记忆，按更新时间倒序；模型注入只覆盖当前工作区（以及按配置开启的全局），所以页面条数可能多于模型可见条数。默认显示最新 200 条，可「加载更多」；点一行展开正文。',
      'list.refresh': '刷新',
      'list.search': '搜索已加载条目的标题、摘要、正文…',
      'list.count': '{total} 条 · 可写 {writable} / 只读 {readOnly} · 项目 {project} / 全局 {global}',
      'list.empty': '还没有任何记忆。开启功能后，对话里的长期事实会自动抽取到这里。',
      'list.noMatch': '没有匹配的记忆。',
      'list.truncated': '正文已截断（全文 {chars} 字符）。',
      'list.root': '记忆目录：{path}',
      'list.loadMore': '加载更多',
      'list.loadingMore': '加载中…',
      'list.pageNote': '已显示最新 {shown} / 共 {total} 条',
      'list.searchNote': '搜索只覆盖已加载的 {shown} 条；更多条目请先“加载更多”。',
      'list.status': '状态文件异常（{code}），当前按 profile 配置运行。',
      'state.symlink': '符号链接',
      'state.not-file': '不是普通文件',
      'state.too-large': '超过 64KB',
      'state.invalid': 'JSON 无效',
      'state.read': '不可读',

      'err.forbidden': '只接受本机同源请求',
      'err.unsupported_media_type': '请求类型不受支持',
      'err.bad_request': '请求参数无效',
      'err.too_large': '请求体过大',
      'err.method_not_allowed': '请求方法不受支持',
      'err.read_failed': '读取记忆失败',
      'err.write_failed': '保存开关失败',
      'err.network': '无法连接本地接口',

      'scope.global': '全局',
      'scope.project': '项目',
      'badge.readOnly': '只读',
      'type.user': '用户',
      'type.feedback': '反馈',
      'type.project': '项目',
      'type.reference': '参考',
    }
    const en = {
      'section.label': 'ZCode Memory',
      'page.title': 'ZCode Memory',
      'page.repoTitle': 'View dsh-zcode-memory on GitHub',
      'page.repoHint': 'Star it on GitHub if you like it',
      'page.intro': 'File-based long-term memory shared with ZCode / WorkBuddy: the index stays in context, bodies are read on demand, and facts are extracted after a turn. Optional auto-recall picks a few relevant memories after each input. The switches below control the feature.',
      'page.loading': 'Reading memories…',
      'page.retry': 'Retry',
      'page.failed': 'Could not load: {message}',
      'page.saveFailed': 'Could not save. Try again: {message}',

      'toggle.label': 'Enable memory',
      'toggle.hint': 'When on: the memory index is injected, facts are auto-extracted after turns, and memory tools are available. When off, nothing is injected or extracted, and memory tools plus direct writes are refused; memory files stay intact and can be re-enabled at any time. Conversations from the off period are not extracted later.',
      'toggle.configDisabled': 'The profile config sets enabled: false, so this page cannot turn memory on. Edit the DSH profile config to restore it.',
      'toggle.pending': 'Saving…',
      'toggle.saved': 'Saved',
      'toggle.stateOn': 'Now: on',
      'toggle.stateOff': 'Now: off',
      'toggle.preferenceOnBlocked': 'Preference: on; the profile config hard-disables memory. It takes effect once the profile is restored.',

      'recall.label': 'Auto-recall (ZCode-style)',
      'recall.hint': 'When on: after each input a lightweight model call picks up to 5 clearly relevant memories from the index and pushes their bodies into the next step as read-only context. Up to 61,440 characters per session; already recalled files are not repeated. If the model call fails it falls back to local keyword scoring.',
      'recall.configDisabled': 'The profile config sets autoRecall: false, so this page cannot turn auto-recall on. Edit the DSH profile config to restore it.',
      'recall.stateOn': 'Now: on',
      'recall.stateOff': 'Now: off',
      'recall.pending': 'Saving…',
      'recall.masterOff': 'Auto-recall does not run while memory is off.',
      'recall.preferenceOnBlocked': 'Preference: on; the profile config hard-disables auto-recall. It takes effect once the profile is restored.',

      'presets.label': 'Memory access by agent preset',
      'presets.hint': 'By default every preset can read and write memory. Turn off a preset to make its sessions skip memory injection and auto-recall, stop auto-extraction writes, and reject memory_* tools, the /memory command, and direct writes to memory files. Other presets are unaffected.',
      'presets.allow': 'Allow {name} to read and write memory',
      'presets.denied': 'Read/write blocked',
      'presets.unregistered': 'Not in current registry',
      'presets.broken': 'Preset failed to load',
      'presets.empty': 'No presets are available from the agent preset registry.',

      'list.title': 'Memories',
      'list.hint': 'Lists workspace and global memories across all workspaces, newest first. Model injection only covers the current workspace (and global when enabled), so this page can show more than the model sees. The newest 200 load first; use “Load more” for older ones. Click a row to read the body.',
      'list.refresh': 'Refresh',
      'list.search': 'Search loaded titles, summaries, bodies…',
      'list.count': '{total} memories · {writable} writable / {readOnly} read-only · {project} project / {global} global',
      'list.empty': 'No memories yet. Once the feature is on, durable facts from conversations are extracted here.',
      'list.noMatch': 'No matching memories.',
      'list.truncated': 'Body truncated ({chars} characters in full).',
      'list.root': 'Memory root: {path}',
      'list.loadMore': 'Load more',
      'list.loadingMore': 'Loading…',
      'list.pageNote': 'Showing the newest {shown} of {total}',
      'list.searchNote': 'Search covers only the loaded {shown} memories; use “Load more” for older ones.',
      'list.status': 'Settings state file is unreadable ({code}); running from the profile config.',
      'state.symlink': 'symlink',
      'state.not-file': 'not a regular file',
      'state.too-large': 'larger than 64KB',
      'state.invalid': 'invalid JSON',
      'state.read': 'unreadable',

      'err.forbidden': 'Only local same-origin requests are accepted',
      'err.unsupported_media_type': 'Unsupported request content type',
      'err.bad_request': 'Invalid request',
      'err.too_large': 'Request body too large',
      'err.method_not_allowed': 'Method not allowed',
      'err.read_failed': 'Could not read memories',
      'err.write_failed': 'Could not save the switch',
      'err.network': 'Cannot reach the local API',

      'scope.global': 'Global',
      'scope.project': 'Project',
      'badge.readOnly': 'Read-only',
      'type.user': 'User',
      'type.feedback': 'Feedback',
      'type.project': 'Project',
      'type.reference': 'Reference',
    }

    const format = (template, values) => String(template).replace(/\{(\w+)\}/g,
      (whole, key) => (values && Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : whole))

    const STATE_CODES = new Set(['symlink', 'not-file', 'too-large', 'invalid', 'read'])
    const stateText = (code, t) => (STATE_CODES.has(code) ? t('state.' + code) : String(code))

    const ERROR_CODES = new Set([
      'forbidden', 'unsupported_media_type', 'bad_request', 'too_large',
      'method_not_allowed', 'read_failed', 'write_failed',
    ])

    const errorText = (error, t) => {
      const code = error && error.code
      if (code && ERROR_CODES.has(code)) return t('err.' + code)
      if (error && error.name === 'TypeError') return t('err.network')
      return error && error.message ? error.message : String(error)
    }

    const CSS = `
.dsh-zmem-page{display:flex;flex-direction:column;gap:20px;padding:4px 0 8px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
.dsh-zmem-pageHead{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dsh-zmem-page h2{margin:0;font-size:16px;line-height:24px;font-weight:600}
.dsh-zmem-repo{display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border:1px solid transparent;border-radius:999px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;text-decoration:none;transition:color .12s ease,border-color .12s ease,background .12s ease}
.dsh-zmem-repo:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-l1)}
.dsh-zmem-repo:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dsh-zmem-repoIcon{flex:none;width:16px;height:16px;fill:currentColor}
.dsh-zmem-repoText{white-space:nowrap}
.dsh-zmem-intro{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;max-width:64ch}
.dsh-zmem-card{display:flex;flex-direction:column;gap:12px;padding:14px 16px;border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2));border-radius:10px;background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-l1))}
.dsh-zmem-cardHead{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}
.dsh-zmem-cardTitle{font-weight:600}
.dsh-zmem-cardHint{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;max-width:64ch}
.dsh-zmem-switch{position:relative;flex:0 0 auto;box-sizing:border-box;width:36px;height:20px;padding:2px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l3);cursor:pointer}
.dsh-zmem-switch[aria-checked=true]{background:var(--dsw-alias-brand-primary)}
.dsh-zmem-switch:disabled{cursor:default;opacity:.5}
.dsh-zmem-switch:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.dsh-zmem-switch[aria-checked=false] .dsh-zmem-thumb{background:var(--dsw-alias-switch-thumb)}
.dsh-zmem-switch[aria-checked=true] .dsh-zmem-thumb{transform:translate(16px)}
.dsh-zmem-thumb{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-primary-foreground);transition:transform .12s ease}

.dsh-zmem-toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dsh-zmem-count{color:var(--dsw-alias-label-secondary);font-size:12px;font-variant-numeric:tabular-nums}
.dsh-zmem-refresh{padding:3px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}
.dsh-zmem-refresh:hover:not(:disabled){border-color:var(--dsw-alias-border-l3)}
.dsh-zmem-refresh:disabled{opacity:.6;cursor:default}
.dsh-zmem-refresh:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dsh-zmem-search{box-sizing:border-box;width:100%;padding:7px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-l1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;outline:none}
.dsh-zmem-search::placeholder{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}
.dsh-zmem-search:focus-visible{border-color:var(--dsw-alias-brand-primary)}

.dsh-zmem-list{display:flex;flex-direction:column;gap:2px;max-height:min(52vh,520px);overflow-y:auto;padding:2px;border-top:1px solid var(--dsw-alias-separator-primary,var(--dsw-alias-border-l1))}
.dsh-zmem-item{display:flex;flex-direction:column;border:1px solid transparent;border-radius:8px}
.dsh-zmem-item:has(.dsh-zmem-itemHead:hover){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10))}
.dsh-zmem-item:has(.dsh-zmem-itemHead:focus-visible){outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.dsh-zmem-itemHead{display:flex;flex-direction:column;gap:4px;padding:9px 10px;border-radius:8px;cursor:pointer}
.dsh-zmem-itemHead:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.dsh-zmem-itemTop{display:flex;align-items:baseline;gap:8px;min-width:0}
.dsh-zmem-itemTitle{font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-zmem-badge{flex:none;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font-size:10px;line-height:16px;font-weight:400}
.dsh-zmem-badgeGlobal{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-label-primary))}
.dsh-zmem-badgeRo{border-style:dashed}
.dsh-zmem-date{flex:none;margin-left:auto;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:11px;font-variant-numeric:tabular-nums}
.dsh-zmem-desc{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dsh-zmem-rel{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:11px;line-height:16px}
.dsh-zmem-bodyWrap{display:flex;flex-direction:column;gap:4px;padding:0 10px 10px}
.dsh-zmem-body{margin:0;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-l2,var(--dsw-alias-bg-l1));color:var(--dsw-alias-label-primary);font:12px/1.6 "Cascadia Code",Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:280px;overflow:auto}
.dsh-zmem-body:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dsh-zmem-trunc{margin:0;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:11px}
.dsh-zmem-empty{padding:18px 10px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:12px}
.dsh-zmem-root{margin:0;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:11px;overflow-wrap:anywhere}
.dsh-zmem-more{display:flex;align-items:center;justify-content:center;gap:8px;padding:10px 0 2px}
.dsh-zmem-moreBtn{padding:4px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}
.dsh-zmem-moreBtn:hover:not(:disabled){border-color:var(--dsw-alias-border-l3)}
.dsh-zmem-moreBtn:disabled{opacity:.6;cursor:default}
.dsh-zmem-note{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:11px}

.dsh-zmem-presetList{display:flex;flex-direction:column;margin:0;padding:0;list-style:none}
.dsh-zmem-presetRow{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:9px 2px;border-top:1px solid var(--dsw-alias-separator-primary,var(--dsw-alias-border-l1))}
.dsh-zmem-presetRow:first-child{border-top:0}
.dsh-zmem-presetText{display:flex;flex-direction:column;gap:2px;min-width:0}
.dsh-zmem-presetName{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-weight:600}
.dsh-zmem-presetId{color:var(--dsw-alias-label-secondary);font:11px/16px "Cascadia Code",Consolas,monospace;overflow-wrap:anywhere}
.dsh-zmem-presetDesc{margin:0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;overflow-wrap:anywhere}
.dsh-zmem-presetDenied{color:var(--dsw-alias-state-error-primary)}

.dsh-zmem-status{font-size:11px;color:var(--dsw-alias-label-secondary);min-height:16px}
.dsh-zmem-error{color:var(--dsw-alias-state-error-primary)}
.dsh-zmem-banner{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-l2);color:var(--dsw-alias-label-secondary);font-size:12px}
.dsh-zmem-retry{padding:2px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}
`

    function installStyle() {
      const el = document.createElement('style')
      el.setAttribute('data-dsh-zcode-memory', '')
      el.textContent = CSS
      document.head.appendChild(el)
      return el
    }

    async function fetchState(offset, limit) {
      const res = await fetch(`${absAppPath(API)}?offset=${offset}&limit=${limit}`, {
        headers: { Accept: 'application/json' },
      })
      const body = await res.json().catch(() => null)
      if (!res.ok || !body || body.ok !== true) {
        const error = new Error((body && body.error) || `HTTP ${res.status}`)
        error.code = body && body.code
        throw error
      }
      return body
    }

    async function postState(patch) {
      const res = await fetch(absAppPath(API), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok || !body || body.ok !== true) {
        const error = new Error((body && body.error) || `HTTP ${res.status}`)
        error.code = body && body.code
        throw error
      }
      return body
    }

    const itemKey = (it) => `${it.scope}\u0000${it.workspaceId}\u0000${it.rel || it.slug}`
    const hashKey = (s) => {
      let n = 5381
      for (let i = 0; i < s.length; i += 1) n = ((n << 5) + n + s.charCodeAt(i)) >>> 0
      return n.toString(16)
    }

    function MemoryItem(props) {
      const { it, open, onToggle, t } = props
      const key = itemKey(it)
      const bodyId = `dsh-zmem-body-${hashKey(key)}`
      const scopeLabel = it.scope === 'global'
        // 外部 global 与主根 global 原本都只显示「全局」，来源（含只读标记）会被丢掉。
        ? (it.workspace ? `${t('scope.global')} · ${it.workspace}` : t('scope.global'))
        : (it.workspace || t('scope.project'))
      const typeLabel = it.type
        ? (zh['type.' + it.type] !== undefined ? t('type.' + it.type) : String(it.type))
        : ''
      const nested = String(it.rel || '').includes('/')
      return h('div', { className: 'dsh-zmem-item' }, [
        h('div', {
          key: 'head',
          role: 'button',
          tabIndex: 0,
          className: 'dsh-zmem-itemHead',
          'aria-expanded': open ? 'true' : 'false',
          // 折叠时不渲染正文节点，aria-controls 只能在展开时指向真实存在的 id。
          'aria-controls': open ? bodyId : undefined,
          title: it.name ? `${it.title} (${it.name})` : it.title,
          onClick: onToggle,
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onToggle()
            }
          },
        }, [
          h('div', { key: 'top', className: 'dsh-zmem-itemTop' }, [
            h('span', { key: 't', className: 'dsh-zmem-itemTitle' }, it.title || it.name || it.slug),
            h('span', {
              key: 's',
              className: it.scope === 'global' ? 'dsh-zmem-badge dsh-zmem-badgeGlobal' : 'dsh-zmem-badge',
            }, scopeLabel),
            it.readOnly === true
              ? h('span', { key: 'ro', className: 'dsh-zmem-badge dsh-zmem-badgeRo' }, t('badge.readOnly'))
              : null,
            typeLabel ? h('span', { key: 'ty', className: 'dsh-zmem-badge' }, typeLabel) : null,
            h('span', { key: 'd', className: 'dsh-zmem-date' }, it.updated || ''),
          ]),
          it.description
            ? h('div', { key: 'desc', className: 'dsh-zmem-desc' }, it.description)
            : null,
          nested ? h('div', { key: 'rel', className: 'dsh-zmem-rel' }, it.rel) : null,
        ]),
        open
          ? h('div', { key: 'body', id: bodyId, className: 'dsh-zmem-bodyWrap' }, [
              h('pre', { key: 'pre', className: 'dsh-zmem-body', tabIndex: 0 }, it.body || ''),
              it.truncated
                ? h('div', { key: 'tr', className: 'dsh-zmem-trunc' }, t('list.truncated', { chars: it.chars }))
                : null,
            ])
          : null,
      ])
    }

    function MemorySettingsPage(props) {
      const { t } = props
      const [view, setView] = React.useState(null)
      const [failure, setFailure] = React.useState('')
      const [pending, setPending] = React.useState(false)
      const [saved, setSaved] = React.useState(false)
      const [query, setQuery] = React.useState('')
      const [openKey, setOpenKey] = React.useState('')
      const [loadingMore, setLoadingMore] = React.useState(false)
      const reqRef = React.useRef(0)
      const mounted = React.useRef(true)
      const viewRef = React.useRef(null)
      viewRef.current = view

      React.useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
      }, [])

      const load = React.useCallback((mode) => {
        const id = (reqRef.current += 1)
        const more = mode === 'more'
        if (more) setLoadingMore(true)
        else {
          setLoadingMore(false)
          setFailure('')
          setSaved(false)
        }
        const offset = more && viewRef.current
          ? (Number(viewRef.current.page?.nextOffset) || viewRef.current.items.length)
          : 0
        fetchState(offset, PAGE_SIZE).then((body) => {
          if (!mounted.current || id !== reqRef.current) return
          setView((prev) => (more && prev
            // 追加页只合并列表字段：开关状态以最后一次 GET/POST 为准，
            // 不让慢到的分页响应把 enabled/stateError 改回旧值。
            ? {
                ...prev,
                counts: body.counts,
                page: body.page,
                // 外部只读库可能正被 ZCode 实时写入：offset 翻页在两次请求间会重复/跳过。
                // 按 key 合并去重，保留先到的条目。
                items: (() => {
                  const seen = new Set()
                  const out = []
                  for (const it of [...prev.items, ...body.items]) {
                    const k = `${it.scope}\u0000${it.workspaceId}\u0000${it.rel}`
                    if (seen.has(k)) continue
                    seen.add(k)
                    out.push(it)
                  }
                  return out
                })(),
              }
            : body))
          setFailure('')
        }, (error) => {
          if (!mounted.current || id !== reqRef.current) return
          setFailure(t('page.failed', { message: errorText(error, t) }))
        }).finally(() => {
          if (mounted.current && id === reqRef.current) setLoadingMore(false)
        })
      }, [t])

      React.useEffect(() => { load('reset') }, [])

      // 开关位置显示「已保存的偏好」（有就优先）：profile 压着时用有效值会让开关
      // 永远回不到用户的选择（点一下又发同一个值）。
      const enabledChecked = view !== null && (typeof view.stateEnabled === 'boolean' ? view.stateEnabled : view.enabled === true)
      const recallChecked = view !== null && (typeof view.stateAutoRecall === 'boolean' ? view.stateAutoRecall : view.autoRecall === true)

      const toggle = () => {
        if (pending || view === null || view.configEnabled === false) return
        // 开关也占用同一个请求代际：在途的刷新/加载更多返回后不能再覆盖开关状态。
        const id = (reqRef.current += 1)
        const next = !enabledChecked
        setPending(true)
        setSaved(false)
        setFailure('')
        // 不做乐观更新：接口在本地，等真实有效值回填；被 profile 硬关闭时也能如实显示。
        postState({ enabled: next }).then((body) => {
          if (!mounted.current || id !== reqRef.current) return
          setView((prev) => (prev ? { ...prev, ...body } : prev))
          setSaved(true)
        }, (error) => {
          if (!mounted.current || id !== reqRef.current) return
          setFailure(t('page.saveFailed', { message: errorText(error, t) }))
        }).finally(() => {
          if (mounted.current) {
            setPending(false)
            // toggle 递增了 reqRef，可能让在途 load-more 的 finally 变成 stale；
            // 这里兜底复位，否则「加载更多」会永久停在“加载中…”。
            setLoadingMore(false)
          }
        })
      }

      const toggleRecall = () => {
        if (pending || view === null || view.configAutoRecall === false) return
        const id = (reqRef.current += 1)
        // 以「已保存的偏好」为基准：profile 硬关时偏好仍可能是 true，用有效值会永远点不回来。
        const current = typeof view.stateAutoRecall === 'boolean' ? view.stateAutoRecall : view.autoRecall === true
        const next = !current
        setPending(true)
        setSaved(false)
        setFailure('')
        postState({ autoRecall: next }).then((body) => {
          if (!mounted.current || id !== reqRef.current) return
          setView((prev) => (prev ? { ...prev, ...body } : prev))
          setSaved(true)
        }, (error) => {
          if (!mounted.current || id !== reqRef.current) return
          setFailure(t('page.saveFailed', { message: errorText(error, t) }))
        }).finally(() => {
          if (mounted.current) {
            setPending(false)
            setLoadingMore(false)
          }
        })
      }

      // Agent 预设访问开关：switch 打开 = 允许读写，关闭 = 加入 excludedAgentPresets。
      // 不新增 useState，沿用 pending/saved/failure 与 reqRef 请求代际，避免在途 GET 覆盖新状态。
      const togglePreset = (presetId) => {
        const current = viewRef.current
        if (pending || current === null) return
        const id = (reqRef.current += 1)
        const excluded = Array.isArray(current.excludedAgentPresets) ? current.excludedAgentPresets : []
        const next = excluded.includes(presetId)
          ? excluded.filter((x) => x !== presetId)
          : [...excluded, presetId]
        setPending(true)
        setSaved(false)
        setFailure('')
        postState({ excludedAgentPresets: next }).then((body) => {
          if (!mounted.current || id !== reqRef.current) return
          setView((prev) => (prev ? { ...prev, ...body } : prev))
          setSaved(true)
        }, (error) => {
          if (!mounted.current || id !== reqRef.current) return
          setFailure(t('page.saveFailed', { message: errorText(error, t) }))
        }).finally(() => {
          if (mounted.current) {
            setPending(false)
            setLoadingMore(false)
          }
        })
      }

      if (failure !== '' && view === null) {
        return h('div', { className: 'dsh-zmem-page' }, [
          h('div', { key: 'banner', className: 'dsh-zmem-banner' }, [
            h('span', { key: 'text', className: 'dsh-zmem-error' }, failure),
            h('button', { key: 'retry', type: 'button', className: 'dsh-zmem-retry', onClick: () => load('reset') },
              t('page.retry')),
          ]),
        ])
      }
      if (view === null) {
        return h('div', { className: 'dsh-zmem-page' }, [
          h('p', { key: 'loading', className: 'dsh-zmem-intro' }, t('page.loading')),
        ])
      }

      const items = Array.isArray(view.items) ? view.items : []
      const total = Number(view.counts?.total) || items.length
      const needle = query.trim().toLowerCase()
      const shown = needle === ''
        ? items
        : items.filter((it) => [it.title, it.name, it.description, it.body, it.workspace, it.type, it.rel]
            .some((v) => String(v || '').toLowerCase().indexOf(needle) >= 0))
      const hasMore = view.page?.hasMore === true
      const status = failure !== '' ? failure : saved ? t('toggle.saved') : ''
      const stateLine = pending
        ? t('toggle.pending')
        : view.enabled === true
          ? t('toggle.stateOn')
          : view.configEnabled === false && view.stateEnabled === true
            ? t('toggle.preferenceOnBlocked')
            : t('toggle.stateOff')
      const recallStateLine = pending
        ? t('recall.pending')
        : view.enabled !== true && view.autoRecall === true
          ? t('recall.masterOff')
          : view.autoRecall === true
            ? t('recall.stateOn')
            : view.configAutoRecall === false && view.stateAutoRecall === true
              ? t('recall.preferenceOnBlocked')
              : t('recall.stateOff')

      const excludedPresets = Array.isArray(view.excludedAgentPresets) ? view.excludedAgentPresets : []
      const excludedPresetSet = new Set(excludedPresets)
      const registeredPresets = Array.isArray(view.availableAgentPresets) ? view.availableAgentPresets : []
      const registeredPresetIds = new Set(registeredPresets.map((p) => p.id))
      // 已保存但注册表里暂时没有的 ID 也要显示（否则用户没地方把它加回来）。
      const presetRows = [
        ...registeredPresets.map((p) => ({
          id: String(p.id),
          name: p.name ? String(p.name) : String(p.id),
          description: p.description ? String(p.description) : '',
          broken: p.broken === true,
          unregistered: false,
        })),
        ...excludedPresets.filter((id) => !registeredPresetIds.has(id)).map((id) => ({
          id: String(id),
          name: String(id),
          description: '',
          broken: false,
          unregistered: true,
        })),
      ]

      return h('div', { className: 'dsh-zmem-page' }, [
        h('div', { key: 'head', className: 'dsh-zmem-pageHead' }, [
          h('h2', { key: 'title' }, t('page.title')),
          h('a', {
            key: 'repo',
            className: 'dsh-zmem-repo',
            href: REPO_URL,
            target: '_blank',
            rel: 'noopener noreferrer',
            title: t('page.repoTitle'),
            'aria-label': t('page.repoTitle'),
            onClick: openRepoLink,
          }, [
            h('svg', {
              key: 'icon',
              className: 'dsh-zmem-repoIcon',
              viewBox: '0 0 16 16',
              width: 16,
              height: 16,
              fill: 'currentColor',
              'aria-hidden': 'true',
              focusable: 'false',
            }, h('path', { key: 'mark', d: GITHUB_MARK })),
            h('span', { key: 'hint', className: 'dsh-zmem-repoText' }, t('page.repoHint')),
          ]),
        ]),
        h('p', { key: 'intro', className: 'dsh-zmem-intro' }, t('page.intro')),

        // ---- 总开关 ----
        h('section', { key: 'toggle', className: 'dsh-zmem-card' }, [
          h('div', { key: 'head', className: 'dsh-zmem-cardHead' }, [
            h('div', { key: 'copy' }, [
              h('div', { key: 'title', className: 'dsh-zmem-cardTitle' }, t('toggle.label')),
              h('p', { key: 'hint', className: 'dsh-zmem-cardHint' }, t('toggle.hint')),
              view.configEnabled === false
                ? h('p', { key: 'cfg', className: 'dsh-zmem-cardHint dsh-zmem-error' }, t('toggle.configDisabled'))
                : null,
              view.stateError
                ? h('p', { key: 'stateError', className: 'dsh-zmem-cardHint dsh-zmem-error' },
                    t('list.status', { code: stateText(view.stateError, t) }))
                : null,
            ]),
            h('button', {
              key: 'switch',
              type: 'button',
              role: 'switch',
              'aria-checked': enabledChecked ? 'true' : 'false',
              'aria-label': t('toggle.label'),
              className: 'dsh-zmem-switch',
              disabled: pending || view.configEnabled === false,
              onClick: toggle,
            }, h('span', { key: 'thumb', className: 'dsh-zmem-thumb', 'aria-hidden': 'true' })),
          ]),
          h('p', { key: 'state', className: 'dsh-zmem-cardHint' }, stateLine),
        ]),

        // ---- 自动召回（ZCode 式）----
        h('section', { key: 'recall', className: 'dsh-zmem-card' }, [
          h('div', { key: 'head', className: 'dsh-zmem-cardHead' }, [
            h('div', { key: 'copy' }, [
              h('div', { key: 'title', className: 'dsh-zmem-cardTitle' }, t('recall.label')),
              h('p', { key: 'hint', className: 'dsh-zmem-cardHint' }, t('recall.hint')),
              view.configAutoRecall === false
                ? h('p', { key: 'cfg', className: 'dsh-zmem-cardHint dsh-zmem-error' }, t('recall.configDisabled'))
                : null,
              view.enabled !== true
                ? h('p', { key: 'masterOff', className: 'dsh-zmem-cardHint' }, t('recall.masterOff'))
                : null,
            ]),
            h('button', {
              key: 'switch',
              type: 'button',
              role: 'switch',
              'aria-checked': recallChecked ? 'true' : 'false',
              'aria-label': t('recall.label'),
              className: 'dsh-zmem-switch',
              // 主开关关闭时仍允许保存偏好（重新打开记忆后生效）；只有 profile 硬关才禁用。
              disabled: pending || view.configAutoRecall === false,
              onClick: toggleRecall,
            }, h('span', { key: 'thumb', className: 'dsh-zmem-thumb', 'aria-hidden': 'true' })),
          ]),
          h('p', { key: 'state', className: 'dsh-zmem-cardHint' }, recallStateLine),
        ]),

        // ---- 按 Agent 预设隔离记忆读写 ----
        h('section', { key: 'presets', className: 'dsh-zmem-card' }, [
          h('div', { key: 'copy' }, [
            h('div', { key: 'title', className: 'dsh-zmem-cardTitle' }, t('presets.label')),
            h('p', { key: 'hint', className: 'dsh-zmem-cardHint' }, t('presets.hint')),
          ]),
          presetRows.length === 0
            ? h('p', { key: 'empty', className: 'dsh-zmem-cardHint' }, t('presets.empty'))
            : h('ul', { key: 'list', className: 'dsh-zmem-presetList' }, presetRows.map((p) => {
                const blocked = excludedPresetSet.has(p.id)
                return h('li', { key: p.id, className: 'dsh-zmem-presetRow' }, [
                  h('div', { key: 'text', className: 'dsh-zmem-presetText' }, [
                    h('div', { key: 'name', className: 'dsh-zmem-presetName' }, [
                      h('span', { key: 'label' }, p.name),
                      blocked
                        ? h('span', { key: 'denied', className: 'dsh-zmem-badge dsh-zmem-presetDenied' }, t('presets.denied'))
                        : null,
                      p.unregistered
                        ? h('span', { key: 'unreg', className: 'dsh-zmem-badge' }, t('presets.unregistered'))
                        : null,
                      p.broken
                        ? h('span', { key: 'broken', className: 'dsh-zmem-badge dsh-zmem-presetDenied' }, t('presets.broken'))
                        : null,
                    ]),
                    p.name !== p.id
                      ? h('code', { key: 'id', className: 'dsh-zmem-presetId' }, p.id)
                      : null,
                    p.description
                      ? h('p', { key: 'desc', className: 'dsh-zmem-presetDesc' }, p.description)
                      : null,
                  ]),
                  h('button', {
                    key: 'switch',
                    type: 'button',
                    role: 'switch',
                    'aria-checked': blocked ? 'false' : 'true',
                    'aria-label': t('presets.allow', { name: p.name }),
                    className: 'dsh-zmem-switch',
                    disabled: pending,
                    onClick: () => togglePreset(p.id),
                  }, h('span', { key: 'thumb', className: 'dsh-zmem-thumb', 'aria-hidden': 'true' })),
                ])
              })),
        ]),

        // ---- 记忆清单 ----
        h('section', { key: 'list', className: 'dsh-zmem-card' }, [
          h('div', { key: 'head', className: 'dsh-zmem-cardHead' }, [
            h('div', { key: 'copy' }, [
              h('div', { key: 'title', className: 'dsh-zmem-cardTitle' }, t('list.title')),
              h('p', { key: 'hint', className: 'dsh-zmem-cardHint' }, t('list.hint')),
            ]),
            h('button', {
              key: 'refresh',
              type: 'button',
              className: 'dsh-zmem-refresh',
              disabled: pending,
              onClick: () => load('reset'),
            }, t('list.refresh')),
          ]),
          h('div', { key: 'bar', className: 'dsh-zmem-toolbar' }, [
            h('span', { key: 'count', className: 'dsh-zmem-count' }, t('list.count', {
              total,
              project: view.counts?.project ?? '0',
              global: view.counts?.global ?? '0',
              readOnly: view.counts?.readOnly ?? '0',
              writable: view.counts?.writable ?? String(Math.max(0, total - (Number(view.counts?.readOnly) || 0))),
            })),
            h('p', { key: 'root', className: 'dsh-zmem-root' }, t('list.root', { path: view.memoriesRoot || '' })),
          ]),
          h('input', {
            key: 'search',
            type: 'search',
            className: 'dsh-zmem-search',
            placeholder: t('list.search'),
            'aria-label': t('list.search'),
            value: query,
            onChange: (event) => setQuery(event.target.value),
          }),
          h('div', { key: 'items', className: 'dsh-zmem-list' },
            shown.length === 0
              ? h('div', { key: 'empty', className: 'dsh-zmem-empty' },
                  items.length === 0 ? t('list.empty') : t('list.noMatch'))
              : shown.map((it) => {
                  const key = itemKey(it)
                  return h(MemoryItem, {
                    key,
                    it,
                    open: openKey === key,
                    onToggle: () => setOpenKey(openKey === key ? '' : key),
                    t,
                  })
                })),
          h('div', { key: 'more', className: 'dsh-zmem-more' }, [
            hasMore
              ? h('button', {
                  key: 'moreBtn',
                  type: 'button',
                  className: 'dsh-zmem-moreBtn',
                  disabled: loadingMore || pending,
                  onClick: () => load('more'),
                }, loadingMore ? t('list.loadingMore') : t('list.loadMore'))
              : null,
            hasMore
              ? h('span', { key: 'note', className: 'dsh-zmem-note' },
                  needle === ''
                    ? t('list.pageNote', { shown: items.length, total })
                    : t('list.searchNote', { shown: items.length }))
              : null,
          ]),
        ]),

        h('p', {
          key: 'status',
          className: failure === '' ? 'dsh-zmem-status' : 'dsh-zmem-status dsh-zmem-error',
          role: failure === '' ? 'status' : 'alert',
        }, status),
      ])
    }

    function apply(ctx) {
      const styleEl = installStyle()
      ctx.effect(() => () => { styleEl.remove() }, 'dsh-zcode-memory: styles')
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-zcode-memory: dictionaries')

      const t = (key, values) => format(ctx.locale.bind(NS)(key), values)
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: SECTION_ID,
        // 排在「顾问」(82) 之后，与其它插件页连成一块。
        order: 83,
        label: () => t('section.label'),
        locale: NS,
      }, MemorySettingsPage))
    }

    return { inject: ['slots', 'locale'], apply }
  },
})
