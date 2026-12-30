import { describe, expect, it } from 'vitest'
import { blockingFixesText, fullTestLine, lastDue, releaseHint, releaseMarkerContent, type FullTestResult, type FullTestView } from '../../src/shared/fullTest'
import type { Task } from '../../src/shared/types'

const fix = (id: string, status: Task['status'], testFix: Task['testFix']): Task => ({ id, title: `修复 ${id}`, status, priority: 'P0', createdBy: 'app', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', body: '', testFix })
const view = (over: Partial<FullTestView> = {}): FullTestView => ({ configured: true, everPassed: true, ...over })
const last: FullTestResult = { n: 3, commit: 'c', at: '2026-12-01T00:00:00Z', minutes: 5, reasons: ['nightly'], stable: [], flaky: ['x'] }

describe('全量测试的判定与文字', () => {
  it('只有没修好的稳定失败拦住发布：偶发的、已通过的、已结束的都不算', () => {
    const tasks = [
      fix('TK-1', 'todo', { kind: 'stable', run: 1, tests: ['a', 'b'] }),
      fix('TK-2', 'todo', { kind: 'flaky', run: 1, tests: ['c'] }),
      fix('TK-3', 'in_progress', { kind: 'stable', run: 1, tests: ['d'], passed: 2 }),
      fix('TK-4', 'merged', { kind: 'stable', run: 1, tests: ['e'] })
    ]
    expect(blockingFixesText(tasks)).toBe('全量测试发现的问题还没修好：TK-1')
    expect(releaseMarkerContent(tasks)).toBe('fix\tTK-1\t修复 TK-1（a; b）\n')
    expect([blockingFixesText(tasks.slice(1)), releaseMarkerContent(tasks.slice(1))]).toEqual([undefined, undefined])
  })

  it('发布前的提示：没设命令时没有', () => {
    expect([null, view({ configured: false })].map(releaseHint)).toEqual([undefined, undefined])
    expect(releaseHint(view({ mergedSincePass: 3 }))).toContain('又合入了 3 个任务')
    expect(releaseHint(view({ mergedSincePass: 0 }))).toContain('没有合入新任务')
    expect(releaseHint(view({ everPassed: false }))).toContain('还没有通过过')
  })

  it('左栏一行：进度、等待原因、上次结果', () => {
    expect(fullTestLine(view({ last, current: { n: 4, commit: 'c', reasons: ['manual', 'phase:P-2'], step: '第 1/2 条', startedAt: 0 } }))).toBe('#4（手动、P-2 完成前）· 第 1/2 条')
    expect(fullTestLine(view({ last, waiting: '资源被独占，结束后再跑' }))).toContain('资源被独占')
    expect(fullTestLine(view({ last }))).toBe('上次通过，偶发失败 1 个')
    expect(fullTestLine(view({ last: { ...last, stable: ['a'], flaky: [] } }))).toBe('上次没通过：稳定失败 1 个')
    expect(fullTestLine(view({ nightlyAt: '20:00' }))).toContain('每晚 20:00')
  })

  it('最近一次到点的时刻：没到点算昨天的，跨月也对', () => {
    expect(lastDue('20:00', new Date(2026, 11, 1, 19, 59).getTime())).toEqual(new Date(2026, 10, 30, 20, 0))
    expect(lastDue('20:00', new Date(2026, 11, 1, 20, 0).getTime())).toEqual(new Date(2026, 11, 1, 20, 0))
  })
})
