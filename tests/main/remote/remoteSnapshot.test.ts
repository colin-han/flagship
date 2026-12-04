import { describe, expect, it } from 'vitest'
import { buildRemoteSnapshot, pendingForm, monitorAlertsOf } from '../../../src/main/remote/remoteSnapshot'
import { appendForm, assembleAnswer, type FormQuestion } from '../../../src/shared/discussionForm'
import type { OverviewProject } from '../../../src/shared/overview'
import type { Discussion, FlagshipEvent } from '../../../src/shared/types'
import { REMOTE_ACKS_MAX, REMOTE_BODY_LIMIT, MONITOR_ALERT_CHARS, MONITOR_ALERT_MAX } from '../../../src/shared/remote'

const NOW = Date.parse('2026-11-21T10:00:00Z')
const qs: FormQuestion[] = [{ id: 'q1', prompt: '选哪个', type: 'single', options: ['甲', '乙'] }]

const overview = (over: Partial<OverviewProject> = {}): OverviewProject => ({
  slug: 'alpha',
  name: 'Alpha',
  state: 'running',
  needsUser: [],
  active: [],
  pending: [],
  sessions: [],
  monitors: [],
  roadmap: [],
  ...over
})

const disc = (id: string, body: string): Discussion => ({ id, title: `讨论 ${id}`, status: 'needs-user', body }) as unknown as Discussion
const ev = (over: Partial<FlagshipEvent>): FlagshipEvent => ({ seq: 1, ts: new Date(NOW - 60_000).toISOString(), actor: 'alpha-monitor', kind: 'message_to_user', text: '告警', ...over }) as FlagshipEvent

describe('pendingForm：讨论里最后一个未作答的表单', () => {
  it('问题陈述的表单；作答后不再返回；追问里的表单优先', () => {
    const q = appendForm('问题陈述', qs)
    expect(pendingForm(`${q}\n\n## 讨论记录\n`)?.formKey).toBe('question')
    const answered = `${q}\n\n## 讨论记录\n\n### 2026-11-21 09:00 · user\n\n${assembleAnswer('question', qs, { q1: { picked: [0], text: '' } }, '')}\n`
    expect(pendingForm(answered)).toBeUndefined()
    const followUp = `${answered}\n### 2026-11-21 09:30 · alpha-architect\n\n${appendForm('追问', qs)}\n`
    expect(pendingForm(followUp)).toMatchObject({ formKey: 'entry-1' })
    expect(pendingForm('没有表单')).toBeUndefined()
  })
})

describe('buildRemoteSnapshot：只取白名单字段并裁剪', () => {
  it('needsUser 正文去掉表单数据、截断到 4KB，带表单题目；没有讨论正文时为空', () => {
    const long = `${'长'.repeat(3000)}`
    const s = buildRemoteSnapshot({
      projects: [
        {
          overview: overview({
            needsUser: [
              { id: 'D-1', title: '讨论 D-1', since: '2026-11-21T09:00:00Z', unread: true },
              { id: 'D-2', title: '讨论 D-2', since: '2026-11-21T09:00:00Z', unread: true },
              { id: 'D-3', title: '讨论 D-3', since: '2026-11-21T09:00:00Z', unread: true }
            ]
          }),
          discussions: [disc('D-1', `${appendForm(long, qs)}\n\n## 讨论记录\n`), disc('D-2', '简单问题\n\n## 讨论记录\n\n### 2026-11-21 09:00 · alpha-architect\n\n补充说明\n')]
        }
      ],
      acks: [],
      appVersion: '1.0.0',
      now: NOW
    })
    const [d1, d2, d3] = s.projects[0].needsUser
    expect(new TextEncoder().encode(d1.body).length).toBeLessThanOrEqual(REMOTE_BODY_LIMIT)
    expect(d1.body).not.toContain('flagship-form')
    expect(d1).toMatchObject({ formKey: 'question', questions: qs })
    expect(d2).toEqual({ id: 'D-2', title: '讨论 D-2', body: '简单问题', since: '2026-11-21T09:00:00Z' })
    expect(d3).toEqual({ id: 'D-3', title: '讨论 D-3', body: '', since: '2026-11-21T09:00:00Z' })
  })

  it('会话带档位 / 禁用 / 问题 / 当前任务；任务带级别；只数待派单；acks 最多 20 条；没有多余字段', () => {
    const s = buildRemoteSnapshot({
      projects: [
        {
          overview: overview({
            active: [{ id: 'TK-1', title: '任务一', status: 'in_progress', assignee: 'alpha-worker-1', updatedAt: '2026-11-21T09:00:00Z' }],
            pending: [
              { id: 'TK-2', title: '机密的待派单标题', since: '2026-11-21T09:00:00Z', reason: '没有空闲 worker' },
              { id: 'TK-3', title: 't', since: '2026-11-21T09:00:00Z' }
            ],
            sessions: [{ name: 'alpha-worker-2', role: 'worker-2', status: 'offline', problem: '离线' }],
            monitors: [{ name: 'alpha-monitor', problem: '未批准，脚本未启动' }],
            roadmap: [{ id: 'P-1', title: '阶段一', status: 'active', finished: 1, total: 3 }]
          }),
          sessions: [
            { name: 'alpha-worker-1', role: 'worker-1', status: 'busy', tier: 'H' },
            { name: 'alpha-worker-2', role: 'worker-2', status: 'offline', tier: 'L', disabled: true },
            { name: 'alpha-triage', role: 'triage', status: 'idle' }
          ],
          taskLevels: new Map([['TK-1', 2]])
        }
      ],
      acks: Array.from({ length: 25 }, (_, i) => ({ cmdId: `cmd-${i}`, ok: true, message: 'ok', at: '2026-11-21T09:00:00Z' })),
      appVersion: '1.0.0',
      now: NOW
    })
    const p = s.projects[0]
    expect(p.sessions).toEqual([
      { name: 'alpha-worker-1', role: 'worker-1', status: 'busy', tier: 'H', task: 'TK-1' },
      { name: 'alpha-worker-2', role: 'worker-2', status: 'offline', tier: 'L', disabled: true, problem: '离线' },
      { name: 'alpha-triage', role: 'triage', status: 'idle' }
    ])
    expect(p.active).toEqual([{ id: 'TK-1', title: '任务一', status: 'in_progress', assignee: 'alpha-worker-1', level: 2 }])
    expect(p.pendingCount).toBe(2)
    expect(p.roadmap).toEqual([{ id: 'P-1', title: '阶段一', status: 'active', finished: 1, total: 3 }])
    expect(Object.keys(p).sort()).toEqual(['active', 'monitorAlerts', 'name', 'needsUser', 'pendingCount', 'roadmap', 'sessions', 'slug', 'state'])
    expect(JSON.stringify(s)).not.toContain('机密的待派单标题')
    expect(s.acks).toHaveLength(REMOTE_ACKS_MAX)
    expect(s.acks[0].cmdId).toBe('cmd-5')
    expect(Object.keys(s).sort()).toEqual(['acks', 'appVersion', 'generatedAt', 'projects', 'v'])
  })
})

