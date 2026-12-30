import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScriptProc } from '../../../src/main/monitor/scriptProc'
import { BUSY_RETRY_MS, MAX_FAILURES, RESTART_BACKOFF_MS, STABLE_RUN_MS, MonitorRunner, type MonitorRuntimeConfig } from '../../../src/main/monitor/monitorRunner'

class FakeProc implements ScriptProc {
  pid = 4242
  signals: string[] = []
  private lineCbs: ((l: string) => void)[] = []
  private exitCbs: ((c: number | null, s: string | null, e?: string) => void)[] = []
  onLine(cb: (l: string) => void): void {
    this.lineCbs.push(cb)
  }
  onStderr(): void {}
  onExit(cb: (c: number | null, s: string | null, e?: string) => void): void {
    this.exitCbs.push(cb)
  }
  kill(signal: NodeJS.Signals): void {
    this.signals.push(signal)
  }
  emit(...lines: string[]): void {
    for (const l of lines) for (const cb of this.lineCbs) cb(l)
  }
  exit(code: number | null = 1, signal: string | null = null, error?: string): void {
    for (const cb of this.exitCbs) cb(code, signal, error)
  }
}

const T0 = Date.parse('2026-11-17T10:00:00Z')

function harness(over: Partial<MonitorRuntimeConfig> = {}) {
  const procs: FakeProc[] = []
  const injected: string[] = []
  const events: { text: string; level: string }[] = []
  const alerts: string[] = []
  const state = { canInject: true, cfg: { debounceSec: 30, minIntervalSec: 120, maxBatchLines: 500, label: 'M-1（日志）', instructionsVersion: 1, ...over } as MonitorRuntimeConfig }
  const runner = new MonitorRunner({
    spawn: async () => {
      const p = new FakeProc()
      procs.push(p)
      return p
    },
    config: async () => state.cfg,
    canInject: () => state.canInject,
    inject: (_n, text) => void injected.push(text),
    event: (_n, text, level) => void events.push({ text, level }),
    alert: (_n, text) => void alerts.push(text)
  })
  return { runner, procs, injected, events, alerts, state }
}

/** 推进假时钟并等待异步（config 读取）完成。 */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

describe('MonitorRunner 退出时停止（TK-671）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('stopAllForExit：立即 SIGTERM 再 SIGKILL，不等宽限；之后不会再重启', async () => {
    const h = harness()
    await h.runner.start('w')
    expect(h.procs).toHaveLength(1)
    h.runner.stopAllForExit()
    expect(h.procs[0].signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(h.runner.status('w').state).toBe('stopped')
    await advance(10 * 60_000)
    expect(h.procs).toHaveLength(1)
    expect(h.procs[0].signals).toEqual(['SIGTERM', 'SIGKILL'])
  })
})

