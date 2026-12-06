#!/usr/bin/env node
/**
 * audit-runtime-context.mjs — 统计 DSH 会话里 runtime-context 注入的开销与缓存影响
 *
 * 用法：
 *   node tools/audit-runtime-context.mjs <session.v4.jsonl.zstd> [...]
 *   node tools/audit-runtime-context.mjs --dir D:\DeepSeek-DSH\sessions\--D-DeepSeek-Workspace--
 *
 * 只读：不解压落盘、不碰会话文件，仅用 node 内置 zstd 解析（Node >= 22.15 / 24）。
 *
 * 会话文件是「多帧 zstd 拼接」（每帧一个事件批次），所以不能用一次性
 * zstdDecompressSync(整个文件)——只会解出第一帧。这里按 magic 切帧逐个解。
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function readEvents(file) {
  const buf = readFileSync(file)
  const starts = []
  let at = 0
  while ((at = buf.indexOf(MAGIC, at)) !== -1) { starts.push(at); at += 4 }
  let text = ''
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i]
    const e = i + 1 < starts.length ? starts[i + 1] : buf.length
    // 末帧可能带尾部 padding；解析失败就跳过，不影响其余帧
    try { text += zstdDecompressSync(buf.subarray(s, e)).toString('utf8') } catch {}
  }
  return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
}

function audit(file) {
  const evs = readEvents(file)
  let turn = 0, step = 0
  let pendingInjections = null
  let prevStepTime = null
  const steps = []

  for (const e of evs) {
    if (e.type === 'step/start') {
      turn = e.data?.turn ?? turn
      step = e.data?.step ?? step
    }
    if (e.type === 'user/message') {
      const kind = e.data?.source?.kind
      if (kind === 'runtime-context' || kind === 'time-context') {
        const chars = (e.data.content ?? []).map((c) => c.text ?? '').join('').length
        pendingInjections = (pendingInjections ?? []).concat([{ kind, chars }])
      }
    }
    if (e.type === 'assistant/message') {
      const u = e.data?.usage ?? {}
      const inputTokens = u.inputTokens ?? 0
      const cacheReadTokens = u.cacheReadTokens ?? 0
      const prefix = inputTokens + cacheReadTokens
      // 相邻两步的起始时刻差：用于区分「注入导致未命中」和「空闲超时导致未命中」
      const gapMin = prevStepTime === null ? 0 : (e.time - prevStepTime) / 60000
      steps.push({
        turn, step,
        inputTokens, cacheReadTokens,
        hitPct: prefix ? (cacheReadTokens / prefix) * 100 : 0,
        gapMin,
        injections: pendingInjections ?? [],
      })
      pendingInjections = null
      prevStepTime = e.time
    }
  }

  // 快照累积：每次快照是「替换语义」整段重发，旧副本不会从历史里消失
  const snaps = evs.filter(
    (e) => e.type === 'user/message' && e.data?.source?.kind === 'runtime-context',
  )
  const snapSizes = snaps.map(
    (s) => (s.data.content ?? []).map((c) => c.text ?? '').join('').length,
  )
  const snapTotal = snapSizes.reduce((a, b) => a + b, 0)
  const snapLive = snapSizes.at(-1) ?? 0

  // 逐段 diff：哪一段变了才触发重发
  const sectionChanges = []
  let prevSections = new Map()
  for (const s of snaps) {
    const cur = new Map((s.data.source.sections ?? []).map((x) => [x.name, x.text ?? '']))
    const changed = []
    for (const [name, text] of cur) {
      const before = prevSections.get(name)
      if (before === text) continue
      changed.push(before === undefined ? `${name}(NEW)` : `${name}(${text.length - before.length >= 0 ? '+' : ''}${text.length - before.length}c)`)
    }
    for (const name of prevSections.keys()) if (!cur.has(name)) changed.push(`${name}(GONE)`)
    sectionChanges.push({ seq: s.seq, changed })
    prevSections = cur
  }

  const totIn = steps.reduce((a, s) => a + s.inputTokens, 0)
  const totCache = steps.reduce((a, s) => a + s.cacheReadTokens, 0)

  return { file, steps, snaps, snapSizes, snapTotal, snapLive, sectionChanges, totIn, totCache }
}

function report(r) {
  const name = r.file.split(/[\\/]/).slice(-2)[0]
  console.log(`\n===== ${name}`)
  console.log(`steps=${r.steps.length}  overall hit=${((r.totCache / (r.totIn + r.totCache)) * 100).toFixed(2)}%  in=${r.totIn} cacheRead=${r.totCache}`)
  console.log('快照次数:', r.snaps.length, ' 注入字符合计:', r.snapTotal, ' 当前有效:', r.snapLive, ' 过期副本:', r.snapTotal - r.snapLive)
  console.log('\nstep       in    cacheRead   hit%    gapMin   injection')
  for (const s of r.steps) {
    const inj = s.injections.map((x) => `${x.kind}(${x.chars}c)`).join('+')
    // 只打印有注入或明显未命中的步，普通步太占版面
    if (!inj && s.hitPct >= 90) continue
    console.log(
      `t${s.turn}s${String(s.step).padEnd(4)} ${String(s.inputTokens).padStart(7)} ${String(s.cacheReadTokens).padStart(10)}  ${s.hitPct.toFixed(2).padStart(6)}%  ${s.gapMin.toFixed(1).padStart(7)}  ${inj}`,
    )
  }
  const drivers = new Set()
  for (const c of r.sectionChanges.slice(1)) for (const x of c.changed) drivers.add(x.replace(/\(.*/, ''))
  console.log('\n触发重发的段:', [...drivers].join(', ') || '(无)')
  console.log('逐次变化:', r.sectionChanges.map((c) => `#${c.seq}[${c.changed.join(' ')}]`).join(' '))
}

