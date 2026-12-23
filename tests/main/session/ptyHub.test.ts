import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Terminal } from '@xterm/headless'
import type { ScreenSnapshot } from '../../../src/shared/types'
import { MAX_RETRY_MS, PtyHub, REATTACH_MS, type PtyProcess, type SpawnRequest } from '../../../src/main/session/ptyHub'

class FakePty implements PtyProcess {
  writes: string[] = []
  resizes: [number, number][] = []
  killed: string[] = []
  private dataCbs: ((d: string) => void)[] = []
  private exitCbs: ((e: { exitCode: number; signal?: number }) => void)[] = []

  constructor(readonly req: SpawnRequest) {}

  write(data: string): void {
    this.writes.push(data)
  }
  resize(cols: number, rows: number): void {
    this.resizes.push([cols, rows])
  }
  kill(signal?: string): void {
    this.killed.push(signal ?? 'SIGHUP')
  }
  onData(cb: (d: string) => void): void {
    this.dataCbs.push(cb)
  }
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void {
    this.exitCbs.push(cb)
  }
  emitData(d: string): void {
    for (const cb of this.dataCbs) cb(d)
  }
  emitExit(code = 0): void {
    for (const cb of this.exitCbs) cb({ exitCode: code })
  }
}

function setup(alive: (name: string, bgId: string) => boolean = () => true) {
  const spawned: FakePty[] = []
  const isAlive = vi.fn(async (name: string, bgId: string) => alive(name, bgId))
  const hub = new PtyHub(
    (req) => {
      const p = new FakePty(req)
      spawned.push(p)
      return p
    },
    { isAlive }
  )
  return { hub, spawned, isAlive }
}

/** 取快照：xterm 的写入走 setTimeout，假时钟下要推进才会完成。 */
async function snap(hub: PtyHub, name: string): Promise<ScreenSnapshot | undefined> {
  const p = hub.snapshot(name)
  await vi.advanceTimersByTimeAsync(20)
  return p
}

