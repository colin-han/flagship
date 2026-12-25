import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HEALTH_LOG_MS, HEARTBEAT_MS, HealthMonitor, type HealthMonitorDeps } from '../../../src/main/health/healthMonitor'
import { waitFor } from '../../helpers/waitFor'

/** 心跳与平时留痕（TK-564）：时钟和定时器都由用例控制。 */
let dir: string
let now: number
let timers: Map<number, () => void>
const beatOf = async (): Promise<string[]> => (await readFile(join(dir, 'hang-guard', 'heartbeat'), 'utf8')).trim().split(' ')
const logText = (): Promise<string> => readFile(join(dir, 'logs', 'health.log'), 'utf8')

const make = (o: Partial<HealthMonitorDeps> = {}): HealthMonitor =>
  new HealthMonitor({
    dataDir: dir,
    busy: () => false,
    terminals: () => 2,
    now: () => now,
    pid: 42,
    setInterval: (fn, ms) => {
      timers.set(ms, fn)
      return ms as unknown as NodeJS.Timeout
    },
    clearInterval: (t) => void timers.delete(t as unknown as number),
    ...o
  })

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fl-health-'))
  now = 0
  timers = new Map()
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('HealthMonitor', () => {
  it('启动即有心跳；之后计数递增，更新 / 发布时标 busy，退出时标 quit 并停掉定时器', async () => {
    let busy = false
    const m = make({ busy: () => busy })
    m.start()
    expect(await beatOf()).toEqual(['1', '42', 'ok'])
    timers.get(HEARTBEAT_MS)?.()
    await waitFor(async () => expect(await beatOf()).toEqual(['2', '42', 'ok']))
    busy = true
    // 上一次写入刚落盘时可能还没收尾，这时的调用会跳过
    await waitFor(async () => {
      await m.heartbeat()
      expect(await beatOf()).toEqual(['3', '42', 'busy'])
    })
    m.stop()
    expect((await beatOf())[2]).toBe('quit')
    expect(timers.size).toBe(0)
    await m.heartbeat()
    expect((await beatOf())[2]).toBe('quit')
  })

  it('文件写入一直不返回：心跳停住（守护能发现），不会越积越多', async () => {
    let calls = 0
    const m = make({ write: () => (calls++, new Promise<void>(() => undefined)) })
    m.start()
    for (let i = 0; i < 5; i++) void m.heartbeat()
    expect(calls).toBe(1)
    expect(await beatOf()).toEqual(['1', '42', 'ok'])
    m.stop()
  })

  it('退出时有一次心跳还在写：最后仍是 quit', async () => {
    let release = (): void => undefined
    const m = make({
      write: async (f, t) => {
        await new Promise<void>((r) => (release = r))
        await writeFile(f, t)
      }
    })
    m.start()
    const w = m.heartbeat()
    m.stop()
    release()
    await w
    expect((await beatOf())[2]).toBe('quit')
  })

  it('每分钟一行：响应延迟、内存、子进程数；唤醒后不把休眠算成延迟；超过 512KB 轮转', async () => {
    let ensured = 0
    const m = make({ onLog: () => void ensured++ })
    m.start()
    const tick = timers.get(1000) as () => void
    now = 1000
    tick()
    now = 2500
    tick()
    now = 9_000_000
    m.noteWake()
    now += 1000
    tick()
    await m.log()
    const line = await logText()
    expect(line).toMatch(/lagMax=500ms lagAvg=167ms write=\d+ms rss=\d+MB heap=\d+MB free=\d+MB swap=(\d+MB|\?) children=\d+ terminals=2\n$/)
    expect(ensured).toBe(1)
    expect(timers.has(HEALTH_LOG_MS)).toBe(true)
    await writeFile(join(dir, 'logs', 'health.log'), 'x'.repeat(513 * 1024))
    await m.log()
    expect((await logText()).split('\n')).toHaveLength(2)
    expect((await readFile(join(dir, 'logs', 'health.log.1'), 'utf8')).length).toBe(513 * 1024)
    m.stop()
  })
})
