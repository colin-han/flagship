import { describe, expect, it } from 'vitest'
import {
  AUTH_ERROR_PATTERNS,
  LOGIN_SUCCESS_PATTERNS,
  LoginFlow,
  matchAuthError,
  matchLoginSuccess,
  RECOVERY_MESSAGE,
  stripAnsi,
  type LoginFlowDeps,
  type LoginSessionInfo
} from '../../src/main/loginFlow'
import type { LoginView } from '../../src/shared/login'
import type { SessionStatus } from '../../src/shared/types'

const MIN = 60_000

describe('认证失效 / 登录成功的模式匹配', () => {
  it('常见的认证失效输出都能匹配，并只返回匹配到的片段', () => {
    for (const text of [
      'Not logged in · Please run /login',
      'OAuth token has expired. Please run /login',
      'OAuth token expired',
      'Invalid API key · Fix external API key',
      '{"type":"error","error":{"type":"authentication_error","message":"x"}}',
      'API Error: 401 {"error":"unauthorized"}',
      'Invalid authentication credentials'
    ]) {
      const m = matchAuthError(text)
      expect(m, text).toBeDefined()
      expect(text).toContain(m?.snippet ?? '\0')
    }
    expect(AUTH_ERROR_PATTERNS.length).toBeGreaterThan(3)
  })

  it('普通输出不误报；片段限长；ANSI 控制序列被清掉后再匹配', () => {
    for (const text of ['正在编译 401 个文件', 'login page rendered', 'ok', 'HTTP 200']) expect(matchAuthError(text)).toBeUndefined()
    expect(matchAuthError(`Please run /login${'x'.repeat(500)}`)?.snippet.length).toBeLessThanOrEqual(120)
    expect(stripAnsi('\x1b[31mInvalid\x1b[0m \x1b[1mAPI key\x1b[0m')).toBe('Invalid API key')
    expect(matchAuthError(stripAnsi('\x1b[31mInvalid\x1b[0m \x1b[1mAPI key\x1b[0m'))).toBeDefined()
  })

  it('登录成功的标志', () => {
    for (const t of ['Login successful', 'Successfully logged in', 'Logged in as me@example.com']) expect(matchLoginSuccess(t)).toBe(true)
    expect(matchLoginSuccess('Please run /login')).toBe(false)
    expect(LOGIN_SUCCESS_PATTERNS.length).toBeGreaterThan(0)
  })
})

interface Harness {
  flow: LoginFlow
  clock: { t: number }
  sessions: LoginSessionInfo[]
  writes: Array<{ session: string; text: string }>
  injects: Array<{ session: string; text: string }>
  logs: Array<{ level: string; text: string }>
  views: LoginView[]
  authSets: Array<string[]>
  restarts: string[][]
  probes: string[]
  probeResult: { ok: boolean; detail?: string }
  timers: Array<{ fn: () => void; ms: number; cleared: boolean }>
  fire(ms: number): void
}

const s = (role: string, profile: string, status: SessionStatus = 'idle'): LoginSessionInfo => ({ name: `p-${role}`, role, profile, status })

function setup(sessions: LoginSessionInfo[], over: Partial<LoginFlowDeps> = {}): Harness {
  const h = {
    clock: { t: 1_000_000 },
    sessions,
    writes: [],
    injects: [],
    logs: [],
    views: [],
    authSets: [],
    restarts: [],
    probes: [],
    probeResult: { ok: true } as { ok: boolean; detail?: string },
    timers: []
  } as unknown as Harness
  h.flow = new LoginFlow({
    listSessions: () => h.sessions,
    write: (session, text) => void h.writes.push({ session, text }),
    inject: (session, text) => void h.injects.push({ session, text }),
    probe: async (profile) => {
      h.probes.push(profile)
      return h.probeResult
    },
    restartSessions: async (names) => void h.restarts.push(names),
    log: (level, text) => void h.logs.push({ level, text }),
    onChange: (view, auth) => {
      h.views.push(structuredClone(view))
      h.authSets.push([...auth].sort())
    },
    now: () => h.clock.t,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false }
      h.timers.push(t)
      return t
    },
    clearTimer: (t) => void ((t as { cleared: boolean }).cleared = true),
    ...over
  })
  h.fire = (ms) => {
    h.clock.t += ms
    for (const t of h.timers.filter((x) => !x.cleared && x.ms <= ms)) {
      t.cleared = true
      t.fn()
    }
  }
  return h
}

