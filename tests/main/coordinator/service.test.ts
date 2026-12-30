import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { COORDINATOR_IDLE_MS, CoordinatorService, NETWORK_RETRY_MS } from '../../../src/main/coordinator/coordinatorService'
import type { CoordinatorQueries } from '../../../src/main/coordinator/queries'
import { COORDINATOR_MCP_SESSION, COORDINATOR_MEMORY, COORDINATOR_TOOLS } from '../../../src/main/coordinator/tools'
import { deliveryOf } from '../../../src/main/coordinator/transcript'
import type { ChatProcess } from '../../../src/main/project/setupAssistant'
import type { SetupRuntimeConfig } from '../../../src/main/project/setupRuntime'
import type { CoordinatorPush } from '../../../src/shared/coordinator'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { waitFor } from '../../helpers/waitFor'

const Q1 = '00000000-0000-4000-8000-000000000001'
const Q2 = '00000000-0000-4000-8000-000000000002'
const Q3 = '00000000-0000-4000-8000-000000000003'

interface Line {
  uuid: string
  message: { content: string }
}

class FakeProc implements ChatProcess {
  lines: Line[] = []
  kills: string[] = []
  private out: ((c: string) => void)[] = []
  private err: ((c: string) => void)[] = []
  private exits: ((code: number | null) => void)[] = []
  private done: { code: number | null } | undefined
  constructor(
    readonly args: string[],
    private readonly transcript: (row: unknown) => void
  ) {}
  write(d: string): void {
    const l = JSON.parse(d) as Line
    this.lines.push(l)
    this.transcript({ type: 'user', uuid: l.uuid, message: { role: 'user', content: l.message.content } })
  }
  onStdout(cb: (c: string) => void): void {
    this.out.push(cb)
  }
  onStderr(cb: (c: string) => void): void {
    this.err.push(cb)
  }
  onExit(cb: (code: number | null) => void): void {
    if (this.done) cb(this.done.code)
    else this.exits.push(cb)
  }
  kill(s: 'SIGTERM' | 'SIGKILL'): void {
    this.kills.push(s)
    this.exit(null)
  }
  emit(...rows: unknown[]): void {
    for (const cb of this.out) cb(rows.map((r) => `${JSON.stringify(r)}\n`).join(''))
  }
  fail(text: string, code: number): void {
    for (const cb of this.err) cb(text)
    this.exit(code)
  }
  exit(code: number | null): void {
    if (this.done) return
    this.done = { code }
    for (const cb of this.exits.splice(0)) cb(code)
  }
  /** 写会话记录：答完一轮 */
  record(text: string): void {
    this.transcript({ type: 'assistant', message: { id: `m-${text}`, content: [{ type: 'text', text }], stop_reason: 'end_turn' } })
  }
  answer(text: string): void {
    this.record(text)
    this.emit(
      { type: 'stream_event', event: { type: 'message_start', message: { id: `m-${text}` } } },
      { type: 'assistant', message: { id: `m-${text}`, content: [{ type: 'text', text }] } },
      { type: 'result', subtype: 'success', is_error: false, result: text }
    )
  }
  arg(name: string): string | undefined {
    const i = this.args.indexOf(name)
    return i < 0 ? undefined : this.args[i + 1]
  }
}

let dir: string
let clock: ManualClock
let enabled: boolean
let runtime: SetupRuntimeConfig
let procs: FakeProc[]
let transcripts: Map<string, string>
let pushes: CoordinatorPush[]
let services: CoordinatorService[]
let notified: string[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'coordinator-'))
  clock = manualClock()
  enabled = true
  runtime = { model: 'model-a' }
  procs = []
  transcripts = new Map()
  pushes = []
  services = []
  notified = []
})
afterEach(async () => {
  for (const s of services) {
    s.dispose()
    await s.whenIdle()
  }
  await rm(dir, { recursive: true, force: true })
})