/** 汇总视图：回答「注入到底占多少、掉点归谁」这两个问题 */
function summarize(results) {
  const withMulti = results.filter((r) => r.snaps.length > 1)
  const zcDriven = results.filter((r) =>
    r.sectionChanges.some((c) => c.changed.some((x) => x.startsWith('zcode-memory'))))
  let injMsgs = 0, injChars = 0, staleChars = 0
  for (const r of results) { injMsgs += r.snaps.length; injChars += r.snapTotal; staleChars += r.snapTotal - r.snapLive }

  const totIn = results.reduce((a, r) => a + r.totIn, 0)
  const totCache = results.reduce((a, r) => a + r.totCache, 0)

  // 关键：归因顺序必须是「先判空闲、再判注入」。
  // 因为「空闲很久后的新回合」同样是带注入的（新回合一开头就注入 runtime-context+time-context），
  // 若先按「有注入」归档，就会把缓存 TTL 过期的账算到注入头上——这是最初版汇总的错误归因。
  const IDLE_MIN = 10
  const buckets = {
    cold: { i: 0, c: 0 },          // cacheRead == 0：序列首请求，注定全未命中
    idle: { i: 0, c: 0 },          // 相邻步间隔 > IDLE_MIN：缓存 TTL 已过期
    warmInj: { i: 0, c: 0 },       // 缓存有效 + 有注入 → 注入本身造成的增量
    warmBase: { i: 0, c: 0 },      // 缓存有效 + 无注入
  }
  const counts = { cold: 0, idle: 0, warmInj: 0, warmBase: 0 }
  const idleWithInj = []
  for (const r of results) {
    for (const s of r.steps) {
      const b = s.cacheReadTokens === 0
        ? 'cold'
        : s.gapMin > IDLE_MIN ? 'idle'
        : s.injections.length ? 'warmInj' : 'warmBase'
      buckets[b].i += s.inputTokens
      buckets[b].c += s.cacheReadTokens
      counts[b]++
      if (b === 'idle') idleWithInj.push({ gap: s.gapMin, inj: s.injections.length, hit: s.hitPct })
    }
  }
  const hit = (i, c) => (i + c ? ((c / (i + c)) * 100).toFixed(2) + '%' : 'n/a')

  console.log('\n\n########## 汇总 ##########')
  console.log(`会话数: ${results.length}（含 >1 次快照: ${withMulti.length}，其中由 zcode-memory 驱动: ${zcDriven.length}）`)
  console.log(`runtime-context 注入: ${injMsgs} 次 / ${injChars} 字符；过期副本 ${staleChars} 字符 (${((staleChars / injChars) * 100).toFixed(1)}%)`)
  console.log(`整体命中: ${hit(totIn, totCache)}  (input=${totIn} cacheRead=${totCache})`)
  console.log(`\n按成因归因（先判空闲 >${IDLE_MIN}min，再判注入）：`)
  for (const [k, label] of [['cold', '冷启动'], ['idle', '空闲后重启'], ['warmInj', '热·有注入'], ['warmBase', '热·无注入']]) {
    console.log(`  ${label.padEnd(6)} ${String(counts[k]).padStart(5)} 步  input=${String(buckets[k].i).padStart(9)}  cacheRead=${String(buckets[k].c).padStart(10)}  hit=${hit(buckets[k].i, buckets[k].c)}`)
  }
  // 空闲组里带注入的比例：说明「空闲」和「注入」在事件上高度耦合，不能只按注入分桶
  const idleWithInjCount = idleWithInj.filter((x) => x.inj > 0).length
  console.log(`  空闲组中 ${idleWithInjCount}/${idleWithInj.length} 步同时带注入（故必须先按空闲归因）`)

  const base = buckets.warmBase
  const ideal = base.c / (base.i + base.c)
  const inj = buckets.warmInj
  const withInj = inj.c / (inj.i + inj.c)
  console.log(`\n热步对照（都排除了空闲与冷启动）：`)
  console.log(`  无注入 ${(ideal * 100).toFixed(2)}%  vs  有注入 ${(withInj * 100).toFixed(2)}%  → 注入使该步命中下降 ${((ideal - withInj) * 100).toFixed(2)} 个百分点`)

  // 直接检验「前缀是否完好」：热注入步的未缓存 token 应当 ≈ 注入字符数 × 字符/token 比（≈0.6）。
  // 这里必须用**中位数**而不是合计：合计会被少数「大输入步」主导——那些步的未缓存 token
  // 来自工具结果/图片/长文本（inp 可达 40 万），与注入无关。上一版用合计得出 7.38 token/字符，
  // 纯粹是被这些离群步拉高的，会导出「前缀被打断」的错误结论。
  const warmInjRows = results.flatMap((r) => r.steps.filter(
    (s) => s.cacheReadTokens > 0 && s.gapMin <= IDLE_MIN
      && s.injections.length === 1 && s.injections[0].kind === 'runtime-context'))
  const ratios = warmInjRows
    .filter((s) => s.inputTokens > 0)
    .map((s) => s.inputTokens / s.injections[0].chars)
    .sort((a, b) => a - b)
  if (ratios.length) {
    const med = ratios[Math.floor(ratios.length / 2)]
    const p90 = ratios[Math.floor(ratios.length * 0.9)]
    console.log(`\n前缀完好性检验（只看「仅 runtime-context」的热注入步，n=${ratios.length}）：`)
    console.log(`  未缓存token/注入字符 中位数 ${med.toFixed(2)}，p90 ${p90.toFixed(2)}`)
    console.log('  中位数 ≈0.6 说明这些步里未缓存的几乎只有注入文本本身（纯中文约 0.6 token/字符）；')
    console.log('  p90 之后的离群步是大工具结果/图片步，其未缓存量来自那次工具输出，不归因于注入。')
  }
}

const args = process.argv.slice(2)
const files = []
let summary = false
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dir') {
    const dir = args[++i]
    for (const entry of readdirSync(dir)) {
      const f = join(dir, entry, 'session.v4.jsonl.zstd')
      if (existsSync(f)) files.push(f)
    }
  } else if (args[i] === '--summary') summary = true
  else files.push(args[i])
}
if (!files.length) {
  console.error('用法: node tools/audit-runtime-context.mjs [--summary] <session.v4.jsonl.zstd|--dir DIR> [...]')
  process.exit(1)
}
const results = []
for (const f of files) {
  try {
    const r = audit(f)
    results.push(r)
    if (!summary) report(r)
  } catch (err) { console.error(`跳过 ${f}: ${err.message}`) }
}
if (summary) summarize(results)
