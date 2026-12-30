import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_AGE_DAYS, readRecords, suiteKind, summarize, writeRecord, type FileTiming, type TimingRecord } from '../../scripts/test-timings-lib.mjs'
import timingsReporter from '../../scripts/test-timings-vitest.mjs'

/** 测试用时记录（本机看板 TK-631）。 */
const NOW = Date.parse('2026-12-30T12:00:00.000Z')
let dir: string
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'fl-timings-')), 'records')
})
afterEach(() => rmSync(join(dir, '..'), { recursive: true, force: true }))

const file = (name: string, ms: number, ok = true): FileTiming => ({ file: name, ms, tests: 2, passed: ok ? 2 : 1, failed: ok ? 0 : 1, ok })
const record = (over: Partial<TimingRecord> = {}): TimingRecord => ({ v: 1, at: new Date(NOW).toISOString(), kind: 'test', commit: 'abc', dirty: false, durationMs: 1000, complete: true, ok: true, files: [], cases: [], ...over })
const at = (minutes: number): string => new Date(NOW + minutes * 60_000).toISOString()

describe('记不记', () => {
  const vitest = (...args: string[]) => suiteKind('vitest', ['node', 'vitest.mjs', ...args], {})
  const playwright = (...args: string[]) => suiteKind('playwright', ['node', 'cli.js', ...args], {})

  it('只记整套运行；单独跑某个测试文件不记', () => {
    expect(vitest('run')).toBe('test')
    expect(vitest('run', '--project', 'real-process')).toBe('test:slow')
    expect(vitest('run', 'tests/main/a.test.ts')).toBeUndefined()
    expect(vitest('run', '--project', 'unit')).toBeUndefined()
    expect(vitest()).toBeUndefined()
    expect(playwright('test')).toBe('e2e')
    expect(playwright('test', 'e2e/a.spec.ts')).toBeUndefined()
  })

  it('check:merge 指定了种类时，带文件列表也记', () => {
    expect(suiteKind('vitest', ['node', 'vitest.mjs', 'run', 'tests/a.test.ts'], { FLAGSHIP_TIMINGS_KIND: 'check:merge' })).toBe('check:merge')
  })
})

describe('写入与清理', () => {
  it('一次一个文件，读回来内容一致，按时间排序；坏文件跳过', () => {
    const later = record({ at: at(1), files: [file('a', 5)] })
    expect(writeRecord(later, { dir, now: NOW })).toBe(true)
    expect(writeRecord(record(), { dir, now: NOW })).toBe(true)
    writeFileSync(join(dir, 'broken.json'), '{"v":1,')
    expect(readRecords(dir)).toEqual([record(), later])
    expect(readRecords(dir, NOW + 1)).toEqual([later])
    expect(readRecords(join(dir, 'none'))).toEqual([])
  })

  it('超过保留期的记录与残留的临时文件删掉', () => {
    mkdirSync(dir, { recursive: true })
    const old = (name: string, days: number): void => {
      writeFileSync(join(dir, name), '{}')
      const t = new Date(NOW - days * 24 * 60 * 60 * 1000)
      utimesSync(join(dir, name), t, t)
    }
    old('expired.json', MAX_AGE_DAYS + 1)
    old('fresh.json', MAX_AGE_DAYS - 1)
    old('half.json.tmp', 2)
    writeRecord(record(), { dir, now: NOW })
    const names = readdirSync(dir)
    expect(names).toContain('fresh.json')
    expect(names).not.toContain('expired.json')
    expect(names).not.toContain('half.json.tmp')
  })

  it('总大小超限从最旧的删起，最新的一份总是保留', () => {
    for (const m of [0, 1, 2]) writeRecord(record({ at: at(m) }), { dir, now: NOW, maxBytes: 1 })
    expect(readRecords(dir).map((r) => r.at)).toEqual([at(2)])
  })

  it('写不了只警告，不抛错', () => {
    writeFileSync(join(dir, '..', 'blocker'), 'x')
    const warn = vi.fn()
    expect(writeRecord(record(), { dir: join(dir, '..', 'blocker', 'sub'), warn })).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('不影响测试结果'))
  })
})

