/** 验证 agent 选测试的结果：解析、核对文件是否存在，补上不能漏的。 */
import type { VerifyTestGroup } from '../../shared/mergeChecks'
import { globToRegExp } from '../../shared/review/reviewDiff'
import type { VerifyPick, VerifySkip } from '../../shared/verify'

const REASON_MAX = 300

/** 每组里可选的测试文件；一个文件只算进第一个命中的组。 */
export interface TestList {
  group: VerifyTestGroup
  files: string[]
}

export function listTests(groups: readonly VerifyTestGroup[], files: readonly string[]): TestList[] {
  const left = new Set(files)
  return groups.map((group) => {
    const rules = group.files.map(globToRegExp)
    const mine = [...left].filter((f) => rules.some((r) => r.test(f)))
    for (const f of mine) left.delete(f)
    return { group, files: mine.sort() }
  })
}

/** 参考命令的输出里，整行就是某个测试文件的才算。 */
export function parseReference(output: string, tests: readonly TestList[]): string[] {
  const known = new Set(tests.flatMap((t) => t.files))
  return [...new Set(output.split('\n').map((l) => l.trim()))].filter((l) => known.has(l)).sort()
}

export interface RawSelection {
  tests: VerifySkip[]
  skipped: VerifySkip[]
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function items(v: unknown, key: string): VerifySkip[] {
  if (!Array.isArray(v)) throw new Error(`缺少 ${key} 数组`)
  return v.map((x: unknown) => {
    const files = isRecord(x) ? x['files'] : undefined
    if (!isRecord(x) || !Array.isArray(files) || files.length === 0 || !files.every((f): f is string => typeof f === 'string' && f.trim() !== '')) throw new Error(`${key} 的元素要有 files 数组`)
    const reason = typeof x['reason'] === 'string' ? x['reason'].trim() : ''
    return { files: files.map((f) => f.trim().replace(/^\.\//, '')), reason: reason.slice(0, REASON_MAX) }
  })
}

/** 模型回复里的 JSON（允许包在代码块里或前后有说明）；格式不对抛错。 */
export function parseSelection(text: string): RawSelection {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('回复里没有 JSON')
  const v: unknown = JSON.parse(text.slice(start, end + 1))
  if (!isRecord(v)) throw new Error('回复不是 JSON 对象')
  return { tests: items(v['tests'], 'tests'), skipped: v['skipped'] === undefined ? [] : items(v['skipped'], 'skipped') }
}

/**
 * 换成具体的测试文件。选了不存在的、或一个也没选，抛错（改跑完整的合并检查）。
 * 不存在的测试在 memory 里原样写着的，是 memory 过时（测试改名或删掉了）：不算选错，忽略并记下来。
 * 补上：上次验证没通过的测试；参考结果里没选、也没写理由的。
 */
export function resolveSelection(raw: RawSelection, tests: readonly TestList[], reference: readonly string[], failedBefore: readonly string[], memory = ''): { tests: VerifyPick[]; skipped: VerifySkip[] } {
  const all = tests.flatMap((t) => t.files)
  const known = new Set(all)
  const picks = new Map<string, VerifyPick>()
  const stale = new Set<string>()
  for (const { files, reason } of raw.tests) {
    for (const f of files) {
      // 先按文件名认：文件名里可能有 [ ] 之类的字符
      const rule = known.has(f) ? undefined : /[*?]/.test(f) ? globToRegExp(f) : null
      const hit = rule === undefined ? [f] : rule === null ? [] : all.filter((x) => rule.test(x))
      if (hit.length === 0 && memory.includes(f)) stale.add(f)
      else if (hit.length === 0) throw new Error(`选了不存在的测试：${f}`)
      for (const file of hit) if (!picks.has(file)) picks.set(file, { file, reason })
    }
  }
  if (picks.size === 0) throw new Error('一个测试也没有选')
  const add = (file: string, reason: string): void => {
    if (known.has(file) && !picks.has(file)) picks.set(file, { file, reason, auto: true })
  }
  for (const f of failedBefore) add(f, '这个任务上次验证时没通过')
  const skipped = raw.skipped.filter((s) => s.reason !== '')
  const rules = skipped.flatMap((s) => s.files).map((f) => ({ f, re: globToRegExp(f) }))
  for (const f of reference) if (!rules.some((r) => r.f === f || r.re.test(f))) add(f, '现有规则选了它，验证 agent 没有选也没写理由')
  if (stale.size > 0) skipped.push({ files: [...stale], reason: 'memory 里写着它，但现在没有这个测试：请更新 memory' })
  return { tests: all.flatMap((f) => picks.get(f) ?? []), skipped }
}
