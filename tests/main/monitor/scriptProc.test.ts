import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnScript } from '../../../src/main/monitor/scriptProc'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const until = async (cond: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await cond()) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('等待超时')
}

describe('spawnScript（真实进程，TK-120）', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'watch-proc-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('逐行读 stdout / stderr，cwd 与环境变量生效，退出回调带退出码', async () => {
    const script = join(dir, 'watch.sh')
    await writeFile(script, 'echo "pwd=$(pwd)"\necho "role=$FLAGSHIP_ROLE"\necho err1 >&2\nexit 3\n')
    const out: string[] = []
    const err: string[] = []
    const proc = spawnScript({ scriptPath: script, cwd: dir, env: { ...process.env, FLAGSHIP_ROLE: 'w' } })
    proc.onLine((l) => out.push(l))
    proc.onStderr((l) => err.push(l))
    const code = await new Promise<number | null>((resolve) => proc.onExit((c) => resolve(c)))
    expect(code).toBe(3)
    await until(() => out.length >= 2 && err.length >= 1)
    expect(out[0]).toMatch(/^pwd=.*watch-proc-/)
    expect(out[1]).toBe('role=w')
    expect(err).toEqual(['err1'])
  }, REAL_PROCESS_TIMEOUT_MS)

  it('kill 终止整个进程组：脚本派生的子进程也不会残留', async () => {
    const script = join(dir, 'watch.sh')
    const pidFile = join(dir, 'child.pid')
    await writeFile(script, `sleep 300 &\necho $! > "${pidFile}"\necho started\nwait\n`)
    const proc = spawnScript({ scriptPath: script, cwd: dir, env: process.env })
    const lines: string[] = []
    proc.onLine((l) => lines.push(l))
    const exited = new Promise<void>((resolve) => proc.onExit(() => resolve()))
    await until(() => lines.includes('started'))
    const childPid = Number((await readFile(pidFile, 'utf8')).trim())
    expect(alive(childPid)).toBe(true)
    expect(alive(proc.pid as number)).toBe(true)
    proc.kill('SIGTERM')
    await exited
    await until(() => !alive(childPid), 5000)
    expect(alive(childPid)).toBe(false)
  }, REAL_PROCESS_TIMEOUT_MS)

  it('cwd 不存在：onExit 带「cwd 不存在：<路径>」原因（TK-525）', async () => {
    const script = join(dir, 'watch.sh')
    await writeFile(script, 'echo hi\n')
    const missing = join(dir, 'gone-worktree')
    const proc = spawnScript({ scriptPath: script, cwd: missing, env: process.env })
    const r = await new Promise<{ code: number | null; signal: string | null; error?: string }>((resolve) => proc.onExit((code, signal, error) => resolve({ code, signal, error })))
    expect(r.code).toBeNull()
    expect(r.error).toBe(`cwd 不存在：${missing}`)
  }, REAL_PROCESS_TIMEOUT_MS)
})