function make(): CoordinatorService {
  const s = new CoordinatorService({
    dir,
    enabled: () => enabled,
    runtime: () => runtime,
    spawn: (_cwd, args) => {
      const id = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1]
      const p = new FakeProc(args, (row) => transcripts.set(id, `${transcripts.get(id) ?? ''}${JSON.stringify(row)}\n`))
      procs.push(p)
      return p
    },
    mcpPort: 1,
    sessionName: 'flagship-coordinator',
    queries: {} as CoordinatorQueries,
    requests: { send: async () => ({ id: 'X-1', toName: 'demo' }), list: async () => [] },
    notifyUser: (t) => void notified.push(t),
    redact: (t) => t.replaceAll('hunter2', '***'),
    readTranscript: async (_cwd, id) => transcripts.get(id),
    push: (ev) => void pushes.push(ev),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer as (t: unknown) => void
  })
  services.push(s)
  return s
}

const lineCount = (n: number): Promise<void> => waitFor(() => expect(procs.flatMap((p) => p.lines)).toHaveLength(n))
const texts = async (s: CoordinatorService): Promise<string[]> => (await s.view()).messages.map((m) => `${m.role}:${m.text}`)
const state = async (s: CoordinatorService, id: string): Promise<string | undefined> => (await s.view()).messages.find((m) => m.id === id)?.state
const settled = async (s: CoordinatorService, status: string): Promise<void> => waitFor(async () => expect((await s.view()).status).toBe(status))
/** 答完并开始计空闲时间 */
const resting = (): Promise<void> => waitFor(() => expect(clock.pending()).toBe(1))
const token = async (): Promise<string> => /Bearer ([0-9a-f]+)/.exec(await readFile(join(dir, 'mcp', `${COORDINATOR_MCP_SESSION}.json`), 'utf8'))?.[1] ?? ''

describe('开关与启动', () => {
  it('关着时不启动进程、不收消息；打开后收到消息才启动', async () => {
    enabled = false
    const s = make()
    s.settingsChanged()
    await expect(s.send(Q1, '在吗')).rejects.toThrow('没有打开')
    expect(procs).toHaveLength(0)
    enabled = true
    s.settingsChanged()
    await s.whenIdle()
    expect(procs).toHaveLength(0)
    expect((await s.view()).status).toBe('dormant')
    await s.send(Q1, '在吗')
    await lineCount(1)
    expect(procs).toHaveLength(1)
  })

  it('启动参数禁掉全部内置工具，只放行自己的只读工具', async () => {
    const s = make()
    await s.send(Q1, '在吗')
    await lineCount(1)
    const p = procs[0]
    expect(p.arg('--tools')).toBe('')
    expect(p.arg('--allowedTools')).toBe(COORDINATOR_TOOLS.map((t) => `mcp__flagship__${t}`).join(','))
    expect(p.arg('--permission-mode')).toBe('default')
    expect(p.arg('--permission-prompts')).toBe('none')
    expect(p.arg('--setting-sources')).toBe('')
    expect(p.args).toContain('--strict-mcp-config')
    expect(p.args).toContain('--disable-slash-commands')
    expect(p.arg('--model')).toBe('model-a')
  })

  it('答到一半关掉开关：结束进程、数据保留；重新打开后接着答', async () => {
    const s = make()
    await s.send(Q1, '进展如何')
    await lineCount(1)
    enabled = false
    s.settingsChanged()
    expect(procs[0].kills).toEqual(['SIGTERM'])
    procs[0].emit({ type: 'result', subtype: 'success', is_error: false, result: '晚到的' })
    expect(await texts(s)).toEqual(['user:进展如何'])
    enabled = true
    s.settingsChanged()
    await lineCount(2)
    expect(procs[1].lines[0].message.content).toContain('请重新完整回答')
    procs[1].answer('都好')
    await waitFor(async () => expect(await texts(s)).toEqual(['user:进展如何', 'assistant:都好']))
  })
})

