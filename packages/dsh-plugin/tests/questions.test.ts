import { describe, expect, it, vi } from 'vitest'
import { waitFor } from '../../../tests/helpers/waitFor'
import { MemoryKvTable } from '../src/kv'
import { QuestionBridge, fromDshAnswer, toDshAnswer, toFormQuestions } from '../src/questions'
import type { DshAnswer, DshQuestion, TrackedQuestion } from '../src/types'
import { makeBoards } from './helpers'

const QS: DshQuestion[] = [
  { id: 'q1', header: '方案', question: '选哪个？', options: [{ label: 'A2', description: '推荐' }, { label: 'B' }] },
  { id: 'q2', question: '还有补充吗？' }
]

function setup(lateAnswer: (s: string, c: string, a: DshAnswer) => Promise<boolean> = async () => true) {
  const { boardFor } = makeBoards()
  const tracked = new MemoryKvTable<TrackedQuestion>()
  const focus = new Map<string, string>()
  const late = vi.fn(lateAnswer)
  const bridge = new QuestionBridge({
    boardFor,
    focusOf: (s) => focus.get(s),
    setFocus: async (s, d) => void focus.set(s, d),
    tracked,
    lateAnswer: late
  })
  return { bridge, boardFor, tracked, focus, late, board: boardFor('ws') }
}

const S1 = 'session-1111'

describe('题目与答案的映射', () => {
  it('DSH 题目 → 表单：≥2 个选项为单选（选项带说明），否则文本题', () => {
    expect(toFormQuestions(QS)).toEqual([
      { id: 'q1', prompt: '【方案】选哪个？', type: 'single', options: ['A2：推荐', 'B'] },
      { id: 'q2', prompt: '还有补充吗？', type: 'text' }
    ])
    expect(toFormQuestions([{ id: 'm', question: 'm?', multiSelect: true, options: [{ label: 'x' }, { label: 'y' }] }])[0]?.type).toBe('multi')
  })

  it('表单作答 → DSH 答案：下标映射回 label，“其他”与文本进 custom，未答为跳过', () => {
    const form = toFormQuestions(QS)
    expect(toDshAnswer(QS, form, { q1: { picked: [0], text: '' }, q2: { picked: [], text: ' 没有 ' } })).toEqual({ answers: [{ id: 'q1', selected: ['A2'] }, { id: 'q2', selected: [], custom: '没有' }] })
    expect(toDshAnswer(QS, form, {})).toEqual({ answers: [{ id: 'q1', selected: [] }, { id: 'q2', selected: [] }] })
    expect(fromDshAnswer(QS, { answers: [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: [], custom: '好' }] })).toEqual({ q1: { picked: [1], text: '' }, q2: { picked: [], text: '好' } })
  })
})

