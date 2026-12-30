import { describe, expect, it } from 'vitest'
import type { Task } from '@shared/types'
import { buildTimingPatch, canEditNotBefore, canEditSchedule, formOfTask, notBeforeReadOnly, timingModeOptions, toLocalInput } from '../../src/renderer/taskTimingLogic'

const task = (o: Partial<Task>): Pick<Task, 'schedule' | 'notBefore' | 'status'> => ({ status: 'todo', ...o })
const empty = { mode: 'none' as const, window: '', tz: '', notBefore: '' }
const daily = { ...empty, mode: 'daily' as const }
const after = { ...empty, mode: 'after' as const }

describe('taskTimingLogic', () => {
  it('哪些状态能改：每天时段在未完成任务上可改；notBefore 只有 todo', () => {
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
    expect(formOfTask({ schedule: { window: '18:00-09:00', tz: 'Asia/Shanghai' }, notBefore: iso })).toEqual({ mode: 'both', window: '18:00-09:00', tz: 'Asia/Shanghai', notBefore: '2026-11-17T18:30' })
  })

  it('设置每天时段（窗口补零规范化）；没有变化不产生修改', () => {
    expect(buildTimingPatch(task({}), { ...daily, window: '18:00-9:00' })).toEqual({ ok: true, patch: { schedule: { window: '18:00-09:00' } } })
    const cur = task({ schedule: { window: '18:00-09:00' } })
    expect(buildTimingPatch(cur, { ...daily, window: '18:00-09:00' })).toEqual({ ok: true, patch: {} })
  })

  it('清空窗口 = 清除（null）；窗口 / 时区不合法给出错误', () => {
    expect(buildTimingPatch(task({ schedule: { window: '18:00-09:00' } }), empty)).toEqual({ ok: true, patch: { schedule: null } })
    const bad = buildTimingPatch(task({}), { ...daily, window: '18:00-18:00' })
    expect(bad.ok).toBe(false)
    const badTz = buildTimingPatch(task({}), { ...daily, window: '18:00-09:00', tz: 'Mars/Base' })
    expect(badTz).toMatchObject({ ok: false })
  })

  it('notBefore：设置转成 ISO；清空 = null；非 todo 的任务不提交 notBefore', () => {
    const r = buildTimingPatch(task({}), { ...after, notBefore: '2026-11-17T18:00' })
    expect(r).toEqual({ ok: true, patch: { notBefore: new Date('2026-11-17T18:00').toISOString() } })
    expect(buildTimingPatch(task({ notBefore: '2026-11-17T10:00:00.000Z' }), empty)).toEqual({ ok: true, patch: { notBefore: null } })
    expect(buildTimingPatch(task({ status: 'in_progress' }), { ...empty, mode: 'both', window: '18:00-09:00', notBefore: '2026-11-17T18:00' })).toEqual({ ok: true, patch: { schedule: { window: '18:00-09:00' } } })
  })

  it('保存没改过的时段不会清掉跳过标记（TK-613）', () => {
    const t = task({ schedule: { window: '18:00-09:00', skipUntil: new Date(2026, 10, 17, 18, 0).toISOString() } })
    expect(buildTimingPatch(t, formOfTask(t))).toEqual({ ok: true, patch: {} })
  })

  it('两种设置互相切换与清除；两样都有的旧任务改一样不丢另一样（D-150）', () => {
    const iso = new Date(2026, 10, 17, 18, 0).toISOString()
    expect(buildTimingPatch(task({ notBefore: iso }), { ...daily, window: '18:00-09:00', notBefore: toLocalInput(iso) })).toEqual({ ok: true, patch: { schedule: { window: '18:00-09:00' }, notBefore: null } })
    expect(buildTimingPatch(task({ schedule: { window: '18:00-09:00' } }), { ...after, window: '18:00-09:00', notBefore: '2026-11-17T18:00' })).toEqual({ ok: true, patch: { schedule: null, notBefore: iso } })
    const both = task({ schedule: { window: '18:00-09:00' }, notBefore: iso })
    expect(buildTimingPatch(both, formOfTask(both))).toEqual({ ok: true, patch: {} })
    expect(buildTimingPatch(both, { ...formOfTask(both), window: '20:00-08:00' })).toEqual({ ok: true, patch: { schedule: { window: '20:00-08:00' } } })
    expect(buildTimingPatch(both, { ...formOfTask(both), mode: 'none' })).toEqual({ ok: true, patch: { schedule: null, notBefore: null } })
    expect(buildTimingPatch(task({}), daily)).toMatchObject({ ok: false })
    expect(buildTimingPatch(task({}), after)).toMatchObject({ ok: false })
  })

  it('同时有两种设置的非 todo 任务：下拉框仍列出「两个都要」，notBefore 只读展示（TK-654）', () => {
    const iso = new Date(2026, 10, 17, 18, 0).toISOString()
    const running = task({ status: 'in_progress', schedule: { window: '18:00-09:00' }, notBefore: iso })
    expect(timingModeOptions(running)).toEqual(['none', 'after', 'daily', 'both'])
    expect(notBeforeReadOnly(running)).toBe(true)
    expect(timingModeOptions(task({ status: 'in_progress', schedule: { window: '18:00-09:00' } }))).toEqual(['none', 'daily'])
    expect(timingModeOptions(task({}))).toEqual(['none', 'after', 'daily'])
    expect(notBeforeReadOnly(task({ notBefore: iso }))).toBe(false)
  })

  it('只改时段时另一个时间不丢（非 todo 任务的 notBefore 不提交）（TK-654）', () => {
    const iso = new Date(2026, 10, 17, 18, 0).toISOString()
    const running = task({ status: 'in_progress', schedule: { window: '18:00-09:00' }, notBefore: iso })
    expect(buildTimingPatch(running, { ...formOfTask(running), window: '20:00-08:00' })).toEqual({ ok: true, patch: { schedule: { window: '20:00-08:00' } } })
    expect(buildTimingPatch(running, formOfTask(running))).toEqual({ ok: true, patch: {} })
  })
})