describe('对话', () => {
  it('忙碌时发的消息排队，一次投一条，回答跟在各自的问题后面', async () => {
    const s = make()
    await s.send(Q1, '问题一')
    await lineCount(1)
    await s.send(Q2, '问题二')
    await s.send(Q2, '问题二')
    await s.send(Q3, '问题三')
    expect(await state(s, Q2)).toBe('queued')
    expect(procs[0].lines).toHaveLength(1)
    procs[0].answer('答一')
    await lineCount(2)
    procs[0].answer('答二')
    await lineCount(3)
    procs[0].answer('答三')
    await settled(s, 'idle')
    expect(await texts(s)).toEqual(['user:问题一', 'assistant:答一', 'user:问题二', 'assistant:答二', 'user:问题三', 'assistant:答三'])
    expect(procs[0].lines.map((l) => l.uuid)).toEqual([Q1, Q2, Q3])
    expect(procs).toHaveLength(1)
  })

  it('答完空闲一会儿就结束进程，再问时接着同一个会话', async () => {
    const s = make()
    await s.send(Q1, '一')
    await lineCount(1)
    procs[0].answer('甲')
    await resting()
    clock.advance(COORDINATOR_IDLE_MS - 1)
    expect(procs[0].kills).toEqual([])
    clock.advance(1)
    expect(procs[0].kills).toEqual(['SIGTERM'])
    expect((await s.view()).status).toBe('dormant')
    await s.send(Q2, '二')
    await lineCount(2)
    expect(procs[1].arg('--resume')).toBe(procs[0].arg('--session-id'))
    procs[1].answer('乙')
    await settled(s, 'idle')
    expect(await texts(s)).toEqual(['user:一', 'assistant:甲', 'user:二', 'assistant:乙'])
  })

  it('会话记录没了：换新会话，带上最近的对话', async () => {
    const s = make()
    await s.send(Q1, '一')
    await lineCount(1)
    procs[0].answer('甲')
    await resting()
    clock.advance(COORDINATOR_IDLE_MS)
    transcripts.clear()
    await s.send(Q2, '二')
    await lineCount(2)
    expect(procs[1].arg('--resume')).toBeUndefined()
    expect(procs[1].arg('--session-id')).not.toBe(procs[0].arg('--session-id'))
    expect(procs[1].lines[0].message.content).toMatch(/新开的会话[\s\S]*用户：一[\s\S]*你：甲[\s\S]*二$/)
  })

  it('换了模型：下一条消息用新的，不打断正在答的', async () => {
    const s = make()
    await s.send(Q1, '一')
    await lineCount(1)
    runtime = { model: 'model-b' }
    s.settingsChanged()
    expect(procs[0].kills).toEqual([])
    procs[0].answer('甲')
    await settled(s, 'idle')
    await s.send(Q2, '二')
    await lineCount(2)
    expect(procs[0].kills).toEqual(['SIGTERM'])
    expect(procs[1].arg('--model')).toBe('model-b')
  })

  it('进程意外退出：标成没答成并写明原因（打码），后面排队的照常处理，可以重试', async () => {
    const s = make()
    await s.send(Q1, '一')
    await lineCount(1)
    await s.send(Q2, '二')
    procs[0].fail('boom hunter2', 1)
    await lineCount(2)
    const failed = (await s.view()).messages.find((m) => m.id === Q1)
    expect(failed).toMatchObject({ state: 'failed', error: '会话意外退出（退出码 1）：boom ***' })
    procs[1].answer('乙')
    await settled(s, 'idle')
    await s.retry(Q1)
    await lineCount(3)
    procs[1].answer('甲')
    await settled(s, 'idle')
    expect(await texts(s)).toEqual(['user:一', 'assistant:甲', 'user:二', 'assistant:乙'])
  })

  it('停止回答', async () => {
    const s = make()
    await s.send(Q1, '一')
    await lineCount(1)
    await s.stop()
    expect((await s.view()).messages[0]).toMatchObject({ state: 'failed', error: '已停止' })
    expect(procs[0].kills).toEqual(['SIGTERM'])
  })

  it('智能 Profile 等网络确认时不启动，确认后自动继续', async () => {
    runtime = { awaitingNetwork: 'smart' }
    const s = make()
    await s.send(Q1, '一')
    await settled(s, 'awaiting-network')
    expect(procs).toHaveLength(0)
    runtime = { model: 'model-a' }
    await waitFor(() => {
      clock.advance(NETWORK_RETRY_MS)
      expect(procs).toHaveLength(1)
    })
  })
})

