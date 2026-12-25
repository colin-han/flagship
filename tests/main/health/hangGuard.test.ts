import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HangGuard, hangReportText, takeHangReport, type HangGuardDeps } from '../../../src/main/health/hangGuard'
import { PtyDrain } from '../../../src/main/session/ptyDrain'
import type { PtyProcess } from '../../../src/main/session/ptyHub'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fl-guard-'))
  await mkdir(join(dir, 'hang-guard'))
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

describe('HangGuard', () => {
  const setup = (over: Partial<HangGuardDeps> = {}) => {
    const spawned: { args: string[]; env: Record<string, string>; child: ChildProcess }[] = []
    const guard = new HangGuard({
      script: '/repo/hang-guard.sh',
      dataDir: dir,
      appPath: '/Applications/Demo.app',
      relaunch: ['/repo/electron', '/repo/main.js'],
      env: { HOME: '/home/u', PATH: '/bin', DEMO_TOKEN: 'secret', FLAGSHIP_E2E: '1' },
      spawn: (_c, args, o) => {
        const child = Object.assign(new EventEmitter(), { unref: () => undefined, pid: undefined }) as unknown as ChildProcess
        spawned.push({ args, env: o.env, child })
        return child
      },
      ...over
    })
    return { guard, spawned }
  }

  it('开启时只启动一个；意外退出后再次 refresh 会补上；关闭后不再运行', () => {
    const { guard, spawned } = setup()
    guard.refresh(true)
    guard.refresh(true)
    expect(spawned).toHaveLength(1)
    expect(spawned[0].args).toEqual(['/repo/hang-guard.sh', dir, String(process.pid), '/Applications/Demo.app'])
    spawned[0].child.emit('exit', 0)
    guard.refresh(true)
    expect(spawned).toHaveLength(2)
    guard.refresh(false)
    expect(guard.running).toBe(false)
  })

  it('环境里不带密钥；未打包时带上重新启动的命令', () => {
    const a = setup()
    a.guard.refresh(true)
    expect(a.spawned[0].env).not.toHaveProperty('DEMO_TOKEN')
    expect(a.spawned[0].env).not.toHaveProperty('FLAGSHIP_HANG_RELAUNCH')
    const b = setup({ appPath: undefined })
    b.guard.refresh(true)
    expect(b.spawned[0].args.at(-1)).toBe('-')
    expect(b.spawned[0].env).toMatchObject({ FLAGSHIP_HANG_RELAUNCH: '/repo/electron\n/repo/main.js', FLAGSHIP_E2E: '1' })
    expect(b.spawned[0].env).not.toHaveProperty('DEMO_TOKEN')
  })
})

describe('卡死报告', () => {
  const at = Math.floor(new Date(2026, 0, 2, 1, 5).getTime() / 1000)

  it('只读一次；没有或内容不对返回 undefined', async () => {
    const file = join(dir, 'hang-guard', 'last-hang.json')
    expect(await takeHangReport(dir)).toBeUndefined()
    await writeFile(file, JSON.stringify({ stalledAt: at, detectedAt: at + 180, evidence: 'hang-1', restarted: true }))
    expect(await takeHangReport(dir)).toEqual({ stalledAt: at, detectedAt: at + 180, evidence: 'hang-1', restarted: true })
    expect(await takeHangReport(dir)).toBeUndefined()
    await writeFile(file, '{')
    expect(await takeHangReport(dir)).toBeUndefined()
  })

  it('说明何时卡死、停了多久、证据在哪', () => {
    const r = { stalledAt: at, detectedAt: at + 180, evidence: 'hang-1', restarted: true }
    const text = hangReportText(r, '/data', (at + 240) * 1000)
    expect(text).toContain('1 月 2 日 01:05')
    expect(text).toContain('约 4 分钟，已自动重启')
    expect(text).toContain('/data/logs/hang-1')
    expect(hangReportText({ ...r, restarted: false }, '/data', (at + 9 * 3600) * 1000)).toMatch(/约 9 小时 0 分钟；.*没有再自动重启/)
  })
})

describe('PtyDrain', () => {
  const fake = (exitOn: string | undefined) => {
    let exit = (): void => undefined
    const signals: string[] = []
    const pty: PtyProcess = {
      write: () => undefined,
      resize: () => undefined,
      onData: () => undefined,
      onExit: (cb) => void (exit = () => cb({ exitCode: 0 })),
      kill: (s = '') => {
        signals.push(s)
        if (s === exitOn) queueMicrotask(exit)
      }
    }
    return { pty, signals }
  }

  it('结束全部终端并等退出通知；不响应 SIGHUP 的补 SIGKILL', async () => {
    vi.useFakeTimers()
    const d = new PtyDrain()
    const a = fake('SIGHUP')
    const b = fake('SIGKILL')
    d.track(a.pty)
    d.track(b.pty)
    const p = d.drain()
    await vi.advanceTimersByTimeAsync(500)
    await p
    expect(d.size).toBe(0)
    expect(b.signals).toEqual(['SIGHUP', 'SIGKILL'])
  })

  it('一直不退出：到上限就继续退出流程', async () => {
    vi.useFakeTimers()
    const d = new PtyDrain()
    d.track(fake(undefined).pty)
    let done = false
    void d.drain().then(() => (done = true))
    await vi.advanceTimersByTimeAsync(1999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
  })
})