/** 模拟 renderer 回放：新建 xterm（snapshot 尺寸）写入后调成视图尺寸；返回含 scrollback 的全部文本行（去尾空白、去尾部空行）。 */
async function replayLines(s: ScreenSnapshot, view?: { cols: number; rows: number }): Promise<string[]> {
  const term = new Terminal({ cols: s.cols, rows: s.rows, scrollback: 1000, allowProposedApi: true })
  term.write(s.data)
  await vi.advanceTimersByTimeAsync(20)
  if (view) {
    term.resize(view.cols, view.rows)
    await vi.advanceTimersByTimeAsync(20)
  }
  const lines: string[] = []
  const buf = term.buffer.active
  for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? '')
  term.dispose()
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** ensure / 重连内部有一次异步存活检查，等它完成。 */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('PtyHub', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('headless 终端与 pty 同尺寸：spawn 用已记录的尺寸，resize 时一起改（含微调）', async () => {
    const { hub, spawned } = setup()
    hub.resize('p-triage', 100, 30)
    hub.ensure('p-triage', 'bg1')
    await settle()
    spawned[0].emitData('hi')
    expect((await snap(hub, 'p-triage'))).toMatchObject({ cols: 100, rows: 30 })
    hub.resize('p-triage', 80, 24)
    expect((await snap(hub, 'p-triage'))).toMatchObject({ cols: 80, rows: 24 })
    expect(spawned[0].resizes.at(-1)).toEqual([80, 24])
    // 相同尺寸：rows-1 再恢复，最终回到原尺寸
    hub.resize('p-triage', 80, 24)
    expect(spawned[0].resizes.slice(-2)).toEqual([[80, 23], [80, 24]])
    expect((await snap(hub, 'p-triage'))).toMatchObject({ cols: 80, rows: 24 })
    expect(await snap(hub, 'unknown')).toBeUndefined()
  })

  it('多次 attach、不同尺寸的输出：快照在 100x30 视图下不重叠、只保留最后一帧（TK-167）', async () => {
    const { hub, spawned } = setup()
    hub.resize('p-triage', 80, 24)
    hub.ensure('p-triage', 'bg1')
    await settle()
    // 80x24 的一帧（相对光标移动画法）
    let frame = '\x1b[2J\x1b[H'
    for (let i = 0; i < 24; i++) frame += `OLD-${i} ${'o'.repeat(60)}\r\n`
    spawned[0].emitData(frame)
    // 窗口变大：120x40，TUI 整屏重绘
    hub.resize('p-triage', 120, 40)
    let frame2 = '\x1b[2J\x1b[H'
    for (let i = 0; i < 40; i++) frame2 += `NEW-${i} ${'n'.repeat(90)}${i < 39 ? '\r\n' : ''}`
    spawned[0].emitData(frame2)
    // attach 退出后会话仍在：重新挂载（新进程，同一 bgId），旧画面不丢
    spawned[0].emitExit(0)
    await vi.advanceTimersByTimeAsync(REATTACH_MS)
    await settle()
    expect(spawned).toHaveLength(2)
    const s = await snap(hub, 'p-triage')
    expect(s).toMatchObject({ cols: 120, rows: 40 }) // 重新挂载后尚无输出：沿用上一次的最后画面
    if (!s) throw new Error('应有快照')
    const lines = await replayLines(s, { cols: 100, rows: 30 })
    expect(lines.some((l) => l.includes('OLD'))).toBe(false)
    const expected = Array.from({ length: 40 }, (_, i) => `NEW-${i} ${'n'.repeat(90)}`)
    expect(lines).toEqual(expected)
  })

  it('detach 后保留最后画面并释放 headless 终端；重新挂载换新终端', async () => {
    const { hub, spawned } = setup()
    hub.ensure('s', 'bg1')
    await settle()
    spawned[0].emitData('第一屏')
    expect(hub.screenNames()).toEqual(['s'])
    hub.detach('s')
    expect(hub.screenNames()).toEqual([]) // 实例已释放
    const kept = await snap(hub, 's')
    expect(kept && (await replayLines(kept))).toEqual(['第一屏'])

    hub.ensure('s', 'bg1')
    await settle()
    expect(hub.screenNames()).toEqual(['s'])
    expect(await snap(hub, 's')).toEqual(kept) // 还没有新输出：仍是最后画面
    spawned[1].emitData('\x1b[2J\x1b[H重绘')
    const next = await snap(hub, 's')
    expect(next && (await replayLines(next))).toEqual(['重绘'])
  })

  it('bgId 变化（重启）时清空最后画面', async () => {
    const { hub, spawned } = setup()
    hub.ensure('s', 'bg1')
    await settle()
    spawned[0].emitData('old')
    hub.detach('s')
    hub.ensure('s', 'bg2')
    await settle()
    expect(await snap(hub, 's')).toBeUndefined()
  })

  it('emits data events with the session name', async () => {
    const { hub, spawned } = setup()
    const seen: [string, string][] = []
    hub.on('data', (name, chunk) => seen.push([name, chunk]))
    hub.ensure('p-triage', 'bg1')
    await settle()
    spawned[0].emitData('hello')
    expect(seen).toEqual([['p-triage', 'hello']])
  })

  it('write forwards to the attached pty', async () => {
    const { hub, spawned } = setup()
    hub.ensure('p-triage', 'bg1')
    await settle()
    expect(spawned[0].req).toMatchObject({ name: 'p-triage', bgId: 'bg1' })
    hub.write('p-triage', 'abc\r')
    expect(spawned[0].writes).toEqual(['abc\r'])
    expect(() => hub.write('p-other', 'x')).toThrow(/尚未挂载/)
  })

  it('ensure is idempotent for the same bgId and re-attaches on a new bgId', async () => {
    const { hub, spawned } = setup()
    hub.ensure('p-triage', 'bg1')
    hub.ensure('p-triage', 'bg1')
    await settle()
    hub.ensure('p-triage', 'bg1')
    await settle()
    expect(spawned).toHaveLength(1)
    spawned[0].emitData('old')
    hub.ensure('p-triage', 'bg2')
    await settle()
    expect(spawned).toHaveLength(2)
    expect(spawned[0].killed[0]).toBe('SIGHUP')
    expect(spawned[1].req.bgId).toBe('bg2')
    expect(await snap(hub, 'p-triage')).toBeUndefined()
  })

  it('does not attach a session that is not alive (R8)', async () => {
    const { hub, spawned, isAlive } = setup(() => false)
    hub.ensure('p-triage', 'bg1')
    await settle()
    expect(isAlive).toHaveBeenCalledWith('p-triage', 'bg1')
    expect(spawned).toHaveLength(0)
  })

  it('reattaches after exit while session alive', async () => {
    let alive = true
    const { hub, spawned, isAlive } = setup(() => alive)
    hub.ensure('p-triage', 'bg1')
    await settle()
    spawned[0].emitData('before')
    spawned[0].emitExit(1)
    expect(() => hub.write('p-triage', 'x')).toThrow(/尚未挂载/)
    await vi.advanceTimersByTimeAsync(REATTACH_MS - 1)
    expect(spawned).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(spawned).toHaveLength(2)
    expect(spawned[1].req.bgId).toBe('bg1')
    const kept = await snap(hub, 'p-triage')
    expect(kept && (await replayLines(kept))).toEqual(['before'])
    hub.write('p-triage', 'y')
    expect(spawned[1].writes).toEqual(['y'])

    // 会话已停止：不再重连（attach 会复活已停止的会话）
    alive = false
    isAlive.mockClear()
    spawned[1].emitExit(0)
    await vi.advanceTimersByTimeAsync(REATTACH_MS * 3)
    await settle()
    expect(isAlive).toHaveBeenCalledTimes(1)
    expect(spawned).toHaveLength(2)
  })

  it('retries when isAlive rejects, then attaches', async () => {
    const { hub, spawned, isAlive } = setup()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    isAlive.mockRejectedValueOnce(new Error('agents 失败'))
    hub.ensure('p-triage', 'bg1')
    await settle()
    expect(spawned).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(REATTACH_MS)
    await settle()
    expect(spawned).toHaveLength(1)
    hub.write('p-triage', 'ok')
    expect(spawned[0].writes).toEqual(['ok'])
  })

  it('retries when spawn throws, then attaches', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const spawned: FakePty[] = []
    let fail = 1
    const hub = new PtyHub(
      (req) => {
        if (fail-- > 0) throw new Error('会话 p-triage 的工作目录未知')
        const p = new FakePty(req)
        spawned.push(p)
        return p
      },
      { isAlive: async () => true }
    )
    hub.ensure('p-triage', 'bg1')
    await settle()
    expect(spawned).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(REATTACH_MS)
    await settle()
    expect(spawned).toHaveLength(1)
  })

  it('retry backoff doubles and is capped; detach cancels it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { hub, isAlive } = setup()
    isAlive.mockRejectedValue(new Error('down'))
    hub.ensure('p-triage', 'bg1')
    await settle()
    expect(isAlive).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(REATTACH_MS)
    expect(isAlive).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(REATTACH_MS * 2)
    expect(isAlive).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(MAX_RETRY_MS * 10)
    const calls = isAlive.mock.calls.length
    await vi.advanceTimersByTimeAsync(MAX_RETRY_MS)
    expect(isAlive.mock.calls.length).toBe(calls + 1)
    hub.detach('p-triage')
    await vi.advanceTimersByTimeAsync(MAX_RETRY_MS * 3)
    expect(isAlive.mock.calls.length).toBe(calls + 1)
  })

  it('detach kills the pty and cancels reattach', async () => {
    const { hub, spawned } = setup()
    hub.ensure('p-triage', 'bg1')
    await settle()
    hub.detach('p-triage')
    expect(spawned[0].killed).toEqual(['SIGHUP'])
    spawned[0].emitExit(0)
    await vi.advanceTimersByTimeAsync(REATTACH_MS * 2)
    await settle()
    expect(spawned).toHaveLength(1)
  })

  it('kill falls back to SIGKILL when the pty does not exit', async () => {
    const { hub, spawned } = setup()
    hub.ensure('p-triage', 'bg1')
    await settle()
    hub.detach('p-triage')
    await vi.advanceTimersByTimeAsync(1000)
    expect(spawned[0].killed).toEqual(['SIGHUP', 'SIGKILL'])
  })

  it('resize applies to the pty and to later spawns; same size nudges a redraw', async () => {
    const { hub, spawned } = setup()
    hub.resize('p-triage', 100, 30)
    hub.ensure('p-triage', 'bg1')
    await settle()
    expect(spawned[0].req).toMatchObject({ cols: 100, rows: 30 })
    hub.resize('p-triage', 90, 20)
    expect(spawned[0].resizes).toEqual([[90, 20]])
    hub.resize('p-triage', 90, 20)
    expect(spawned[0].resizes).toEqual([
      [90, 20],
      [90, 19],
      [90, 20]
    ])
  })

  it('dispose kills every pty and stops reattaching', async () => {
    const { hub, spawned } = setup()
    hub.ensure('a', 'bg1')
    hub.ensure('b', 'bg2')
    await settle()
    hub.dispose()
    expect(spawned.map((p) => p.killed[0])).toEqual(['SIGHUP', 'SIGHUP'])
    for (const p of spawned) p.emitExit(0)
    hub.ensure('a', 'bg1')
    await vi.advanceTimersByTimeAsync(REATTACH_MS * 2)
    await settle()
    expect(spawned).toHaveLength(2)
  })

  describe('readiness (attach first screen / bracketed paste)', () => {
    it('emits attached only once the pty enables bracketed paste; isReady follows', async () => {
      const { hub, spawned } = setup()
      const attached: string[] = []
      hub.on('attached', (n) => attached.push(n))
      hub.ensure('p-triage', 'bg1')
      await settle()
      expect(spawned).toHaveLength(1)
      expect(attached).toEqual([])
      expect(hub.isReady('p-triage')).toBe(false)
      spawned[0].emitData('\x1b[2J drawing')
      expect(hub.isReady('p-triage')).toBe(false)
      spawned[0].emitData('more\x1b[?2004hprompt')
      expect(attached).toEqual(['p-triage'])
      expect(hub.isReady('p-triage')).toBe(true)
      spawned[0].emitData('\x1b[?2004h again')
      expect(attached).toEqual(['p-triage'])
    })

    it('detects the sequence split across chunks', async () => {
      const { hub, spawned } = setup()
      hub.ensure('p-triage', 'bg1')
      await settle()
      spawned[0].emitData('abc\x1b[?20')
      expect(hub.isReady('p-triage')).toBe(false)
      spawned[0].emitData('04hdef')
      expect(hub.isReady('p-triage')).toBe(true)
    })

    it('without the sequence: ready ~6s after spawn if output already arrived', async () => {
      const { hub, spawned } = setup()
      const attached: string[] = []
      hub.on('attached', (n) => attached.push(n))
      hub.ensure('p-triage', 'bg1')
      await settle()
      await vi.advanceTimersByTimeAsync(500)
      spawned[0].emitData('screen')
      await vi.advanceTimersByTimeAsync(5000)
      expect(hub.isReady('p-triage')).toBe(false)
      await vi.advanceTimersByTimeAsync(600)
      expect(hub.isReady('p-triage')).toBe(true)
      expect(attached).toEqual(['p-triage'])
    })

    it('without the sequence and with late first output: ready 1.5s after first output', async () => {
      const { hub, spawned } = setup()
      hub.ensure('p-triage', 'bg1')
      await settle()
      await vi.advanceTimersByTimeAsync(7000)
      expect(hub.isReady('p-triage')).toBe(false)
      spawned[0].emitData('late screen')
      await vi.advanceTimersByTimeAsync(1400)
      expect(hub.isReady('p-triage')).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
      expect(hub.isReady('p-triage')).toBe(true)
    })

    it('never ready without any output; readiness resets on exit and re-attach', async () => {
      const { hub, spawned } = setup()
      hub.ensure('p-triage', 'bg1')
      await settle()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(hub.isReady('p-triage')).toBe(false)
      spawned[0].emitData('\x1b[?2004h')
      expect(hub.isReady('p-triage')).toBe(true)
      spawned[0].emitExit(0)
      expect(hub.isReady('p-triage')).toBe(false)
      await vi.advanceTimersByTimeAsync(REATTACH_MS)
      await settle()
      expect(spawned).toHaveLength(2)
      expect(hub.isReady('p-triage')).toBe(false)
      spawned[1].emitData('\x1b[?2004h')
      expect(hub.isReady('p-triage')).toBe(true)
      hub.detach('p-triage')
      expect(hub.isReady('p-triage')).toBe(false)
    })

    it('a stale fallback timer from a previous pty does not mark the new one ready', async () => {
      const { hub, spawned } = setup()
      hub.ensure('p-triage', 'bg1')
      await settle()
      spawned[0].emitData('screen')
      hub.ensure('p-triage', 'bg2')
      await settle()
      expect(spawned).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(5900)
      expect(hub.isReady('p-triage')).toBe(false)
    })
  })

  describe('按需挂载（TK-116）', () => {
    it('断开后保留回放缓冲、清空最后输出时间；重新挂载继续累积，spawn 带上挂载原因', async () => {
      const { hub, spawned } = setup()
      hub.ensure('s', 'bg1', 'view')
      await settle()
      expect(spawned).toHaveLength(1)
      expect(spawned[0].req.reason).toBe('view')
      spawned[0].emitData('第一屏')
      expect(hub.lastOutputAt('s')).toBeDefined()
      expect(hub.attachedNames()).toEqual(['s'])

      hub.detach('s')
      expect(spawned[0].killed).toContain('SIGHUP')
      expect(hub.attachedNames()).toEqual([])
      const kept = await snap(hub, 's') // 重新打开时先显示缓存
      expect(kept && (await replayLines(kept))).toEqual(['第一屏'])
      expect(hub.lastOutputAt('s')).toBeUndefined() // 巡检不会把"没挂载"当成"长时间没有输出"

      hub.ensure('s', 'bg1', 'inject')
      await settle()
      expect(spawned).toHaveLength(2)
      expect(spawned[1].req.reason).toBe('inject')
      spawned[1].emitData('重绘')
      const next = await snap(hub, 's')
      expect(next && (await replayLines(next))).toEqual(['重绘']) // 重新 attach 后是新终端，由 attach 的整屏重绘填充
    })

    it('已挂载时重复 ensure 幂等（不重复 spawn）', async () => {
      const { hub, spawned } = setup()
      hub.ensure('s', 'bg1', 'view')
      await settle()
      hub.ensure('s', 'bg1', 'resident')
      await settle()
      expect(spawned).toHaveLength(1)
    })
  })
})

describe('screenTail（D-117：写入前看画面底部有没有选择框）', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('返回画面最后几个非空行；没有连接时为空', async () => {
    const { hub, spawned } = setup()
    expect(await hub.screenTail('x', 3)).toEqual([])
    hub.ensure('x', 'b1')
    await settle()
    spawned[0].emitData('一\r\n二\r\n\r\n\x1b[1m三\x1b[0m\r\nesc to cancel\r\n\r\n')
    const p = hub.screenTail('x', 3)
    await vi.advanceTimersByTimeAsync(20)
    expect((await p).map((l) => l.trim())).toEqual(['二', '三', 'esc to cancel'])
    hub.dispose()
  })
})