describe('app 重启', () => {
  /** 模拟 app 退出：进程与内存状态都没了，磁盘还在 */
  const restart = async (s: CoordinatorService): Promise<CoordinatorService> => {
    s.dispose()
    await s.whenIdle()
    const next = make()
    next.settingsChanged()
    return next
  }

  it('对话还在；排队的消息接着处理', async () => {
    let s = make()
    await s.send(Q1, '一')
    await lineCount(1)
    procs[0].answer('甲')
    await settled(s, 'idle')
    await s.send(Q2, '二')
    await lineCount(2)
    await s.send(Q3, '三')
    s = await restart(s)
    await lineCount(3)
    expect(procs[1].lines[0].message.content).toContain(Q2)
    procs[1].answer('乙')
    await lineCount(4)
    expect(procs[1].lines[1].uuid).toBe(Q3)
    procs[1].answer('丙')
    await settled(s, 'idle')
    expect(await texts(s)).toEqual(['user:一', 'assistant:甲', 'user:二', 'assistant:乙', 'user:三', 'assistant:丙'])
  })

  it('已经答完、只是没来得及保存：直接补上答案，不再问一遍', async () => {
    let s = make()
    await s.send(Q1, '一')
    await lineCount(1)
    procs[0].record('甲')
    s = await restart(s)
    await waitFor(async () => expect(await texts(s)).toEqual(['user:一', 'assistant:甲']))
    await s.whenIdle()
    expect(procs).toHaveLength(1)
  })

  it('claude 没收到的消息原样重发', async () => {
    const s = make()
    await s.send(Q1, '一')
    await lineCount(1)
    transcripts.clear()
    await restart(s)
    await lineCount(2)
    expect(procs[1].lines[0].uuid).toBe(Q1)
    expect(procs[1].lines[0].message.content).toMatch(/一$/)
    expect(procs[1].lines[0].message.content).not.toContain('中断')
  })

  it('开关关着时重启：不启动，历史还在', async () => {
    const first = make()
    await first.send(Q1, '一')
    await lineCount(1)
    enabled = false
    const s = await restart(first)
    await s.whenIdle()
    expect(procs).toHaveLength(1)
    expect(await texts(s)).toEqual(['user:一'])
  })
})

describe('memory', () => {
  it('会话开始时带上；用户改过才再带一次；自己改的不重复带', async () => {
    const s = make()
    const v0 = await s.getMemory()
    expect(await s.saveMemory('先说结论', v0.version)).toMatchObject({ ok: true })
    await s.send(Q1, '一')
    await lineCount(1)
    expect(procs[0].lines[0].message.content).toContain('先说结论')
    procs[0].answer('甲')
    await settled(s, 'idle')
    await s.send(Q2, '二')
    await lineCount(2)
    expect(procs[0].lines[1].message.content).not.toContain('先说结论')

    const ctx = s.resolveMcp(COORDINATOR_MCP_SESSION, await token())
    const own = await ctx!.memory.append(COORDINATOR_MEMORY, '用表格', COORDINATOR_MEMORY)
    ctx!.onMemory(own.version)
    expect(pushes).toContainEqual({ t: 'memory' })
    procs[0].answer('乙')
    await settled(s, 'idle')
    await s.send(Q3, '三')
    await lineCount(3)
    expect(procs[0].lines[2].message.content).not.toContain('用表格')
    procs[0].answer('丙')
    await settled(s, 'idle')

    expect(await s.saveMemory('过时的改动', v0.version)).toMatchObject({ ok: false, current: { content: expect.stringContaining('用表格') } })
    const cur = await s.getMemory()
    await s.saveMemory('', cur.version)
    await s.send('00000000-0000-4000-8000-000000000004', '四')
    await lineCount(4)
    expect(procs[0].lines[3].message.content).toContain('清空了你的 memory')
  })
})

describe('MCP 鉴权', () => {
  it('凭证不对、进程不在、开关关掉时都拒绝', async () => {
    const s = make()
    await s.send(Q1, '一')
    await lineCount(1)
    const t = await token()
    expect(s.resolveMcp(COORDINATOR_MCP_SESSION, t)).toBeDefined()
    expect(s.resolveMcp(COORDINATOR_MCP_SESSION, `${t}0`)).toBeUndefined()
    expect(s.resolveMcp('other', t)).toBeUndefined()
    enabled = false
    s.settingsChanged()
    enabled = true
    expect(s.resolveMcp(COORDINATOR_MCP_SESSION, t)).toBeUndefined()
  })
})

