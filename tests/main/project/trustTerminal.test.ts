import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KILL_GRACE_MS, OUTPUT_CHECK_MS, TrustTerminalService, WATCH_CHECK_MS, type TrustTerminalDeps } from '../../../src/main/project/trustTerminal'
import type { PtyProcess } from '../../../src/main/session/ptyHub'
import type { TrustTerminalEnd } from '../../../src/shared/types'

class FakePty implements PtyProcess {
  written: string[] = []
  kills: (string | undefined)[] = []
  size: [number, number] | undefined
  private dataCb: ((d: string) => void) | undefined
  private exitCb: ((e: { exitCode: number }) => void) | undefined
  /** 收到 SIGHUP 是否退出（模拟不响应 SIGHUP 的进程） */
  exitOnHup = true
  write(data: string): void {
    this.written.push(data)
  }
  resize(cols: number, rows: number): void {
    this.size = [cols, rows]
  }
  kill(signal?: string): void {
    this.kills.push(signal)
    if (signal === 'SIGKILL' || this.exitOnHup) this.exit(1)
  }
  onData(cb: (d: string) => void): void {
    this.dataCb = cb
  }
  onExit(cb: (e: { exitCode: number }) => void): void {
    this.exitCb = cb
  }
  emit(d: string): void {
    this.dataCb?.(d)
  }
  exit(code: number): void {
    this.exitCb?.({ exitCode: code })
  }
}

interface Harness {
  svc: TrustTerminalService
  ptys: FakePty[]
  spawns: { cwd: string; cols: number; rows: number }[]
  data: [number, string, string][]
  ends: [number, string, TrustTerminalEnd][]
  trusted: { value: boolean }
  checks: { n: number }
  fireWatch: () => void
  watchClosed: { n: number }
}

function harness(over: Partial<TrustTerminalDeps> = {}): Harness {
  const ptys: FakePty[] = []
  const spawns: Harness['spawns'] = []
  const data: Harness['data'] = []
  const ends: Harness['ends'] = []
  const trusted = { value: false }
  const checks = { n: 0 }
  const watchers: (() => void)[] = []
  const watchClosed = { n: 0 }
  const svc = new TrustTerminalService({
    resolveRoot: async (dir) => `${dir}-root`,
    isTrusted: async () => {
      checks.n++
      return trusted.value
    },
    spawn: (cwd, cols, rows) => {
      spawns.push({ cwd, cols, rows })
      const p = new FakePty()
      ptys.push(p)
      return p
    },
    watchConfig: (cb) => {
      watchers.push(cb)
      return () => {
        watchClosed.n++
      }
    },
    onData: (w, id, chunk) => data.push([w, id, chunk]),
    onEnd: (w, id, end) => ends.push([w, id, end]),
    ...over
  })
  return { svc, ptys, spawns, data, ends, trusted, checks, fireWatch: () => watchers.forEach((w) => w()), watchClosed }
}

/** 推进假时钟并让复查的 Promise 链跑完。 */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

