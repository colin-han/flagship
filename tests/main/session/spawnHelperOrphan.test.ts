import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { processesWith, reapLeftovers } from '../../../e2e/helpers/processes'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'

const ptyPath = createRequire(import.meta.url).resolve('node-pty')

describe.runIf(process.platform === 'darwin')('终端辅助进程不遗留（TK-663）', () => {
  let dir: string | undefined

  afterEach(async () => {
    if (!dir) return
    for (const p of processesWith(dir)) process.kill(p.pid, 'SIGKILL')
    await rm(dir, { recursive: true, force: true })
  })

  it(
    '主进程刚开终端就被强杀：spawn-helper 自己退出；正常打开的终端不受影响',
    async () => {
      dir = await realpath(await mkdtemp(join(tmpdir(), 'flagship-orphan-')))
      const pty = await import('node-pty')
      // 先开一个正常的终端：下面等完超时后它必须还活着（闹钟在打开设备后已取消）
      const live = pty.spawn('/bin/sleep', ['60'], { cwd: dir })
      let liveExited = false
      live.onExit(() => (liveExited = true))

      const script = `const pty = require(${JSON.stringify(ptyPath)})
for (let i = 0; i < 5; i++) pty.spawn('/bin/sleep', ['60'], { cwd: process.argv[1] })
process.kill(process.pid, 'SIGKILL')`
      const marker = join(dir, 'orphan')
      execFileSync('mkdir', [marker])
      await new Promise((resolve) => spawn(process.execPath, ['-e', script, marker], { stdio: 'ignore' }).once('exit', resolve))
      expect(processesWith(marker).length).toBeGreaterThan(0) // 确实卡住了，走到了要测的路径

      await waitFor(() => expect(processesWith(marker)).toEqual([]), { interval: 500 })
      expect(liveExited).toBe(false)
      live.kill('SIGKILL')
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '收尾检查：遗留进程按 pid 结束并报错',
    async () => {
      dir = await realpath(await mkdtemp(join(tmpdir(), 'flagship-orphan-')))
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', dir], { stdio: 'ignore' })
      const exited = new Promise((resolve) => child.once('exit', resolve))
      await expect(reapLeftovers(dir, 0)).rejects.toThrow(String(child.pid))
      await exited
      await expect(reapLeftovers(dir, 0)).resolves.toBeUndefined()
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})
