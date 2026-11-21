import { describe, expect, it } from 'vitest'
import { assembleAnswer, initialAnswers as sharedInitial, isFormComplete as sharedComplete, togglePick as sharedToggle, type FormQuestion } from '@shared/discussionForm'
import {
  OFFLINE_AFTER_MS,
  answerCommand,
  answerTextCommand,
  commandState,
  initialAnswers,
  isFormComplete,
  isOnline,
  messageCommand,
  offlineText,
  parsePairing,
  projectSummary,
  quotaBars,
  sessionActions,
  sessionCommand,
  togglePick
} from '../../mobile/model.js'

const QUESTIONS: FormQuestion[] = [
  { id: 'a', prompt: '选一个', type: 'single', options: ['甲', '乙', '丙'], recommended: [1] },
  { id: 'b', prompt: '多选', type: 'multi', options: ['x', 'y'], allowOther: false },
  { id: 'c', prompt: '说明', type: 'text' }
]

describe('配对片段', () => {
  it('解析 #c&k&t；缺任何一项为 null', () => {
    expect(parsePairing('#c=chan&k=key&t=tok')).toEqual({ c: 'chan', k: 'key', t: 'tok' })
    expect(parsePairing('c=chan&k=key&t=tok')).toEqual({ c: 'chan', k: 'key', t: 'tok' })
    expect(parsePairing('#c=chan&k=key')).toBeNull()
    expect(parsePairing('')).toBeNull()
    expect(parsePairing('#/p/demo')).toBeNull()
  })
})

describe('电脑在线判断（以中继时钟为准）', () => {
  it('超过 180 秒没有快照就离线，边界内在线', () => {
    expect(isOnline({ receivedAt: 1_000_000, now: 1_000_000 + OFFLINE_AFTER_MS })).toBe(true)
    expect(isOnline({ receivedAt: 1_000_000, now: 1_000_000 + OFFLINE_AFTER_MS + 1 })).toBe(false)
    expect(offlineText({ receivedAt: Date.parse('2026-11-21T08:05:00'), now: 0 })).toMatch(/^电脑离线（自 \d\d:\d\d）$/)
  })
})

describe('额度条与项目汇总', () => {
  it('额度：没有数据隐藏；只有一项只显示一项；百分比夹在 0–100', () => {
    expect(quotaBars(undefined)).toBeUndefined()
    expect(quotaBars({ updatedAt: 'x', source: 's' })).toBeUndefined()
    expect(quotaBars({ fiveHour: { usedPct: 120 }, weekly: { usedPct: 33.4, resetsAt: 'r' }, updatedAt: 'x', source: 's' })).toEqual([
      { key: 'fiveHour', label: '5 小时', pct: 100, resetsAt: undefined },
      { key: 'weekly', label: '本周', pct: 33, resetsAt: 'r' }
    ])
  })

  it('项目卡片：待确认 / 异常会话 / 执行中 / roadmap 取进行中阶段', () => {
    const base = { needsUser: [{}, {}], pendingCount: 3, sessions: [{ problem: 'x' }, {}, { problem: 'y' }], active: [{}], roadmap: [{ id: 'P-1', title: '一', status: 'done', finished: 4, total: 4 }, { id: 'P-2', title: '二', status: 'active', finished: 1, total: 4 }] }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 测试里只构造汇总需要的字段
    const s = projectSummary(base as any)
    expect(s).toEqual({ pending: 3, problems: 2, active: 1, roadmap: { title: '二', finished: 1, total: 4, pct: 25 } })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(projectSummary({ ...base, pendingCount: undefined, roadmap: [] } as any)).toMatchObject({ pending: 2, roadmap: undefined })
  })

  it('会话操作：worker 可暂停 / 恢复 + 重启，其他会话只能重启', () => {
    expect(sessionActions({ role: 'worker-1', status: 'idle', tier: 'M' })).toEqual(['pause', 'restart'])
    expect(sessionActions({ role: 'worker-1', status: 'offline', tier: 'M', disabled: true })).toEqual(['resume', 'restart'])
    expect(sessionActions({ role: 'architect', status: 'idle' })).toEqual(['restart'])
  })
})

