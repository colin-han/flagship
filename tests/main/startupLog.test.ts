import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pruneStartupLogs, StartupLog, startupLogName } from '../../src/main/startupLog'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'startup-log-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('StartupLog（TK-227）', () => {
  it('记录各阶段距进程启动的时间与间隔，以及已知耗时', async () => {
    let now = 1_000
    const t0 = new Date(2026, 10, 20, 16, 17, 22).getTime()
    now = t0
    const log = new StartupLog({ dir: join(dir, 'logs'), t0, now: () => now })
    now = t0 + 120
    log.mark('app ready')
    now = t0 + 500
    log.mark('alpha: ready')
    now = t0 + 900
    log.span('会话 alpha-worker-1 后台启动', 380)
    const file = join(dir, 'logs', 'startup-20261120-161722.log')
    const text = await readFile(file, 'utf8')
    expect(text).toContain('+120ms (Δ120ms) app ready')
    expect(text).toContain('+500ms (Δ380ms) alpha: ready')
    expect(text).toContain('+900ms (用时 380ms) 会话 alpha-worker-1 后台启动')
  })

  it('只保留最近 10 份（按文件名中的时间）；不动其他文件', async () => {
    const logs = join(dir, 'logs')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(logs, { recursive: true })
    for (let i = 1; i <= 12; i++) await writeFile(join(logs, `startup-202611${String(i).padStart(2, '0')}-000000.log`), 'x')
    await writeFile(join(logs, 'hot-update-1.log'), 'x')
    const removed = pruneStartupLogs(logs, 10)
    expect(removed).toEqual(['startup-20261101-000000.log', 'startup-20261102-000000.log'])
    const left = await readdir(logs)
    expect(left.filter((f) => f.startsWith('startup-'))).toHaveLength(10)
    expect(left).toContain('hot-update-1.log')
  })

  it('目录不可写时静默降级，不抛出', async () => {
    // 上级是文件，建不出目录
    await writeFile(join(dir, 'file'), '')
    const log = new StartupLog({ dir: join(dir, 'file', 'logs'), t0: Date.now() })
    expect(() => {
      log.mark('x')
      log.span('y', 1)
    }).not.toThrow()
  })

  it('文件名格式', () => {
    expect(startupLogName(new Date(2026, 0, 2, 3, 4, 5))).toBe('startup-20260102-030405.log')
  })
})