describe('QuestionBridge（接管 ask_user_question）', () => {
  it('没有相关讨论：新建「确认」讨论；等待窗口内作答直接 resolve，之后的中止被忽略', async () => {
    const { bridge, board, tracked, late } = setup()
    const ctl = new AbortController()
    const pending = bridge.ask({ sessionId: S1, workspaceId: 'ws', questions: QS, callId: 'call-1', signal: ctl.signal })
    await waitFor(() => expect(tracked.get('call-1')?.status).toBe('open'))
    const d = await board.get('D-1')
    expect(d).toMatchObject({ status: 'needs-user', quick: true, title: '方案：选哪个？', pendingQuestions: 2 })
    const { result } = await bridge.answer('ws', 'D-1', 'entry-0', { q1: { picked: [0], text: '' }, q2: { picked: [], text: '无' } }, '', S1)
    expect(result).toEqual({ delivered: 'in-window', callId: 'call-1' })
    await expect(pending).resolves.toEqual({ answers: [{ id: 'q1', selected: ['A2'] }, { id: 'q2', selected: [], custom: '无' }] })
    ctl.abort(new Error('cleanup')) // 窗口内作答后清理时的中止
    expect(tracked.get('call-1')?.status).toBe('answered')
    expect(late).not.toHaveBeenCalled()
    expect((await board.get('D-1')).status).toBe('answered')
  })

  it('窗口已过（timed 超时中止）：标 continued；之后作答走迟到回复', async () => {
    const { bridge, tracked, late } = setup()
    const ctl = new AbortController()
    const pending = bridge.ask({ sessionId: S1, workspaceId: 'ws', questions: QS, callId: 'call-2', signal: ctl.signal })
    await waitFor(() => expect(tracked.get('call-2')).toBeDefined())
    ctl.abort(new Error('ASK_TIMED_OUT'))
    await expect(pending).rejects.toThrow('ASK_TIMED_OUT')
    expect(tracked.get('call-2')?.status).toBe('continued')
    const { result } = await bridge.answer('ws', 'D-1', 'entry-0', { q1: { picked: [1], text: '' } }, '', S1)
    expect(result).toEqual({ delivered: 'late', callId: 'call-2' })
    expect(late).toHaveBeenCalledWith(S1, 'call-2', { answers: [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: [] }] })
    expect(tracked.get('call-2')?.status).toBe('answered')
  })

  it('迟到回复被会话拒绝：答复照写进讨论，提问回到 continued 可重试', async () => {
    const { bridge, tracked, board } = setup(async () => false)
    const ctl = new AbortController()
    void bridge.ask({ sessionId: S1, workspaceId: 'ws', questions: QS, callId: 'call-3', signal: ctl.signal }).catch(() => undefined)
    await waitFor(() => expect(tracked.get('call-3')).toBeDefined())
    ctl.abort(new Error('ASK_TIMED_OUT'))
    const { result } = await bridge.answer('ws', 'D-1', 'entry-0', { q1: { picked: [0], text: '' } }, '', S1)
    expect(result).toMatchObject({ delivered: 'failed', callId: 'call-3' })
    expect(tracked.get('call-3')?.status).toBe('continued')
    expect((await board.get('D-1')).body).toContain('flagship-form-answer')
  })

  it('legacy 阻塞版（没有 callId）被中止：标 dropped，之后作答只写讨论', async () => {
    const { bridge, tracked } = setup()
    const ctl = new AbortController()
    void bridge.ask({ sessionId: S1, workspaceId: 'ws', questions: QS, signal: ctl.signal }).catch(() => undefined)
    await waitFor(() => expect([...tracked.entries()].length).toBe(1))
    ctl.abort(new Error('stop'))
    expect([...tracked.entries()][0]?.[1].status).toBe('dropped')
    const { result } = await bridge.answer('ws', 'D-1', 'entry-0', { q1: { picked: [0], text: '' } }, '', S1)
    expect(result).toEqual({ delivered: 'none' })
  })

  it('续在会话最近操作过的未定论讨论里；问题里写了 D-n 则续在它里面', async () => {
    const { bridge, board, focus, tracked } = setup()
    await board.create({ title: '旧讨论', body: '主题', needsUser: false, createdBy: S1 })
    await board.create({ title: '另一个', body: '主题', needsUser: false, createdBy: S1 })
    focus.set(S1, 'D-1')
    void bridge.ask({ sessionId: S1, workspaceId: 'ws', questions: [{ id: 'q', question: '继续？', options: [{ label: '是' }, { label: '否' }] }], callId: 'c-a' })
    await waitFor(() => expect(tracked.get('c-a')?.discussionId).toBe('D-1'))
    expect(tracked.get('c-a')?.formKey).toBe('entry-0')
    expect((await board.get('D-1')).status).toBe('needs-user')
    void bridge.ask({ sessionId: S1, workspaceId: 'ws', questions: [{ id: 'q', question: '关于 D-2 的问题', options: [{ label: '是' }, { label: '否' }] }], callId: 'c-b' })
    await waitFor(() => expect(tracked.get('c-b')?.discussionId).toBe('D-2'))
    expect(focus.get(S1)).toBe('D-2')
    expect((await board.list()).length).toBe(2)
  })

  it('不是发起提问的会话不能作答送回', async () => {
    const { bridge, tracked } = setup()
    void bridge.ask({ sessionId: S1, workspaceId: 'ws', questions: QS, callId: 'c-x' })
    await waitFor(() => expect(tracked.get('c-x')).toBeDefined())
    await expect(bridge.answer('ws', 'D-1', 'entry-0', { q1: { picked: [0], text: '' } }, '', 'session-other')).rejects.toThrow('另一个会话')
  })

  it('用户在 DSH 原生卡片里答了迟到的提问：讨论里同步记一条；自己送回的不重复记', async () => {
    const { bridge, tracked, board } = setup()
    const ctl = new AbortController()
    void bridge.ask({ sessionId: S1, workspaceId: 'ws', questions: QS, callId: 'c-n', signal: ctl.signal }).catch(() => undefined)
    await waitFor(() => expect(tracked.get('c-n')).toBeDefined())
    ctl.abort(new Error('ASK_TIMED_OUT'))
    expect(await bridge.onNativeReply('c-n', { answers: [{ id: 'q1', selected: ['A2'] }] })).toBe(true)
    const d = await board.get('D-1')
    expect(d.body).toContain('在 DSH 的提问卡片里作答')
    expect(d.status).toBe('answered')
    expect(d.quick).toBe(true) // 原生作答不算「表单外追加文字」
    expect(tracked.get('c-n')?.status).toBe('native')
    expect(await bridge.onNativeReply('c-n', { answers: [] })).toBe(false)
  })
})
