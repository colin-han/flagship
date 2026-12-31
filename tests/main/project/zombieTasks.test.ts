import { describe, expect, it } from 'vitest'
import { findZombieSuspects, parseTaskLog, ZOMBIE_QUIET_MS, zombieMessage } from '../../../src/main/project/zombieTasks'
import type { Task } from '../../../src/shared/types'

const H = 3_600_000
const NOW = new Date(2026, 10, 18, 20, 0).getTime()
const stamp = (ms: number, actor: string, text = '进展'): string => {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `- ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} · ${actor}：${text}`
}
const task = (id: string, extra: Partial<Task> = {}): Task =>
  ({ id, title: id, status: 'in_progress', priority: 'P1', createdBy: 'a', assignee: 'p-worker-1', branch: `task/${id}`, createdAt: '', updatedAt: '', body: '', ...extra }) as Task

const run = (tasks: Task[], over: { commit?: Record<string, number>; status?: string } = {}) =>
  findZombieSuspects({
    tasks,
    now: NOW,
    sessionStatus: () => over.status ?? 'busy',
    branchCommitAt: (t) => over.commit?.[t.id]
  })

describe('parseTaskLog', () => {
  it('解析本地时间、worker 与内容，忽略其他行', () => {
    const body = `## 背景\n\n## 进展记录\n- 2026-11-18 17:44 · p-worker-1：认领并开始执行\n随便一行\n- 2026-11-18 18:01 · p-watchdog：疑似：带冒号`
    const log = parseTaskLog(body)
    expect(log).toHaveLength(2)
    expect(log[0]).toEqual({ at: new Date(2026, 10, 18, 17, 44).getTime(), actor: 'p-worker-1', text: '认领并开始执行' })
    expect(log[1].actor).toBe('p-watchdog')
  })
})

describe('findZombieSuspects', () => {
  it('单个 in_progress 任务不算（没有"同时多个"）', () => {
    expect(run([task('TK-1')])).toEqual([])
  })

  it('两个任务：一个最近有负责人记录，另一个静默超过 3 小时 → 只有静默的是嫌疑', () => {
    const a = task('TK-1', { body: stamp(NOW - 10 * 60_000, 'p-worker-1') })
    const b = task('TK-2', { body: stamp(NOW - 5 * H, 'p-worker-1') })
    const r = run([a, b])
    expect(r.map((s) => s.task.id)).toEqual(['TK-2'])
    expect(r[0].lastActivityAt).toBe(NOW - 5 * H)
    expect(zombieMessage(r[0])).toContain('疑似僵尸任务 TK-2')
    expect(zombieMessage(r[0])).toContain('notBefore')
  })

  it('分支有新提交算活动；watchdog / task-manager 的备注不算', () => {
    const a = task('TK-1', { body: stamp(NOW - 10 * 60_000, 'p-worker-1') })
    const b = task('TK-2', { body: stamp(NOW - 5 * H, 'p-worker-1') + '\n' + stamp(NOW - 60_000, 'p-watchdog') + '\n' + stamp(NOW - 60_000, 'p-task-manager') })
    expect(run([a, b]).map((s) => s.task.id)).toEqual(['TK-2'])
    expect(run([a, b], { commit: { 'TK-2': NOW - H } })).toEqual([])
  })

  it('从未有任何活动也算嫌疑；刚好不足 3 小时不算', () => {
    const a = task('TK-1', { body: stamp(NOW - 1000, 'p-worker-1') })
    expect(run([a, task('TK-2')]).map((s) => s.task.id)).toEqual(['TK-2'])
    const b = task('TK-3', { body: stamp(NOW - ZOMBIE_QUIET_MS + 60_000, 'p-worker-1') })
    expect(run([a, b])).toEqual([])
  })

  it('负责人离线时不判（交给"负责人离线"检查）', () => {
    expect(run([task('TK-1'), task('TK-2')], { status: 'offline' })).toEqual([])
  })
})