describe('MonitorRunner 节流合批（TK-120）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })

  it('pause / resume 换运行目录：还没发出的输出不丢（TK-660）', async () => {
    const h = harness()
    await h.runner.start('m')
    h.procs[0].emit('before')
    await advance(1000)
    expect(h.runner.pause('m')).toBe(true)
    await advance(300_000)
    expect(h.injected).toEqual([])
    expect(await h.runner.resume('m')).toBe(true)
    await advance(300_000)
    expect(h.injected).toHaveLength(1)
    expect(h.injected[0]).toContain('before')
    h.runner.stop('m')
    expect(h.runner.pause('m')).toBe(false)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('debounce：首行到达后等 30 秒合批，期间的行并入同一批；之后没有输出就不再发', async () => {
    const h = harness()
    await h.runner.start('w')
    h.procs[0].emit('a')
    await advance(10_000)
    h.procs[0].emit('b', 'c')
    await advance(19_000)
    expect(h.injected).toHaveLength(0)
    await advance(1_500)
    expect(h.injected).toHaveLength(1)
    expect(h.injected[0]).toContain('[M-1（日志）] 批次 #1')
    expect(h.injected[0]).toContain('（3 行）')
    expect(h.injected[0]).toMatch(/```\na\nb\nc\n```/)
    await advance(10 * 60_000)
    expect(h.injected).toHaveLength(1)
  })

  it('最小间隔：两批之间至少隔 minIntervalSec，期间的输出并入下一批', async () => {
    const h = harness()
    await h.runner.start('w')
    h.procs[0].emit('1')
    await advance(31_000) // 第 1 批
    expect(h.injected).toHaveLength(1)
    h.procs[0].emit('2')
    await advance(40_000) // debounce 已过，但离上一批不足 120s
    expect(h.injected).toHaveLength(1)
    h.procs[0].emit('3')
    await advance(60_000) // 距上一批 91s：仍不足 120s
    expect(h.injected).toHaveLength(1)
    await advance(30_000) // 距上一批 121s
    expect(h.injected).toHaveLength(2)
    expect(h.injected[1]).toContain('批次 #2')
    expect(h.injected[1]).toMatch(/```\n2\n3\n```/)
  })

  it('超过 maxBatchLines 只保留最新的，注明省略行数', async () => {
    const h = harness({ maxBatchLines: 3 })
    await h.runner.start('w')
    h.procs[0].emit(...Array.from({ length: 10 }, (_, i) => `L${i}`))
    await advance(31_000)
    expect(h.injected[0]).toContain('（3 行，省略更早的 7 行）')
    expect(h.injected[0]).toMatch(/```\nL7\nL8\nL9\n```/)
    expect(h.injected[0]).not.toContain('L6')
  })

  it('monitor 忙（canInject=false）时排队合并，不打断；空闲后一次发出合并的一批', async () => {
    const h = harness()
    h.state.canInject = false
    await h.runner.start('w')
    h.procs[0].emit('x')
    await advance(31_000)
    h.procs[0].emit('y')
    await advance(BUSY_RETRY_MS * 3)
    expect(h.injected).toHaveLength(0)
    expect(h.runner.status('w').buffered).toBe(2)
    h.state.canInject = true
    await advance(BUSY_RETRY_MS + 1000)
    expect(h.injected).toHaveLength(1)
    expect(h.injected[0]).toMatch(/```\nx\ny\n```/)
    expect(h.runner.status('w').buffered).toBe(0)
  })

  it('处理要求并入系统提示词（D-82 q4）：批次头只写「处理要求 v<n>」，不带全文与路径；版本变了下一批跟着变', async () => {
    const h = harness({ minIntervalSec: 0 })
    await h.runner.start('w')
    h.procs[0].emit('1')
    await advance(31_000)
    expect(h.injected[0]).toContain('处理要求 v1')
    expect(h.injected[0]).not.toContain('instructions.md')
    h.procs[0].emit('2')
    await advance(31_000)
    expect(h.injected[1]).toContain('处理要求 v1')
    h.state.cfg = { ...h.state.cfg, instructionsVersion: 2 }
    h.procs[0].emit('3')
    await advance(31_000)
    expect(h.injected[2]).toContain('处理要求 v2')
  })

  it('空行不算输出；最近批次可查询（界面用）', async () => {
    const h = harness()
    await h.runner.start('w')
    h.procs[0].emit('', '   ')
    await advance(60_000)
    expect(h.injected).toHaveLength(0)
    h.procs[0].emit('real')
    await advance(31_000)
    expect(h.runner.recentBatches('w')).toHaveLength(1)
    expect(h.runner.recentBatches('w')[0]).toMatchObject({ n: 1, lines: 1, omitted: 0 })
    expect(h.runner.status('w')).toMatchObject({ state: 'running', batches: 1, pid: 4242 })
  })
})

describe('MonitorRunner 退避重启与停住（TK-120）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('脚本很快退出：按 5s → 30s → 2min → 10min 退避重启，并在时间线记事件', async () => {
    const h = harness()
    await h.runner.start('w')
    for (const [i, delay] of RESTART_BACKOFF_MS.entries()) {
      h.procs[i].exit(1)
      expect(h.runner.status('w').state).toBe('backoff')
      expect(h.events.at(-1)?.text).toContain(`${Math.round(delay / 1000)} 秒后重启`)
      await advance(delay - 1000)
      expect(h.procs).toHaveLength(i + 1) // 还没到
      await advance(1500)
      expect(h.procs).toHaveLength(i + 2)
    }
  })

  it(`连续失败 ${MAX_FAILURES} 次停住并告警；start 重新开始计数`, async () => {
    const h = harness()
    await h.runner.start('w')
    for (let i = 0; i < MAX_FAILURES - 1; i++) {
      h.procs[i].exit(2)
      await advance(RESTART_BACKOFF_MS[Math.min(i, RESTART_BACKOFF_MS.length - 1)] + 1000)
    }
    h.procs[MAX_FAILURES - 1].exit(2)
    expect(h.runner.status('w')).toMatchObject({ state: 'failed', failures: MAX_FAILURES })
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]).toContain('连续失败')
    expect(h.events.some((e) => e.level === 'error')).toBe(true)
    const spawned = h.procs.length
    await advance(60 * 60_000)
    expect(h.procs).toHaveLength(spawned) // 不再重启
    await h.runner.start('w')
    expect(h.runner.status('w')).toMatchObject({ state: 'running', failures: 0 })
    expect(h.procs).toHaveLength(spawned + 1)
  })

  it('运行足够久才退出不算失败：重置连续失败计数，仍从 5s 退避开始', async () => {
    const h = harness()
    await h.runner.start('w')
    h.procs[0].exit(1)
    await advance(6000)
    h.procs[1].exit(1)
    expect(h.runner.status('w').failures).toBe(2)
    await advance(31_000)
    await advance(STABLE_RUN_MS + 1000)
    h.procs[2].exit(0)
    expect(h.runner.status('w').failures).toBe(0)
    expect(h.events.at(-1)?.text).toContain('5 秒后重启')
  })

  it('stop：向进程组发 SIGTERM（宽限后 SIGKILL），取消待重启与缓冲；之后的退出回调被忽略', async () => {
    const h = harness()
    await h.runner.start('w')
    h.procs[0].emit('x')
    h.runner.stop('w')
    expect(h.procs[0].signals).toEqual(['SIGTERM'])
    await advance(3500)
    expect(h.procs[0].signals).toEqual(['SIGTERM', 'SIGKILL'])
    h.procs[0].exit(null, 'SIGTERM')
    await advance(60_000)
    expect(h.procs).toHaveLength(1)
    expect(h.injected).toHaveLength(0)
    expect(h.runner.status('w').state).toBe('stopped')
  })

  it('restart：停掉旧进程再起新进程；stopAll 停全部；已在运行时 start 幂等', async () => {
    const h = harness()
    await h.runner.start('w')
    await h.runner.start('w')
    expect(h.procs).toHaveLength(1)
    await h.runner.restart('w')
    expect(h.procs).toHaveLength(2)
    expect(h.procs[0].signals).toContain('SIGTERM')
    h.runner.stopAll()
    expect(h.procs[1].signals).toContain('SIGTERM')
    expect(h.runner.isRunning('w')).toBe(false)
  })
})

