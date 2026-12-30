// 测试用时记录（本机看板 TK-631）：成套运行（check:merge、yarn test、yarn test:slow、yarn e2e）结束时写一份精简记录，
// 供每周精简测试分析慢测试与偶发失败。只是本仓库自己的工具，不属于 Flagship 的功能。
//
// 记录放在 <git common dir>/flagship-test-timings/（所有 worktree 共用、不进 git），一次写入一个 JSON 文件：
// 先写临时文件再改名，多个 worktree 同时写互不影响，不需要锁。写不了只警告，绝不让测试失败。
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

export const DIR_NAME = 'flagship-test-timings'
export const MAX_AGE_DAYS = 60
export const MAX_BYTES = 200 * 1024 * 1024
/** 超过这个时长的用例单独记下名字（失败的用例不论快慢都记）。 */
export const SLOW_CASE_MS = 300

const DAY = 24 * 60 * 60 * 1000
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

/** 记录目录；环境变量 FLAGSHIP_TIMINGS_DIR 可改（测试用）。不是 git 仓库时抛错。 */
export function timingsDir(cwd) {
  return process.env.FLAGSHIP_TIMINGS_DIR || join(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']), DIR_NAME)
}

/** 当前提交；dirty = 有未提交的改动（这样的记录不参与偶发失败判断：同一提交下内容可能不同）。取不到时为空对象。 */
export function gitInfo(cwd) {
  try {
    return { commit: git(cwd, ['rev-parse', 'HEAD']), dirty: git(cwd, ['status', '--porcelain']) !== '' }
  } catch {
    return {}
  }
}

/**
 * 这次运行要不要记、记成哪一种。check:merge 用环境变量 FLAGSHIP_TIMINGS_KIND 指定；
 * 否则只认不带任何过滤参数的整套运行，单独跑某个测试文件不记。
 * @param {'vitest' | 'playwright'} tool
 * @param {readonly string[]} argv process.argv
 */
export function suiteKind(tool, argv, env = process.env) {
  if (env.FLAGSHIP_TIMINGS_KIND) return env.FLAGSHIP_TIMINGS_KIND
  const at = argv.indexOf(tool === 'vitest' ? 'run' : 'test', 2)
  if (at < 0) return undefined
  const rest = argv.slice(at + 1).join(' ')
  if (tool === 'playwright') return rest === '' ? 'e2e' : undefined
  if (rest === '') return 'test'
  return rest === '--project real-process' || rest === '--project=real-process' ? 'test:slow' : undefined
}

/** 要单独列出的用例：失败的，和超过 SLOW_CASE_MS 的。 */
export const notableCases = (cases) => cases.filter((c) => c.state === 'failed' || c.ms > SLOW_CASE_MS)

/** 删掉超过保留期的记录；总大小超限时从最旧的删起。别的进程同时在删，忽略"文件不存在"。 */
export function prune(dir, { now = Date.now(), maxAgeDays = MAX_AGE_DAYS, maxBytes = MAX_BYTES } = {}) {
  const kept = []
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name)
    try {
      const s = statSync(file)
      // 写到一半被停掉留下的临时文件，一天后清掉
      const limit = name.endsWith('.tmp') ? DAY : maxAgeDays * DAY
      if (now - s.mtimeMs > limit) rmSync(file, { force: true })
      else if (name.endsWith('.json')) kept.push({ file, size: s.size })
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
  }
  let total = kept.reduce((n, f) => n + f.size, 0)
  // 文件名以时间开头，排序后即从旧到新；最新的一份总是保留
  for (const f of kept.slice(0, -1)) {
    if (total <= maxBytes) break
    rmSync(f.file, { force: true })
    total -= f.size
  }
}

/**
 * 写一份记录。任何失败都只警告，不抛错。
 * @returns {boolean} 是否写成
 */