describe('monitorAlertsOf', () => {
  it('只取 Monitor 会话的汇报 / 提问与相关错误；24 小时内、最新在前、最多 20 条、每条 ≤300 字', () => {
    const events: FlagshipEvent[] = [
      ev({ seq: 1, ts: new Date(NOW - 25 * 3600_000).toISOString(), text: '太旧' }),
      ev({ seq: 2, actor: 'alpha-worker-1', text: '不是 monitor' }),
      ev({ seq: 3, kind: 'task_updated', text: '不是告警类' }),
      ev({ seq: 4, actor: 'flagship', kind: 'error', ref: 'alpha-monitor', text: '脚本退出' }),
      ev({ seq: 5, text: '长'.repeat(500) })
    ]
    const alerts = monitorAlertsOf(events, ['alpha-monitor'], NOW)
    expect(alerts.map((a) => a.text.slice(0, 4))).toEqual(['长长长长', '脚本退出'])
    expect([...alerts[0].text].length).toBeLessThanOrEqual(MONITOR_ALERT_CHARS)
    expect(monitorAlertsOf(events, [], NOW)).toEqual([])
    const many = Array.from({ length: 30 }, (_, i) => ev({ seq: i + 10, text: `第 ${i} 条` }))
    expect(monitorAlertsOf(many, ['alpha-monitor'], NOW)).toHaveLength(MONITOR_ALERT_MAX)
  })
})

describe('buildRemoteSnapshot：Claude 额度（TK-266 / TK-271）', () => {
  const base = { projects: [], acks: [], appVersion: '1.0.0', now: NOW }
  it('没有额度数字时省略 quota；有数字时只带百分比、重置时间、updatedAt 与 source', () => {
    expect('quota' in buildRemoteSnapshot(base)).toBe(false)
    const s = buildRemoteSnapshot({
      ...base,
      quota: {
        fiveHour: { usedPct: 12, resetsAt: '2026-11-21T15:00:00.000Z' },
        weekly: { usedPct: 61 },
        updatedAt: '2026-11-21T09:58:00.000Z',
        source: 'oauth-usage',
        // 即使上游对象被塞了多余字段，也不会进快照
        ...({ accessToken: 'sk-ant-oat01-LEAK', email: 'a@b.c' } as object)
      } as never
    })
    expect(s.quota).toEqual({ fiveHour: { usedPct: 12, resetsAt: '2026-11-21T15:00:00.000Z' }, weekly: { usedPct: 61 }, updatedAt: '2026-11-21T09:58:00.000Z', source: 'oauth-usage' })
    const dump = JSON.stringify(s)
    expect(dump).not.toContain('LEAK')
    expect(dump).not.toContain('a@b.c')
  })
})