const ERR = 'Not logged in · Please run /login'
const phaseOf = (h: Harness, profile = 'claude-official'): string | undefined => h.flow.view.profiles.find((p) => p.profile === profile)?.phase
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('检测与确认框', () => {
  it('会话输出认证失效：标记 authRequired，弹出确认框（profile、需要登录的会话、默认执行会话）', () => {
    const h = setup([s('triage', 'claude-official', 'busy'), s('worker-1', 'claude-official', 'idle'), s('worker-2', 'claude-official', 'busy')])
    h.flow.onOutput('p-triage', `x\n${ERR}\n`)
    expect(h.flow.authRequired.has('p-triage')).toBe(true)
    const st = h.flow.view.profiles[0]
    expect(st).toMatchObject({ profile: 'claude-official', phase: 'prompt', sessions: ['p-triage'], defaultRunner: 'p-worker-1' })
    expect(st.candidates).toEqual(['p-triage', 'p-worker-1', 'p-worker-2'])
    expect(h.logs.some((l) => l.level === 'error' && l.text.includes('p-triage 需要重新登录'))).toBe(true)
    // 日志只含匹配到的错误片段，不含周围的输出
    expect(h.logs.map((l) => l.text).join('\n')).not.toContain('x\n')
  })

  it('跨数据块的错误文本也能匹配；ANSI 序列不影响', () => {
    const h = setup([s('triage', 'claude-official')])
    h.flow.onOutput('p-triage', '\x1b[31mPlease ru')
    expect(phaseOf(h)).toBeUndefined()
    h.flow.onOutput('p-triage', 'n /login\x1b[0m')
    expect(phaseOf(h)).toBe('prompt')
  })

  it('同一 profile 进行中不重复触发；多个会话需要登录合并成一个确认框，列出全部', () => {
    const h = setup([s('triage', 'claude-official'), s('architect', 'claude-official')])
    h.flow.onOutput('p-triage', ERR)
    h.flow.onOutput('p-triage', ERR)
    h.flow.onOutput('p-architect', ERR)
    expect(h.flow.view.profiles).toHaveLength(1)
    expect(h.flow.view.profiles[0].sessions).toEqual(['p-triage', 'p-architect'])
    expect(h.logs.filter((l) => l.level === 'error')).toHaveLength(2) // 每个会话只记一次
  })

  it('按 Model Provider 分组：不同 profile 各自独立的流程', () => {
    const h = setup([s('triage', 'claude-official'), s('worker-1', 'my-proxy')])
    h.flow.onOutput('p-triage', ERR)
    h.flow.onOutput('p-worker-1', ERR)
    expect(h.flow.view.profiles.map((p) => [p.profile, p.sessions])).toEqual([
      ['claude-official', ['p-triage']],
      ['my-proxy', ['p-worker-1']]
    ])
  })

  it('不属于任何会话的输出被忽略', () => {
    const h = setup([s('triage', 'claude-official')])
    h.flow.onOutput('nobody', ERR)
    expect(h.flow.view.profiles).toEqual([])
  })

  it('执行会话的选择规则：空闲的优先；没有空闲的选第一个需要登录的', () => {
    const h = setup([s('a', 'p', 'busy'), s('b', 'p', 'busy')])
    h.flow.onOutput('p-b', ERR)
    expect(h.flow.view.profiles[0].defaultRunner).toBe('p-b')
  })

  it('稍后：关闭确认框并在冷却期内不再为该 profile 弹框（左栏标记仍在）；冷却过后再次出现会重新弹框', async () => {
    const h = setup([s('triage', 'claude-official'), s('architect', 'claude-official')])
    h.flow.onOutput('p-triage', ERR)
    await h.flow.act({ action: 'later', profile: 'claude-official' })
    expect(h.flow.view.profiles).toEqual([])
    expect(h.flow.authRequired.has('p-triage')).toBe(true)
    h.flow.onOutput('p-architect', ERR) // 冷却期内的新检测
    expect(h.flow.view.profiles).toEqual([])
    expect(h.flow.authRequired.has('p-architect')).toBe(true)
    h.clock.t += 11 * MIN
    h.sessions = [s('triage', 'claude-official'), s('architect', 'claude-official'), s('worker-1', 'claude-official')]
    h.flow.onOutput('p-worker-1', ERR)
    expect(phaseOf(h)).toBe('prompt')
  })

  it('会话重启（starting）或停止（offline）后清除需要登录标记；全部清除后确认框自动关闭', () => {
    const h = setup([s('triage', 'claude-official')])
    h.flow.onOutput('p-triage', ERR)
    h.sessions = [s('triage', 'claude-official', 'starting')]
    h.flow.onSessions()
    expect(h.flow.authRequired.size).toBe(0)
    expect(h.flow.view.profiles).toEqual([])
  })
})