describe('deliveryOf', () => {
  const user = (uuid: string, content: unknown): string => JSON.stringify({ type: 'user', uuid, message: { content } })
  const reply = (text: string, stop: string, extra: object = {}): string => JSON.stringify({ type: 'assistant', message: { id: `m${text}`, content: [{ type: 'text', text }], stop_reason: stop }, ...extra })

  it('分清没收到、没答完、答完', () => {
    expect(deliveryOf('', Q1)).toEqual({ state: 'unseen' })
    expect(deliveryOf(user(Q1, '一'), Q1)).toEqual({ state: 'unfinished' })
    expect(deliveryOf([user(Q1, '一'), reply('我查一下', 'tool_use'), user('x', [{ type: 'tool_result' }])].join('\n'), Q1)).toEqual({ state: 'unfinished' })
    expect(deliveryOf([user(Q1, '一'), reply('我查一下', 'tool_use'), user('x', [{ type: 'tool_result' }]), reply('好了', 'end_turn'), '{"type":"us'].join('\n'), Q1)).toEqual({ state: 'answered', text: '我查一下\n\n好了' })
    expect(deliveryOf([user(Q1, '一'), reply('API Error', 'end_turn', { isApiErrorMessage: true })].join('\n'), Q1)).toEqual({ state: 'unfinished' })
  })

  it('后面别的消息的回答不算它的；补答那条算', () => {
    expect(deliveryOf([user(Q1, '一'), user(Q2, '二'), reply('乙', 'end_turn')].join('\n'), Q1)).toEqual({ state: 'unfinished' })
    expect(deliveryOf([user(Q1, '一'), reply('半', 'max_tokens'), user('y', `编号 ${Q1}`), reply('甲', 'end_turn')].join('\n'), Q1)).toEqual({ state: 'answered', text: '甲' })
  })
})

describe('app 发起的事情', () => {
  it('同一件事只收一次；回答标未读，重启后不重复', async () => {
    const s = make()
    await s.raise('follow:X-1:answered', '请求 X-1 有答复', '资料')
    await s.raise('follow:X-1:answered', '请求 X-1 有答复', '资料')
    await lineCount(1)
    expect(procs[0].lines[0].message.content).toContain('不是用户说的话')
    procs[0].answer('对方同意了')
    await waitFor(async () => expect((await s.view()).messages.at(-1)).toMatchObject({ role: 'assistant', unread: true }))
    expect(notified).toEqual([])
    s.dispose()
    await s.whenIdle()
    const again = make()
    await again.raise('follow:X-1:answered', '请求 X-1 有答复', '资料')
    expect((await again.view()).messages.filter((m) => m.role === 'notice')).toHaveLength(1)
    await again.markRead()
    expect((await again.view()).messages.some((m) => m.unread)).toBe(false)
  })

  it('用户的提问排在 app 发起的事情前面，正在进行的不打断', async () => {
    const s = make()
    await s.raise('a', '甲', '事情甲')
    await lineCount(1)
    await s.raise('b', '乙', '事情乙')
    await s.send(Q1, '我先问')
    expect(procs[0].kills).toEqual([])
    procs[0].answer('甲好了')
    await lineCount(2)
    expect(procs[0].lines[1].message.content).toContain('我先问')
    procs[0].answer('回答用户')
    await lineCount(3)
    expect(procs[0].lines[2].message.content).toContain('事情乙')
  })

  it('需要用户答复时发通知；用户对话里不能用 ask_user', async () => {
    const s = make()
    await s.raise('c', '丙', '事情丙')
    await lineCount(1)
    s.resolveMcp(COORDINATOR_MCP_SESSION, await token())?.askUser('要不要换个时间？')
    procs[0].answer('要不要换个时间？')
    await waitFor(() => expect(notified).toEqual(['要不要换个时间？']))
    expect((await s.view()).messages.at(-1)).toMatchObject({ needsReply: true, unread: true })
    await s.send(Q1, '好')
    await lineCount(2)
    const ctx = s.resolveMcp(COORDINATOR_MCP_SESSION, await token())
    expect(() => ctx?.askUser('x')).toThrow('直接在回答里问')
  })

  it('关着时不收', async () => {
    enabled = false
    const s = make()
    expect(await s.raise('d', '丁', '事情丁')).toBe(false)
    expect(procs).toHaveLength(0)
  })
})