describe('TrustTerminalService（TK-254「去信任」临时终端）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('已信任时直接返回 trusted，不拉起进程', async () => {
    const h = harness()
    h.trusted.value = true
    await expect(h.svc.start(1, '/repo', 80, 24)).resolves.toEqual({ trusted: true })
    expect(h.spawns).toEqual([])
    expect(h.svc.activeCount()).toBe(0)
  })

  it('未信任时在信任根目录拉起 claude，转发输出与输入', async () => {
    const h = harness()
    const r = await h.svc.start(7, '/repo', 100, 30)
    expect(r).toEqual({ id: 'trust-1' })
    expect(h.spawns).toEqual([{ cwd: '/repo-root', cols: 100, rows: 30 }])
    h.ptys[0].emit('Do you trust the files in this folder?')
    expect(h.data).toEqual([[7, 'trust-1', 'Do you trust the files in this folder?']])
    h.svc.write(7, 'trust-1', '1\r')
    h.svc.resize(7, 'trust-1', 90, 20)
    expect(h.ptys[0].written).toEqual(['1\r'])
    expect(h.ptys[0].size).toEqual([90, 20])
    // 别的窗口不能操作
    h.svc.write(8, 'trust-1', 'x')
    expect(h.ptys[0].written).toEqual(['1\r'])
  })

  it('~/.claude.json 变化后复查到信任：结束进程、停监视、通知 trusted', async () => {
    const h = harness()
    await h.svc.start(1, '/repo', 80, 24)
    h.trusted.value = true
    h.fireWatch()
    await advance(WATCH_CHECK_MS)
    expect(h.ends).toEqual([[1, 'trust-1', { trusted: true, reason: 'trusted' }]])
    expect(h.ptys[0].kills).toEqual(['SIGHUP'])
    expect(h.watchClosed.n).toBe(1)
    expect(h.svc.activeCount()).toBe(0)
  })

  it('终端输出后节流复查：持续输出只按节流间隔复查，不高频轮询', async () => {
    const h = harness()
    await h.svc.start(1, '/repo', 80, 24)
    const before = h.checks.n
    for (let i = 0; i < 10; i++) h.ptys[0].emit(`chunk ${i}`)
    await advance(OUTPUT_CHECK_MS)
    expect(h.checks.n - before).toBe(1)
    expect(h.ends).toEqual([])
    // 没有输出也没有文件变化时不复查
    await advance(OUTPUT_CHECK_MS * 20)
    expect(h.checks.n - before).toBe(1)
    h.trusted.value = true
    h.ptys[0].emit('Welcome to Claude Code')
    await advance(OUTPUT_CHECK_MS)
    expect(h.ends).toEqual([[1, 'trust-1', { trusted: true, reason: 'trusted' }]])
  })

  it('用户拒绝信任（claude 自行退出）：通知未信任，不再 kill，可再次开始', async () => {
    const h = harness()
    await h.svc.start(1, '/repo', 80, 24)
    h.ptys[0].exit(1)
    await advance(0)
    expect(h.ends).toEqual([[1, 'trust-1', { trusted: false, reason: 'exited' }]])
    expect(h.ptys[0].kills).toEqual([])
    expect(h.watchClosed.n).toBe(1)
    await expect(h.svc.start(1, '/repo', 80, 24)).resolves.toEqual({ id: 'trust-2' })
  })

  it('用户关闭终端：结束进程，通知 closed；关闭前刚接受信任算成功', async () => {
    const h = harness()
    await h.svc.start(1, '/repo', 80, 24)
    await h.svc.stop(1, 'trust-1')
    expect(h.ends).toEqual([[1, 'trust-1', { trusted: false, reason: 'closed' }]])
    expect(h.ptys[0].kills).toEqual(['SIGHUP'])

    await h.svc.start(1, '/repo', 80, 24)
    h.trusted.value = true
    await h.svc.stop(1, 'trust-2')
    expect(h.ends[1]).toEqual([1, 'trust-2', { trusted: true, reason: 'trusted' }])
  })

  it('进程不响应 SIGHUP 时 1 秒后补 SIGKILL', async () => {
    const h = harness()
    await h.svc.start(1, '/repo', 80, 24)
    h.ptys[0].exitOnHup = false
    await h.svc.stop(1, 'trust-1')
    expect(h.ptys[0].kills).toEqual(['SIGHUP'])
    await advance(KILL_GRACE_MS)
    expect(h.ptys[0].kills).toEqual(['SIGHUP', 'SIGKILL'])
  })

  it('同一窗口再次开始会先结束旧的临时终端', async () => {
    const h = harness()
    await h.svc.start(1, '/repo', 80, 24)
    await h.svc.start(1, '/repo', 80, 24)
    expect(h.ptys[0].kills).toEqual(['SIGHUP'])
    expect(h.ends).toEqual([[1, 'trust-1', { trusted: false, reason: 'closed' }]])
    expect(h.svc.activeCount()).toBe(1)
  })

  it('窗口关闭 / app 退出：结束全部临时进程且不再通知', async () => {
    const h = harness()
    await h.svc.start(1, '/a', 80, 24)
    await h.svc.start(2, '/b', 80, 24)
    await h.svc.start(3, '/c', 80, 24)
    h.svc.windowClosed(1)
    expect(h.ptys[0].kills).toEqual(['SIGHUP'])
    expect(h.svc.activeCount()).toBe(2)
    h.svc.dispose()
    expect(h.ptys[1].kills).toEqual(['SIGHUP'])
    expect(h.ptys[2].kills).toEqual(['SIGHUP'])
    expect(h.svc.activeCount()).toBe(0)
    expect(h.ends).toEqual([])
    // 结束后的迟到事件被忽略
    h.trusted.value = true
    h.fireWatch()
    await advance(WATCH_CHECK_MS)
    expect(h.ends).toEqual([])
  })

  it('复查出错（如 JSON 正在写入）按未信任处理，下次变化再查', async () => {
    let fail = true
    const h = harness({
      isTrusted: async () => {
        if (fail) throw new Error('JSON 损坏')
        return true
      }
    })
    await h.svc.start(1, '/repo', 80, 24)
    h.fireWatch()
    await advance(WATCH_CHECK_MS)
    expect(h.ends).toEqual([])
    fail = false
    h.fireWatch()
    await advance(WATCH_CHECK_MS)
    expect(h.ends).toEqual([[1, 'trust-1', { trusted: true, reason: 'trusted' }]])
  })

  it('解析仓库失败时报错且不拉起进程', async () => {
    const h = harness({
      resolveRoot: async () => {
        throw new Error('不是 git 仓库')
      }
    })
    await expect(h.svc.start(1, '/x', 80, 24)).rejects.toThrow('不是 git 仓库')
    expect(h.spawns).toEqual([])
  })
})
