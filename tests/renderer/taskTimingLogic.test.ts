import { describe, expect, it } from 'vitest'
import type { Task } from '@shared/types'
import { buildTimingPatch, canEditNotBefore, canEditSchedule, formOfTask, timingHold, toLocalInput } from '../../src/renderer/taskTimingLogic'

const task = (o: Partial<Task>): Pick<Task, 'schedule' | 'notBefore' | 'status'> => ({ status: 'todo', ...o })
const empty = { window: '', tz: '', notBefore: '' }

describe('taskTimingLogic', () => {
  it('哪些状态能改：执行时段在未完成任务上可改；notBefore 只有 todo', () => {
    for (const s of ['todo', 'in_progress', 'rejected'] as const) expect(canEditSchedule({ status: s })).toBe(true)
    for (const s of ['review', 'merged', 'released', 'done', 'cancelled'] as const) expect(canEditSchedule({ status: s })).toBe(false)
    expect(canEditNotBefore({ status: 'todo' })).toBe(true)
    expect(canEditNotBefore({ status: 'in_progress' })).toBe(false)
  })

  it('表单初值取自任务；本地时间输入与 ISO 互转', () => {
    const iso = new Date(2026, 10, 17, 18, 30).toISOString()
    expect(toLocalInput(iso)).toBe('2026-11-17T18:30')
    expect(toLocalInput(undefined)).toBe('')
    expect(toLocalInput('garbage')).toBe('')
    expect(formOfTask({ schedule: { window: '18:00-09:00', tz: 'Asia/Shanghai' }, notBefore: iso })).toEqual({ window: '18:00-09:00', tz: 'Asia/Shanghai', notBefore: '2026-11-17T18:30' })
  })

  it('设置执行时段（窗口补零规范化）；没有变化不产生修改', () => {
    expect(buildTimingPatch(task({}), { ...empty, window: '18:00-9:00' })).toEqual({ ok: true, patch: { schedule: { window: '18:00-09:00' } } })
    const cur = task({ schedule: { window: '18:00-09:00' } })
    expect(buildTimingPatch(cur, { ...empty, window: '18:00-09:00' })).toEqual({ ok: true, patch: {} })
  })

  it('清空窗口 = 清除（null）；窗口 / 时区不合法给出错误', () => {
    expect(buildTimingPatch(task({ schedule: { window: '18:00-09:00' } }), empty)).toEqual({ ok: true, patch: { schedule: null } })
    const bad = buildTimingPatch(task({}), { ...empty, window: '18:00-18:00' })
    expect(bad.ok).toBe(false)
    const badTz = buildTimingPatch(task({}), { ...empty, window: '18:00-09:00', tz: 'Mars/Base' })
    expect(badTz).toMatchObject({ ok: false })
  })

  it('notBefore：设置转成 ISO；清空 = null；非 todo 的任务不提交 notBefore', () => {
    const r = buildTimingPatch(task({}), { ...empty, notBefore: '2026-11-17T18:00' })
    expect(r).toEqual({ ok: true, patch: { notBefore: new Date('2026-11-17T18:00').toISOString() } })
    expect(buildTimingPatch(task({ notBefore: '2026-11-17T10:00:00.000Z' }), empty)).toEqual({ ok: true, patch: { notBefore: null } })
    expect(buildTimingPatch(task({ status: 'in_progress' }), { ...empty, window: '18:00-09:00', notBefore: '2026-11-17T18:00' })).toEqual({ ok: true, patch: { schedule: { window: '18:00-09:00' } } })
  })

  it('timingHold：只解除此刻挡着派单的限制（D-146）', () => {
    const now = new Date(2026, 10, 17, 12, 0).getTime()
    const later = new Date(2026, 10, 17, 18, 0).toISOString()
    const earlier = new Date(2026, 10, 17, 9, 0).toISOString()
    const night = { window: '18:00-09:00' }
    expect(timingHold(task({ notBefore: later }), now)).toEqual({ text: '2026-11-17 18:00 之前不派', patch: { notBefore: null } })
    expect(timingHold(task({ schedule: night, notBefore: earlier }), now)).toMatchObject({ patch: { skipSchedule: true } })
    expect(timingHold(task({ schedule: { window: '10:00-14:00' }, notBefore: later }), now)?.patch).toEqual({ notBefore: null })
    expect(timingHold(task({ schedule: night, notBefore: later }), now)?.patch).toEqual({ notBefore: null, skipSchedule: true })
    expect(timingHold(task({ notBefore: earlier }), now)).toBeUndefined()
    expect(timingHold(task({ status: 'in_progress', schedule: night }), now)).toBeUndefined()
  })

  it('跳过本次期间不再挡着；保存没改过的时段不会清掉跳过标记（TK-613）', () => {
    const now = new Date(2026, 10, 17, 12, 0).getTime()
    const t = task({ schedule: { window: '18:00-09:00', skipUntil: new Date(2026, 10, 17, 18, 0).toISOString() } })
    expect(timingHold(t, now)).toBeUndefined()
    expect(buildTimingPatch(t, formOfTask(t))).toEqual({ ok: true, patch: {} })
  })
})