export function writeRecord(record, { cwd = process.cwd(), dir, now = Date.now(), warn = (m) => void process.stderr.write(`${m}\n`), ...limits } = {}) {
  try {
    const target = dir ?? timingsDir(cwd)
    mkdirSync(target, { recursive: true })
    const name = `${new Date(record.at).toISOString().replace(/[:.]/g, '-')}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`
    writeFileSync(join(target, `${name}.tmp`), `${JSON.stringify(record)}\n`)
    renameSync(join(target, `${name}.tmp`), join(target, name))
    prune(target, { now, ...limits })
    return true
  } catch (e) {
    warn(`[test-timings] 没能写入用时记录（不影响测试结果）：${e instanceof Error ? e.message : String(e)}`)
    return false
  }
}

/** 读出 since（毫秒时间戳）之后的记录，从旧到新；读不了或内容坏掉的跳过。 */
export function readRecords(dir, since = 0) {
  let names
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort()
  } catch (e) {
    if (e.code === 'ENOENT') return []
    throw e
  }
  const records = []
  for (const name of names) {
    try {
      const r = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (r && r.v === 1 && Date.parse(r.at) >= since) records.push(r)
    } catch {
      // 跳过
    }
  }
  return records.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

export function median(values) {
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

const rank = (map) =>
  [...map.values()]
    .map(({ times, ...rest }) => ({ ...rest, medianMs: times.length > 0 ? Math.round(median(times)) : 0, runs: rest.runs }))
    .sort((a, b) => b.medianMs - a.medianMs || b.failed - a.failed)

/**
 * 汇总。用时只取完整运行的记录；失败次数连中途停掉的也算。
 * 偶发失败 = 同一个提交（没有未提交改动）里某个测试先失败、之后的运行里通过。
 * 用例只有慢的和失败的才记下名字，所以用例的中位数是"超过阈值那些次"的中位数。
 */
export function summarize(records) {
  const files = new Map()
  const cases = new Map()
  const totals = new Map()
  const failedAt = new Map()
  const flaky = new Map()
  const entry = (map, key, init) => map.get(key) ?? map.set(key, { ...init, times: [], runs: 0, failed: 0 }).get(key)

  for (const r of records) {
    // check:merge 的整体用时由它自己记（part: total），里面各次 vitest 运行不重复计
    if (r.complete && (r.kind !== 'check:merge' || r.part === 'total')) entry(totals, r.kind, { kind: r.kind }).times.push(r.durationMs)
    const clean = r.commit && !r.dirty
    for (const f of r.files ?? []) {
      const s = entry(files, f.file, { file: f.file })
      s.runs++
      if (!f.ok) s.failed++
      if (r.complete) s.times.push(f.ms)

      if (!clean) continue
      const bad = new Set((r.cases ?? []).filter((c) => c.file === f.file && c.state === 'failed').map((c) => c.name))
      // 这个提交里之前失败过、这次通过了的
      for (const [key, prior] of failedAt) {
        if (prior.commit !== r.commit || prior.file !== f.file) continue
        const passed = prior.name === undefined ? f.ok : r.complete && !bad.has(prior.name) && (bad.size > 0 || f.ok)
        if (!passed) continue
        flaky.set(key, { commit: r.commit, file: f.file, name: prior.name, failedAt: prior.at, passedAt: r.at })
        failedAt.delete(key)
      }
      if (f.ok) continue
      // 列不出失败用例（加载失败等）时按整个文件记
      for (const name of bad.size > 0 ? bad : [undefined]) {
        const key = JSON.stringify([r.commit, f.file, name ?? null])
        if (!failedAt.has(key)) failedAt.set(key, { commit: r.commit, file: f.file, name, at: r.at })
      }
    }
    for (const c of r.cases ?? []) {
      const s = entry(cases, JSON.stringify([c.file, c.name]), { file: c.file, name: c.name })
      s.runs++
      if (c.state === 'failed') s.failed++
      else if (r.complete) s.times.push(c.ms)
    }
  }
  return {
    records: records.length,
    totals: [...totals.values()].map((t) => ({ kind: t.kind, runs: t.times.length, medianMs: Math.round(median(t.times)) })),
    files: rank(files),
    cases: rank(cases),
    flaky: [...flaky.values()]
  }
}
