import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_RETRY_MS, MAX_SNAPSHOT, PtyHub, REATTACH_MS, type PtyProcess, type SpawnRequest } from '../../../src/main/session/ptyHub'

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

  it('snapshot keeps tail within 200KB', async () => {
    const { hub, spawned } = setup()
    hub.ensure('p-triage', 'bg1')
    await settle()
    expect(spawned).toHaveLength(1)
    const chunk = 'x'.repeat(10 * 1024)
    for (let i = 0; i < 30; i++) spawned[0].emitData(chunk)
    spawned[0].emitData('TAIL-END')
    const snap = hub.snapshot('p-triage')
    expect(snap.length).toBeLessThanOrEqual(MAX_SNAPSHOT)
    expect(MAX_SNAPSHOT).toBe(200 * 1024)
    expect(snap.length).toBeGreaterThan(MAX_SNAPSHOT - chunk.length)
    expect(snap.endsWith('TAIL-END')).toBe(true)
    expect(hub.snapshot('unknown')).toBe('')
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
    expect(hub.snapshot('p-triage')).toBe('')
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
    expect(hub.snapshot('p-triage')).toContain('before')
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
      expect(hub.snapshot('s')).toBe('第一屏') // 重新打开时先显示缓存
      expect(hub.lastOutputAt('s')).toBeUndefined() // 巡检不会把"没挂载"当成"长时间没有输出"

      hub.ensure('s', 'bg1', 'inject')
      await settle()
      expect(spawned).toHaveLength(2)
      expect(spawned[1].req.reason).toBe('inject')
      spawned[1].emitData('重绘')
      expect(hub.snapshot('s')).toBe('第一屏重绘')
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