describe('汇总', () => {
  it('按中位用时排序，数出现与失败次数；中途停掉的不算用时', () => {
    const s = summarize([
      record({ files: [file('slow', 900), file('fast', 10)], durationMs: 2000 }),
      record({ files: [file('slow', 100), file('fast', 20)], durationMs: 4000 }),
      record({ files: [file('slow', 500), file('fast', 5000, false)], durationMs: 9000 }),
      record({ files: [file('slow', 99_999)], durationMs: 99_999, complete: false, ok: false })
    ])
    expect(s.files).toEqual([
      { file: 'slow', medianMs: 500, runs: 4, failed: 0 },
      { file: 'fast', medianMs: 20, runs: 3, failed: 1 }
    ])
    expect(s.totals).toEqual([{ kind: 'test', runs: 3, medianMs: 4000 }])
  })

  it('check:merge 的整体用时只算整次检查的记录', () => {
    const s = summarize([record({ kind: 'check:merge', part: 'vitest', durationMs: 10 }), record({ kind: 'check:merge', part: 'total', durationMs: 90 })])
    expect(s.totals).toEqual([{ kind: 'check:merge', runs: 1, medianMs: 90 }])
  })

  const failing = record({ files: [file('a', 10, false)], cases: [{ file: 'a', name: '用例', ms: 3, state: 'failed' }], ok: false })
  const passing = record({ at: at(5), files: [file('a', 10)] })

  it('同一提交先失败、重跑通过：列为偶发失败', () => {
    expect(summarize([failing, passing]).flaky).toEqual([{ commit: 'abc', file: 'a', name: '用例', failedAt: at(0), passedAt: at(5) }])
  })

  it('换了提交、工作区有改动、一直失败、先通过后失败、重跑被中途停掉：都不算', () => {
    expect(summarize([failing, { ...passing, commit: 'def' }]).flaky).toEqual([])
    expect(summarize([failing, { ...passing, dirty: true }]).flaky).toEqual([])
    expect(summarize([failing, { ...failing, at: at(5) }]).flaky).toEqual([])
    expect(summarize([{ ...passing, at: at(-5) }, failing]).flaky).toEqual([])
    expect(summarize([failing, { ...passing, complete: false }]).flaky).toEqual([])
  })

  it('文件加载失败（列不出用例）按整个文件判断', () => {
    expect(summarize([{ ...failing, cases: [] }, passing]).flaky).toEqual([{ commit: 'abc', file: 'a', name: undefined, failedAt: at(0), passedAt: at(5) }])
  })
})

describe('vitest reporter', () => {
  const test = (name: string, ms: number, state = 'passed') => ({ fullName: name, result: () => ({ state }), diagnostic: () => ({ duration: ms }) })
  const module = { moduleId: '/repo/tests/a.test.ts', project: { name: 'unit' }, state: () => 'failed', diagnostic: () => ({ duration: 1234.4 }), children: { allTests: () => [test('快', 5), test('慢', 800), test('坏', 1, 'failed')] } }
  const run = (reason: string, argv = ['node', 'vitest.mjs', 'run']) => {
    const write = vi.fn<(record: TimingRecord) => boolean>(() => true)
    const reporter = timingsReporter({ argv, env: {}, write, info: () => ({ commit: 'abc', dirty: false }) })
    reporter.onInit?.({ config: { root: '/repo' } } as never)
    reporter.onTestRunStart?.([] as never)
    reporter.onTestRunEnd?.([module] as never, [], reason as never)
    return write.mock.calls[0]?.[0]
  }

  it('记录格式：每个文件一行，只单列慢的和失败的用例', () => {
    expect(run('failed')).toMatchObject({
      v: 1,
      kind: 'test',
      commit: 'abc',
      complete: true,
      ok: false,
      files: [{ file: 'tests/a.test.ts', ms: 1234, tests: 3, passed: 2, failed: 1, ok: false }],
      cases: [
        { file: 'tests/a.test.ts', name: '慢', ms: 800, state: 'passed' },
        { file: 'tests/a.test.ts', name: '坏', ms: 1, state: 'failed' }
      ]
    })
  })

  it('中途停掉的标明不完整；单独跑某个文件不记', () => {
    expect(run('interrupted')).toMatchObject({ complete: false, ok: false })
    expect(run('passed', ['node', 'vitest.mjs', 'run', 'tests/a.test.ts'])).toBeUndefined()
  })
})