describe('表单作答与桌面端同语义（对照 src/shared/discussionForm.ts）', () => {
  it('初始建议预选、必答校验、单选替换 / 多选增减，与桌面端实现一致', () => {
    expect(initialAnswers(QUESTIONS)).toEqual(sharedInitial(QUESTIONS))
    let a = initialAnswers(QUESTIONS)
    let s = sharedInitial(QUESTIONS)
    expect(isFormComplete(QUESTIONS, a)).toBe(false)
    const steps: Array<[string, number]> = [['a', 2], ['b', 1], ['b', 0], ['b', 1]]
    for (const [id, i] of steps) {
      const q = QUESTIONS.find((x) => x.id === id) as FormQuestion
      a = { ...a, [id]: togglePick(q, a[id], i) }
      s = { ...s, [id]: sharedToggle(q, s[id], i) }
      expect(a).toEqual(s)
    }
    expect(a.a.picked).toEqual([2])
    expect(a.b.picked).toEqual([0])
    expect(isFormComplete(QUESTIONS, a)).toBe(false) // text 题没填
    a = { ...a, c: { picked: [], text: '  好的 ' } }
    s = { ...s, c: { picked: [], text: '  好的 ' } }
    expect(isFormComplete(QUESTIONS, a)).toBe(true)
    expect(sharedComplete(QUESTIONS, s)).toBe(true)
    // 手机端发出的 answers 能直接被桌面端 assembleAnswer 组装
    expect(assembleAnswer('question', QUESTIONS, a, '')).toContain('1. 选一个：选 C（丙）')
  })

  it('allowOther 默认可用“其他”文字代替选项；allowOther=false 不行', () => {
    const q: FormQuestion = { id: 'a', prompt: 'p', type: 'single', options: ['1', '2'] }
    expect(isFormComplete([q], { a: { picked: [], text: '别的' } })).toBe(true)
    expect(isFormComplete([{ ...q, allowOther: false }], { a: { picked: [], text: '别的' } })).toBe(false)
  })
})

describe('指令组装（第 10 节）', () => {
  const T = '2026-11-21T00:00:00.000Z'
  it('三类指令的字段', () => {
    expect(messageCommand('p', '  你好 ', 'i1', T)).toEqual({ id: 'i1', ts: T, project: 'p', type: 'message', text: '你好' })
    expect(sessionCommand('p', 'p-worker-1', 'pause', 'i2', T)).toEqual({ id: 'i2', ts: T, project: 'p', type: 'session', session: 'p-worker-1', action: 'pause' })
    expect(answerCommand('p', 'D-1', { a: { picked: [0], text: '' } }, 'i3', T, 'question')).toEqual({ id: 'i3', ts: T, project: 'p', type: 'answer', discussionId: 'D-1', formKey: 'question', answers: { a: { picked: [0], text: '' } } })
    expect(answerCommand('p', 'D-1', {}, 'i4', T)).not.toHaveProperty('formKey')
    expect(answerTextCommand('p', 'D-2', ' 好 ', 'i4', T)).toMatchObject({ type: 'answer', discussionId: 'D-2', text: '好' })
  })

  it('发出后“等待电脑执行”，acks 里出现结果后显示成功 / 失败', () => {
    expect(commandState([], 'i1')).toEqual({ kind: 'waiting', text: '已发送，等待电脑执行' })
    const acks = [{ cmdId: 'i1', ok: true, message: '已暂停', at: T }, { cmdId: 'i2', ok: false, message: '防发错项目', at: T }]
    expect(commandState(acks, 'i1')).toEqual({ kind: 'ok', text: '已执行：已暂停' })
    expect(commandState(acks, 'i2')).toEqual({ kind: 'fail', text: '执行失败：防发错项目' })
    expect(commandState(acks, 'i3').kind).toBe('waiting')
  })
})
