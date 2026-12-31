import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execBounded, gitTimeout, type BoundedExecError } from '../../../src/main/proc/boundedExec'
import { createClaudeCli, defaultExec } from '../../../src/main/session/claudeCli'
import { REAL_PROCESS_TIMEOUT_MS as T } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'

/** 有上限的子进程执行（TK-564）：子进程不返回、启动失败时，主进程照常响应，并在超时后恢复。 */
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fl-bounded-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const fail = async (p: Promise<unknown>): Promise<BoundedExecError> => {
  try {
    await p
  } catch (e) {
    return e as BoundedExecError
  }
  throw new Error('应当失败')
}
const gone = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}
const pidOf = async (): Promise<number> => Number(await readFile(join(dir, 'pid'), 'utf8'))

describe('execBounded', () => {
  it('正常：返回 stdout / stderr；可写 stdin；buffer 编码', async () => {
    expect(await execBounded('/bin/sh', ['-c', 'echo a; echo b >&2'])).toEqual({ stdout: 'a\n', stderr: 'b\n' })
    expect((await execBounded('/bin/cat', [], { input: '内容' })).stdout).toBe('内容')
    expect((await execBounded('/bin/sh', ['-c', 'printf x'], { encoding: 'buffer' })).stdout).toEqual(Buffer.from('x'))
  }, T)

  it('非零退出：错误带退出码与输出', async () => {
    expect(await fail(execBounded('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3']))).toMatchObject({ code: 3, stdout: 'out\n', stderr: 'err\n' })
  }, T)

  it('启动失败（找不到程序 / 目录不存在）：立即报错', async () => {
    expect((await fail(execBounded(join(dir, 'none'), []))).code).toBe('ENOENT')
    expect((await fail(execBounded('/bin/ls', [], { cwd: join(dir, 'none') }))).code).toBe('ENOENT')
  }, T)

  it.each([
    ['忽略 SIGTERM', "trap '' TERM; echo $$ > pid; while :; do sleep 0.1; done"],
    ['被暂停', 'echo $$ > pid; kill -STOP $$']
  ])('子进程%s：到点报超时并被结束，期间主进程照常响应', async (_n, script) => {
    let ticks = 0
    const iv = setInterval(() => ticks++, 10)
    const e = await fail(execBounded('/bin/bash', ['-c', script], { cwd: dir, timeout: 400, killGraceMs: 200 }))
    clearInterval(iv)
    expect(e).toMatchObject({ timedOut: true, killed: true })
    expect(ticks).toBeGreaterThan(5)
    const pid = await pidOf()
    await waitFor(() => expect(gone(pid)).toBe(true))
  }, T)

  it('子进程已退出、孙进程还拿着输出管道：也会按时返回', async () => {
    const e = await fail(execBounded('/bin/bash', ['-c', "(trap '' TERM; exec sleep 20) & echo $! > pid; exit 0"], { cwd: dir, timeout: 300, killGraceMs: 200 }))
    expect(e.timedOut).toBe(true)
    process.kill(await pidOf(), 'SIGKILL')
  }, T)

  it('git：会检出 / 提交 / 联网的子命令上限更长', () => {
    expect(gitTimeout(['worktree', 'add'])).toBeGreaterThan(gitTimeout(['rev-parse']))
  })
})

describe('claude CLI 不返回', () => {
  it('超时按失败返回，错误里不含参数', async () => {
    const r = await defaultExec('/bin/bash', ['-c', "trap '' TERM; sleep 20 & echo $! > pid; wait", 'secret-value'], { cwd: dir, env: {}, timeoutMs: 300 })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('没有完成')
    expect(r.stderr).not.toContain('secret-value')
    process.kill(await pidOf(), 'SIGKILL')
  }, T)

  it('读会话列表带上限：卡住时轮询会报错并继续，而不是永远停住', async () => {
    let timeoutMs: number | undefined
    const cli = createClaudeCli({
      settingsDir: '/nonexistent/settings', binary: 'claude',
      exec: async (_c, _a, o) => {
        timeoutMs = o.timeoutMs
        return { stdout: '[]', stderr: '', code: 0 }
      }
    })
    await cli.listAlive()
    expect(timeoutMs).toBeLessThanOrEqual(60_000)
  })
})
