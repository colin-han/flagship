import { describe, expect, it, vi } from 'vitest'
import { createApi, sameOrigin, type ApiPorts } from '../src/api'
import { MemoryKvTable } from '../src/kv'
import { QuestionBridge } from '../src/questions'
import type { TrackedQuestion } from '../src/types'
import { makeBoards } from './helpers'

function setup() {
  const { boardFor } = makeBoards()
  const bridge = new QuestionBridge({ boardFor, focusOf: () => undefined, setFocus: async () => undefined, tracked: new MemoryKvTable<TrackedQuestion>(), lateAnswer: async () => true })
  const sessions: Record<string, string> = { 'session-a': 'ws-1', 'session-b': 'ws-2' }
  const notify = vi.fn<ApiPorts['notifySubscribers']>(async () => undefined)
  const api = createApi({
    boardFor,
    bridge,
    workspaceOfSession: (s) => (sessions[s] ? { id: sessions[s] as string, title: `项目 ${sessions[s]}` } : undefined),
    workspaceExists: (id) => id === 'ws-1' || id === 'ws-2',
    notifySubscribers: notify
  })
  return { api, notify, board: boardFor('ws-1') }
}

const q = (o: Record<string, string>) => new URLSearchParams(o)

describe('tab 的 HTTP 接口', () => {
  it('context：按会话找 workspace', async () => {
    const { api } = setup()
    expect(await api({ method: 'GET', path: 'api/context', query: q({ sessionId: 'session-a' }) })).toEqual({ status: 200, body: { workspaceId: 'ws-1', title: '项目 ws-1' } })
    expect((await api({ method: 'GET', path: 'api/context', query: q({ sessionId: 'nope' }) })).status).toBe(404)
  })

  it('写操作：会话必须属于请求的 workspace', async () => {
    const { api, board } = setup()
    await board.create({ title: 't', body: '主题', needsUser: false, createdBy: 'session-a' })
    const r = await api({ method: 'POST', path: 'api/reply', query: q({}), body: { workspaceId: 'ws-1', sessionId: 'session-b', id: 'D-1', body: 'hi' } })
    expect(r.status).toBe(403)
    expect((await api({ method: 'POST', path: 'api/reply', query: q({}), body: { workspaceId: 'ws-9', sessionId: 'session-a', id: 'D-1', body: 'hi' } })).status).toBe(404)
    expect((await api({ method: 'POST', path: 'api/reply', query: q({}), body: { workspaceId: 'ws-1', id: 'D-1', body: 'hi' } })).status).toBe(400)
  })

  it('回复 / 作答 / 定论 / 关闭，并通知订阅者', async () => {
    const { api, board, notify } = setup()
    await board.create({ title: 't', body: '主题', needsUser: true, createdBy: 'session-a', questions: [{ id: 'q1', prompt: '选？', type: 'single', options: ['A', 'B'] }] })
    const base = { workspaceId: 'ws-1', sessionId: 'session-a', id: 'D-1' }
    const detail = await api({ method: 'GET', path: 'api/discussion', query: q({ workspaceId: 'ws-1', id: 'D-1' }) })
    expect(detail.body).toMatchObject({ id: 'D-1', topic: '主题', forms: [{ key: 'entry-0', answered: false }], entries: [{ index: 0, formKey: 'entry-0' }] })
    const ans = await api({ method: 'POST', path: 'api/answer', query: q({}), body: { ...base, formKey: 'entry-0', answers: { q1: { picked: [1], text: '' } } } })
    expect(ans.body).toMatchObject({ status: 'answered', delivery: { delivered: 'none' } })
    expect(notify).toHaveBeenCalledTimes(1)
    expect((await api({ method: 'POST', path: 'api/settle', query: q({}), body: base })).body).toMatchObject({ error: expect.stringContaining('结论') })
    expect((await api({ method: 'POST', path: 'api/settle', query: q({}), body: { ...base, conclusion: '选 B' } })).body).toEqual({ discussion: 'D-1', status: 'settled' })
    expect((await board.get('D-1')).body).toContain('## 结论\n\n选 B')
    await board.create({ title: 't2', body: '主题', needsUser: false, createdBy: 'session-a' })
    expect((await api({ method: 'POST', path: 'api/close', query: q({}), body: { ...base, id: 'D-2' } })).status).toBe(400)
    expect((await api({ method: 'POST', path: 'api/close', query: q({}), body: { ...base, id: 'D-2', reason: '不做了' } })).body).toEqual({ discussion: 'D-2', status: 'closed' })
    const list = await api({ method: 'GET', path: 'api/discussions', query: q({ workspaceId: 'ws-1' }) })
    expect((list.body as { discussions: { id: string; status: string }[] }).discussions.map((d) => `${d.id}:${d.status}`)).toEqual(['D-1:settled', 'D-2:closed'])
  })

  it('未知接口与方法', async () => {
    const { api } = setup()
    expect((await api({ method: 'GET', path: 'api/x', query: q({}) })).status).toBe(404)
    expect((await api({ method: 'PUT', path: 'api/reply', query: q({}) })).status).toBe(405)
  })

  it('同源校验', () => {
    expect(sameOrigin('http://127.0.0.1:3977', '127.0.0.1:3977')).toBe(true)
    expect(sameOrigin('http://evil.example', '127.0.0.1:3977')).toBe(false)
    expect(sameOrigin(undefined, '127.0.0.1:3977')).toBe(false)
    expect(sameOrigin('not a url', 'x')).toBe(false)
  })
})