describe('MonitorRunner 启动失败原因（TK-525）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('spawn 抛错（如工作目录重建失败）：失败原因带具体错误，进入退避并按时重试', async () => {
    const events: string[] = []
    let calls = 0
    const runner = new MonitorRunner({
      spawn: async () => {
        calls++
        throw new Error('重建工作目录 /tmp/demo-worktrees/w 失败：branch missing')
      },
      config: async () => ({ debounceSec: 30, minIntervalSec: 120, maxBatchLines: 500, label: 'M-1（日志）', instructionsVersion: 1 }),
      canInject: () => true,
      inject: () => undefined,
      event: (_n, text) => void events.push(text),
      alert: () => undefined
    })
    await runner.start('w')
    expect(runner.status('w').state).toBe('backoff')
    expect(runner.status('w').lastError).toBe('启动脚本失败：重建工作目录 /tmp/demo-worktrees/w 失败：branch missing')
    expect(events.at(-1)).toContain('branch missing')
    await advance(RESTART_BACKOFF_MS[0] + 500)
    expect(calls).toBe(2)
  })

  it('脚本 spawn 的 error 事件原因写进失败原因，不再显示「退出码 未知」', async () => {
    const h = harness()
    await h.runner.start('w')
    h.procs[0].exit(null, null, 'cwd 不存在：/tmp/demo-worktrees/w')
    const err = h.runner.status('w').lastError ?? ''
    expect(err).toContain('启动失败：cwd 不存在：/tmp/demo-worktrees/w')
    expect(err).not.toContain('未知')
    expect(h.runner.status('w').state).toBe('backoff')
  })
})
