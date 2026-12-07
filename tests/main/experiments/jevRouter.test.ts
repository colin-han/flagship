import { describe, expect, it } from 'vitest'
import { buildQuestions, buildState, createJevClient, explicitKind, JevError, parseAnswer, retryDelayMs, type JevFetch, type RouteContext } from '../../../src/main/experiments/jevRouter'

const roster = [
  { name: 'demo-architect', duty: '需求讨论与架构决策' },
  { name: 'demo-task-manager', duty: '任务看板管理' }
]
const ctx: RouteContext = {
  roster,
  recent: [1, 2, 3, 4].map((i) => ({ text: `历史输入 ${i}`, recipients: ['demo-architect'] })),
  board: Array.from({ length: 35 }, (_, i) => ({ id: `TK-${i + 1}`, title: `任务 ${i + 1}` }))
}

const body = (choice: string, confidence = 0.9, tokens = 100): string => JSON.stringify({ answers: { recipient: { choice, confidence, probabilities: { [choice]: confidence } }, is_board_question: { noul: 0.2 } }, usage: { input_tokens: tokens } })
const res = (status: number, text: string, headers: Record<string, string> = {}) => ({ status, text: async () => text, headers: { get: (n: string) => headers[n] ?? null } })

describe('buildState / buildQuestions', () => {
  it('state 含原文、最近 3 条、会话名单、最多 30 条未完成任务', () => {
    const s = buildState({ text: '帮我看看 TK-3' }, ctx) as { user_message: string; recent_messages: Array<{ message: string }>; sessions: unknown[]; open_tasks: string[] }
    expect(s.user_message).toBe('帮我看看 TK-3')
    expect(s.recent_messages.map((r) => r.message)).toEqual(['历史输入 2', '历史输入 3', '历史输入 4'])
    expect(s.sessions).toHaveLength(2)
    expect(s.open_tasks).toHaveLength(30)
    expect(s.open_tasks[0]).toBe('TK-1 任务 1')
  })
  it('超长输入被截断', () => {
    const s = buildState({ text: 'x'.repeat(5000) }, ctx) as { user_message: string }
    expect(Array.from(s.user_message).length).toBeLessThanOrEqual(2001)
  })
  it('questions：recipient 是 Choice（选项 = 会话名，criteria = 职责），is_board_question 是 Noul', () => {
    const q = buildQuestions(roster)
    expect(q.recipient.type).toBe('choice')
    expect(q.recipient.criteria).toEqual({ 'demo-architect': '需求讨论与架构决策', 'demo-task-manager': '任务看板管理' })
    expect(q.is_board_question.type).toBe('noul')
  })
})

describe('explicitKind', () => {
  it('识别各类明确标记', () => {
    expect(explicitKind({ text: 'hi', mentions: ['demo-reviewer'] })).toBe('mention')
    expect(explicitKind({ text: 'hi', configTargets: [{ kind: 'monitor', name: 'M-1' } as never] })).toBe('config')
    expect(explicitKind({ text: 'hi', targetRef: 'P-1' })).toBe('target')
    expect(explicitKind({ text: 'hi', replyTo: { seq: 3 } as never })).toBe('reply')
    expect(explicitKind({ text: '/loop 5m foo' })).toBe('skill')
    expect(explicitKind({ text: '普通输入 /不是 skill' })).toBeUndefined()
  })
})

describe('parseAnswer / retryDelayMs', () => {
  it('解析 choice / confidence / noul / usage', () => {
    expect(parseAnswer(JSON.parse(body('demo-architect', 0.8, 42)))).toMatchObject({ recipient: 'demo-architect', confidence: 0.8, boardProbability: 0.2, inputTokens: 42 })
  })
  it('结构不符抛错', () => {
    expect(() => parseAnswer({})).toThrow(JevError)
  })
  it('retry-after-ms > retry-after > 指数退避，上限 10 秒', () => {
    expect(retryDelayMs({ get: (n) => (n === 'retry-after-ms' ? '1500' : null) }, 0)).toBe(1500)
    expect(retryDelayMs({ get: (n) => (n === 'retry-after' ? '2' : null) }, 0)).toBe(2000)
    expect(retryDelayMs(undefined, 2)).toBe(2000)
    expect(retryDelayMs({ get: () => '999999' }, 0)).toBe(10_000)
  })
})

describe('createJevClient', () => {
  const mk = (responses: Array<ReturnType<typeof res>>, key: string | null = 'k') => {
    const calls: Array<{ headers: Record<string, string> }> = []
    const sleeps: number[] = []
    const fetch: JevFetch = async (_u, init) => {
      calls.push({ headers: init.headers })
      const r = responses.shift()
      if (!r) throw new Error('no more responses')
      return r
    }
    return { client: createJevClient({ fetch, apiKey: () => key ?? undefined, sleep: async (ms) => void sleeps.push(ms) }), calls, sleeps }
  }
  it('429 按 retry-after 重试后成功', async () => {
    const { client, calls, sleeps } = mk([res(429, '', { 'retry-after': '1' }), res(200, body('demo-architect'))])
    const a = await client.route({ text: 'x' }, ctx)
    expect(a.recipient).toBe('demo-architect')
    expect(calls).toHaveLength(2)
    expect(sleeps).toEqual([1000])
    expect(calls[0].headers.Authorization).toBe('Bearer k')
  })
  it('一直 429 时用完重试次数后抛 JevError(429)', async () => {
    const { client, calls } = mk(Array.from({ length: 4 }, () => res(429, '')))
    await expect(client.route({ text: 'x' }, ctx)).rejects.toMatchObject({ status: 429 })
    expect(calls).toHaveLength(4)
  })
  it('401 不重试，错误里没有密钥', async () => {
    const { client, calls } = mk([res(401, 'nope')])
    const err = await client.route({ text: 'x' }, ctx).catch((e: Error) => e)
    expect(err).toBeInstanceOf(JevError)
    expect((err as JevError).status).toBe(401)
    expect((err as Error).message).not.toContain('Bearer')
    expect(calls).toHaveLength(1)
  })
  it('没有 key 时不发请求', async () => {
    const { client, calls } = mk([], null)
    await expect(client.route({ text: 'x' }, ctx)).rejects.toThrow('API key')
    expect(calls).toHaveLength(0)
  })
})
