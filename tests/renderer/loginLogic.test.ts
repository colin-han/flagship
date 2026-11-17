import { describe, expect, it } from 'vitest'
import type { LoginProfileState } from '../../src/shared/login'
import { pickRunner } from '../../src/shared/login'
import { describeLogin, minutesLeft } from '../../src/renderer/loginLogic'

const st = (over: Partial<LoginProfileState> = {}): LoginProfileState => ({ profile: 'claude-official', phase: 'prompt', sessions: ['p-triage', 'p-worker-1'], candidates: ['p-triage', 'p-worker-1'], failures: [], ...over })

describe('describeLogin：确认框 / 顶部条文案', () => {
  it('prompt：弹框，写明需要登录的会话与 profile（会话名去掉项目前缀）', () => {
    const u = describeLogin(st(), 'p')
    expect(u.kind).toBe('modal')
    expect(u.text).toBe('需要重新登录：triage、worker-1（profile：claude-official）')
  })
  it('waiting / verifying / recovering：顶部条', () => {
    const w = describeLogin(st({ phase: 'waiting', runner: 'p-worker-1' }), 'p')
    expect(w.kind).toBe('bar')
    expect(w.text).toBe('请先点【我要干预】，再在终端（worker-1）中完成登录（可能会打开浏览器）')
    expect(w.interveneTarget).toBe('p-worker-1') // 完整会话名：登录条据此切换并进入干预
    expect(describeLogin(st({ phase: 'waiting' }), 'p').interveneTarget).toBeUndefined() // 没有执行登录的会话时不提供按钮
    expect(describeLogin(st({ phase: 'verifying' }), 'p')).toMatchObject({ kind: 'bar', text: '登录成功，正在验证凭据…' })
    expect(describeLogin(st({ phase: 'verifying' }), 'p').interveneTarget).toBeUndefined()
    expect(describeLogin(st({ phase: 'recovering', sessions: ['p-a', 'p-b'] }), 'p').text).toBe('凭据有效，等待 2 个会话恢复…')
  })
  it('failed：弹框，列出仍失败的会话与错误原文；超时 / 探测失败没有失败会话时写明仍需登录的会话', () => {
    const f = describeLogin(st({ phase: 'failed', message: '2 个会话登录后仍未恢复', failures: [{ session: 'p-triage', detail: 'API Error: 401' }] }), 'p')
    expect(f.kind).toBe('modal')
    expect(f.failures).toEqual([{ session: 'triage', detail: 'API Error: 401' }])
    expect(f.text).toContain('2 个会话登录后仍未恢复')
    const t = describeLogin(st({ phase: 'failed', message: '登录超时（10 分钟内没有看到登录成功）' }), 'p')
    expect(t.text).toContain('登录超时')
    expect(t.text).toContain('仍需要登录：triage、worker-1')
  })
  it('minutesLeft 向上取整，最少 0', () => {
    expect(minutesLeft(10 * 60_000, 0)).toBe(10)
    expect(minutesLeft(61_000, 0)).toBe(2)
    expect(minutesLeft(0, 5)).toBe(0)
  })
})

describe('pickRunner：执行登录的会话选择规则', () => {
  it('优先空闲的会话；没有空闲的选第一个需要登录的；都不满足取第一个', () => {
    expect(pickRunner([{ name: 'a', status: 'busy' }, { name: 'b', status: 'idle' }], ['a'])).toBe('b')
    expect(pickRunner([{ name: 'a', status: 'busy' }, { name: 'b', status: 'busy' }], ['b'])).toBe('b')
    expect(pickRunner([{ name: 'a', status: 'busy' }, { name: 'b', status: 'offline' }], [])).toBe('a')
    expect(pickRunner([], [])).toBeUndefined()
  })
})
