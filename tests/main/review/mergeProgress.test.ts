import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HISTORY_KEEP, RunProgress, addHistory, readHistory, stepKey, type StepHistory } from '../../../src/main/review/mergeProgress'
import { PROGRESS_CAP, median, progressAt, progressText } from '../../../src/shared/appMergeProgress'
import { manualClock, type ManualClock } from '../../helpers/clock'

/** 合并进度预估（TK-596）。 */

const [TRY, A, B] = ['试合并', '检查 a', '检查 b'].map((c) => stepKey('merge', '', c))
const history: StepHistory = { [TRY]: [1000, 1000], [A]: [60_000, 40_000, 50_000], [B]: [49_000, 49_000] }
let clock: ManualClock
beforeEach(() => void (clock = manualClock()))

const started = (h: StepHistory = history): RunProgress => {
  const run = new RunProgress(h, clock.now)
  run.enter(TRY)
  clock.advance(1000)
  run.setPlan([TRY, A, B])
  run.enter(A)
  return run
}
const ratio = (run: RunProgress): number => progressAt(run.snapshot() as NonNullable<ReturnType<RunProgress['snapshot']>>, clock.now()).ratio

describe('进度', () => {
  it('中位数', () => {
    expect([median([3, 1, 2]), median([4, 1, 3, 2])]).toEqual([2, 2.5])
  })

  it('按步骤推进：已完成的预估 + 当前步骤已用时间', () => {
    const run = started()
    expect(ratio(run)).toBeCloseTo(0.01)
    clock.advance(25_000)
    expect(ratio(run)).toBeCloseTo(0.26)
    expect(progressText(run.snapshot(), clock.now())).toBe('预计还要约 2 分钟（按最近 2 次估算）')
    run.enter(B) // 提前做完：按预估记完成
    expect(ratio(run)).toBeCloseTo(0.51)
    clock.advance(30_000)
    expect(progressText(run.snapshot(), clock.now())).toBe('预计还要不到 1 分钟（按最近 2 次估算）')
  })

  it('超出预估：停在上限并写「比平时久」', () => {
    const run = started()
    run.enter(B)
    clock.advance(10 * 60_000)
    expect(ratio(run)).toBe(PROGRESS_CAP)
    expect(progressText(run.snapshot(), clock.now())).toContain('比平时久')
  })

  it('没有历史、历史不足、命令变化：不给百分比，其他步骤的历史照用', () => {
    for (const h of [{}, { ...history, [B]: [49_000] }]) {
      const run = started(h)
      expect(run.snapshot()).toBeUndefined()
      expect(progressText(run.snapshot(), clock.now())).toContain('估不出')
    }
    const run = new RunProgress(history, clock.now)
    run.setPlan([A, stepKey('merge', '', '换了的命令')])
    expect(run.snapshot()).toBeUndefined()
    run.setPlan([A, B])
    expect(run.snapshot()).toMatchObject({ totalMs: 99_000 })
  })

  it('失败重跑：总时长加上这一步，进度不倒退，重跑的步骤不记历史', () => {
    const run = started()
    clock.advance(40_000)
    const before = ratio(run)
    run.fail()
    run.enter(A)
    expect(run.snapshot()).toMatchObject({ totalMs: 150_000 })
    expect(ratio(run)).toBeGreaterThanOrEqual(before)
    clock.advance(60_000)
    expect(ratio(run)).toBeGreaterThanOrEqual(before)
    run.enter(B)
    clock.advance(49_000)
    run.enter(undefined)
    expect(run.samples()).toEqual([{ key: TRY, ms: 1000 }, { key: B, ms: 49_000 }])
  })

  it('等待合入：进度停住', () => {
    const run = started()
    clock.advance(10_000)
    run.enter(undefined)
    const at = ratio(run)
    clock.advance(10 * 60_000)
    expect(ratio(run)).toBe(at)
    expect(run.snapshot()?.current).toBeUndefined()
  })
})

describe('历史文件', () => {
  let dir: string
  beforeEach(async () => void (dir = await fs.mkdtemp(path.join(os.tmpdir(), 'merge-history-'))))
  afterEach(() => fs.rm(dir, { recursive: true, force: true }))

  it(`每种只留最近 ${HISTORY_KEEP} 次`, async () => {
    const file = path.join(dir, 'h.json')
    for (let i = 0; i < HISTORY_KEEP + 3; i++) await addHistory(file, [{ key: A, ms: i }])
    const h = await readHistory(file)
    expect([h[A].length, h[A][0]]).toEqual([HISTORY_KEEP, 3])
  })

  it('没有或损坏：当作没有历史，之后照常写', async () => {
    const file = path.join(dir, 'h.json')
    expect(await readHistory(file)).toEqual({})
    for (const bad of ['{坏的', '[1]', 'null']) {
      await fs.writeFile(file, bad)
      expect(await readHistory(file)).toEqual({})
    }
    await addHistory(file, [{ key: A, ms: 5 }])
    expect(await readHistory(file)).toEqual({ [A]: [5] })
  })
})