describe('登录与验证', () => {
  async function startLogin(h: Harness, runner = 'p-worker-1'): Promise<void> {
    await h.flow.act({ action: 'start', profile: 'claude-official', runner })
  }

  it('确认后向执行会话的终端写入 /login 回车；等待阶段有 10 分钟截止；取消则结束', async () => {
    const h = setup([s('triage', 'claude-official'), s('worker-1', 'claude-official')])
    h.flow.onOutput('p-triage', ERR)
    await startLogin(h)
    expect(h.writes).toEqual([{ session: 'p-worker-1', text: '/login\r' }])
    const st = h.flow.view.profiles[0]
    expect(st).toMatchObject({ phase: 'waiting', runner: 'p-worker-1' })
    expect(st.deadline).toBe(h.clock.t + 10 * MIN)
    expect(h.timers.at(-1)?.ms).toBe(10 * MIN)
    await h.flow.act({ action: 'cancel', profile: 'claude-official' })
    expect(h.flow.view.profiles).toEqual([])
    expect(h.timers.at(-1)?.cleared).toBe(true)
  })

  it('activeSessions：等待登录的执行会话与恢复观察中的会话需要保持终端挂载（TK-116）', async () => {
    const h = setup([s('triage', 'claude-official'), s('worker-1', 'claude-official')])
    expect(h.flow.activeSessions()).toEqual([])
    h.flow.onOutput('p-triage', ERR)
    expect(h.flow.activeSessions()).toEqual([]) // 只是弹出确认框：还不需要
    await startLogin(h)
    expect(h.flow.activeSessions()).toEqual(['p-worker-1'])
    h.flow.onOutput('p-worker-1', '… Login successful …')
    await flush()
    expect(h.flow.activeSessions()).toEqual(['p-triage']) // 恢复观察中的会话
  })

  it('不属于该 profile 的执行会话被拒绝；非 prompt / failed 阶段的 start 忽略', async () => {
    const h = setup([s('triage', 'claude-official'), s('worker-1', 'my-proxy')])
    h.flow.onOutput('p-triage', ERR)
    await expect(h.flow.act({ action: 'start', profile: 'claude-official', runner: 'p-worker-1' })).rejects.toThrow('不属于 profile')
    await startLogin(h, 'p-triage')
    await startLogin(h, 'p-triage') // 已在 waiting：忽略
    expect(h.writes).toHaveLength(1)
  })

  it('登录成功（成功输出）→ 探测凭据 → 通知所有需要登录的会话继续 → 正常输出后恢复，标记清除，流程结束', async () => {
    const h = setup([s('triage', 'claude-official'), s('architect', 'claude-official'), s('worker-1', 'claude-official')])
    h.flow.onOutput('p-triage', ERR)
    h.flow.onOutput('p-architect', ERR)
    await startLogin(h)
    h.flow.onOutput('p-worker-1', '… Login successful …')
    expect(phaseOf(h)).toBe('verifying')
    await flush()
    expect(h.probes).toEqual(['claude-official'])
    expect(phaseOf(h)).toBe('recovering')
    expect(h.injects).toEqual([
      { session: 'p-triage', text: RECOVERY_MESSAGE },
      { session: 'p-architect', text: RECOVERY_MESSAGE }
    ])
    // 两分钟的观察窗口；两个会话都出现正常输出
    h.flow.onOutput('p-triage', '好的，继续工作')
    h.flow.onOutput('p-architect', '继续')
    h.fire(2 * MIN)
    expect(h.flow.view.profiles).toEqual([])
    expect(h.flow.authRequired.size).toBe(0)
    expect(h.logs.some((l) => l.text.includes('全部会话已恢复'))).toBe(true)
  })

  it('只有执行会话的成功输出才算登录成功（别的会话输出同样的文本不触发）', async () => {
    const h = setup([s('triage', 'claude-official'), s('worker-1', 'claude-official')])
    h.flow.onOutput('p-triage', ERR)
    await startLogin(h)
    h.flow.onOutput('p-triage', 'Login successful')
    expect(phaseOf(h)).toBe('waiting')
  })

  it('登录超时（10 分钟没有成功标志）：进入失败，提示超时，可重新登录', async () => {
    const h = setup([s('triage', 'claude-official'), s('worker-1', 'claude-official')])
    h.flow.onOutput('p-triage', ERR)
    await startLogin(h)
    h.fire(10 * MIN)
    const st = h.flow.view.profiles[0]
    expect(st.phase).toBe('failed')
    expect(st.message).toContain('登录超时')
    expect(st.sessions).toEqual(['p-triage'])
    expect(h.logs.some((l) => l.level === 'error' && l.text.includes('登录超时'))).toBe(true)
    await h.flow.act({ action: 'relogin', profile: 'claude-official' })
    expect(phaseOf(h)).toBe('prompt')
  })

  it('凭据探测失败：不通知会话，进入失败并带原因', async () => {
    const h = setup([s('triage', 'claude-official'), s('worker-1', 'claude-official')])
    h.probeResult = { ok: false, detail: '退出码 1：Invalid API key' }
    h.flow.onOutput('p-triage', ERR)
    await startLogin(h)
    h.flow.onOutput('p-worker-1', 'Login successful')
    await flush()
    expect(h.injects).toEqual([])
    expect(h.flow.view.profiles[0]).toMatchObject({ phase: 'failed' })
    expect(h.flow.view.profiles[0].message).toContain('凭据探测失败：退出码 1：Invalid API key')
  })

  it('探测抛错同样算失败', async () => {
    const h = setup([s('triage', 'claude-official')], {
      probe: async () => {
        throw new Error('spawn error')
      }
    })
    h.flow.onOutput('p-triage', ERR)
    await startLogin(h, 'p-triage')
    h.flow.onOutput('p-triage', 'Login successful')
    await flush()
    expect(h.flow.view.profiles[0].message).toContain('spawn error')
  })

  it('部分失败：仍输出认证错误或没有任何响应的会话进入失败，列出原因；恢复的清除标记', async () => {
    const h = setup([s('triage', 'claude-official'), s('architect', 'claude-official'), s('worker-1', 'claude-official')])
    h.flow.onOutput('p-triage', ERR)
    h.flow.onOutput('p-architect', ERR)
    h.flow.onOutput('p-worker-1', ERR)
    await startLogin(h)
    h.flow.onOutput('p-worker-1', 'Login successful')
    await flush()
    h.flow.onOutput('p-triage', '恢复了')
    h.flow.onOutput('p-architect', 'API Error: 401 unauthorized') // 注入后再次认证失败
    // worker-1 没有任何输出
    h.fire(2 * MIN)
    const st = h.flow.view.profiles[0]
    expect(st.phase).toBe('failed')
    expect(st.failures).toEqual([
      { session: 'p-architect', detail: 'API Error: 401' },
      { session: 'p-worker-1', detail: '2 分钟内没有任何响应' }
    ])
    expect([...h.flow.authRequired].sort()).toEqual(['p-architect', 'p-worker-1'])
  })

  it('一轮工作做完（忙→闲）且没有再出现认证错误：提前判定恢复，不必等满 2 分钟', async () => {
    const h = setup([s('triage', 'claude-official', 'idle'), s('worker-1', 'claude-official')])
    h.flow.onOutput('p-triage', ERR)
    await startLogin(h)
    h.flow.onOutput('p-worker-1', 'Login successful')
    await flush()
    h.sessions = [s('triage', 'claude-official', 'busy'), s('worker-1', 'claude-official')]
    h.flow.onSessions()
    h.sessions = [s('triage', 'claude-official', 'idle'), s('worker-1', 'claude-official')]
    h.flow.onSessions()
    expect(h.flow.view.profiles).toEqual([])
    expect(h.flow.authRequired.size).toBe(0)
  })

  it('失败后的选项：重启这些会话（只重启仍失败的）/ 忽略（冷却期内不再弹框）', async () => {
    const h = setup([s('triage', 'claude-official'), s('architect', 'claude-official'), s('worker-1', 'claude-official')])
    h.flow.onOutput('p-triage', ERR)
    h.flow.onOutput('p-architect', ERR)
    await startLogin(h)
    h.flow.onOutput('p-worker-1', 'Login successful')
    await flush()
    h.flow.onOutput('p-triage', '恢复了')
    h.fire(2 * MIN) // architect 没响应 → 失败
    expect(h.flow.view.profiles[0].failures.map((f) => f.session)).toEqual(['p-architect'])
    await h.flow.act({ action: 'restart', profile: 'claude-official' })
    expect(h.restarts).toEqual([['p-architect']])
    expect(h.flow.view.profiles).toEqual([])

    // 忽略
    const g = setup([s('triage', 'claude-official'), s('worker-1', 'claude-official')])
    g.flow.onOutput('p-triage', ERR)
    await g.flow.act({ action: 'start', profile: 'claude-official', runner: 'p-worker-1' })
    g.fire(10 * MIN) // 超时失败
    await g.flow.act({ action: 'ignore', profile: 'claude-official' })
    expect(g.flow.view.profiles).toEqual([])
    g.flow.onOutput('p-worker-1', ERR)
    expect(g.flow.view.profiles).toEqual([]) // 冷却期内不再弹
  })

  it('不记录任何凭据：事件日志与状态里只有匹配到的错误片段、会话名和固定文案', async () => {
    const h = setup([s('triage', 'claude-official'), s('worker-1', 'claude-official')])
    h.flow.onOutput('p-triage', `token=sk-ant-secret-123 ${ERR} refresh=abc`)
    await startLogin(h)
    h.flow.onOutput('p-worker-1', 'Login successful for sk-ant-secret-456')
    await flush()
    const dump = JSON.stringify({ logs: h.logs, views: h.views, writes: h.writes, injects: h.injects })
    expect(dump).not.toContain('sk-ant')
    expect(dump).not.toContain('refresh=abc')
  })

  it('通知变化：onChange 带上当前需要登录的会话集合', async () => {
    const h = setup([s('triage', 'claude-official')])
    h.flow.onOutput('p-triage', ERR)
    expect(h.authSets.at(-1)).toEqual(['p-triage'])
  })
})
