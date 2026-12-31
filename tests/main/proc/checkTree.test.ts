import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runSetupCommand } from '../../../src/main/git/worktreeSetup'
import { clearMarker, killLeftover, killLeftoversIn, markIn, markProcess } from '../../../src/main/review/leftoverProcess'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { waitFor } from '../../helpers/waitFor'

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 检查命令：拉起一个单独成组的子进程（模拟 Playwright 启动的 Electron），pid 写进文件。 */
const SPAWNER = `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});require('fs').writeFileSync(process.env.PID_FILE,String(c.pid));c.unref()`

describe('检查命令的进程清理（本机看板 TK-575）', { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  let tmp: string
  let pidFile: string
  let bystander: ChildProcess
  const strays: number[] = []

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'flagship-tree-'))
    pidFile = join(tmp, 'pid')
    bystander = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' })
  })

  afterEach(async () => {
    for (const pid of [...strays.splice(0), bystander.pid]) if (pid !== undefined && alive(pid)) process.kill(pid, 'SIGKILL')
    await rm(tmp, { recursive: true, force: true })
  })

  const spawned = async (): Promise<number> => {
    const pid = await waitFor(async () => {
      const n = Number(await readFile(pidFile, 'utf8'))
      expect(n).toBeGreaterThan(1)
      return n
    })
    strays.push(pid)
    return pid
  }

  const gone = async (pid: number): Promise<void> => {
    await waitFor(() => expect(alive(pid)).toBe(false))
    expect(bystander.pid !== undefined && alive(bystander.pid)).toBe(true)
  }

  const run = (extra: Partial<Parameters<typeof runSetupCommand>[0]>, hang: boolean) =>
    runSetupCommand({
      command: `"${process.execPath}" -e "$SPAWNER"${hang ? '; sleep 300' : ''}`,
      cwd: tmp,
      env: { ...process.env, SPAWNER, PID_FILE: pidFile },
      logFile: join(tmp, 'log'),
      timeoutSec: 60,
      shellArgs: ['-c'],
      ...extra
    })

  it('中止：单独成组的子进程一起结束，无关进程不受影响', async () => {
    const ctl = new AbortController()
    const done = run({ signal: ctl.signal }, true)
    const pid = await spawned()
    ctl.abort()
    expect((await done).ok).toBe(false)
    await gone(pid)
  })

  it('超时：同样没有残留', async () => {
    // 超时要等子进程拉起来之后才到
    const done = run({ timeoutSec: 5 }, true)
    const pid = await spawned()
    expect(await done).toMatchObject({ ok: false, timedOut: true })
    await gone(pid)
  })

  it('命令正常结束且要求清理：已经脱离父进程的子进程也结束', async () => {
    const done = run({ sweep: true }, false)
    const pid = await spawned()
    expect((await done).ok).toBe(true)
    await gone(pid)
  })

  it('没有要求清理（worktree 初始化钩子）：成功后保留它启动的后台进程', async () => {
    const done = run({}, false)
    const pid = await spawned()
    expect((await done).ok).toBe(true)
    expect(alive(pid)).toBe(true)
  })

  it('app 重启后清理：组长已经退出，靠标记找到残留', async () => {
    const marker = join(tmp, 'proc.json')
    const done = run({ onSpawn: (pid, token) => markProcess(marker, pid, Date.now(), token) }, false)
    const pid = await spawned()
    await done
    expect(await killLeftover(marker, tmp)).toBe(true)
    await gone(pid)
  })

  describe('多条命令的登记（直改检查、初始化脚本）', () => {
    const marked = (hang: boolean) => {
      const markers = join(tmp, 'procs')
      let file = ''
      const done = run({ onSpawn: (pid, token) => (file = markIn(markers, { pid, cwd: tmp, token })) }, hang)
      return { markers, done, clear: () => clearMarker(file) }
    }

    it('检查：组长退出后残留靠标记结束', async () => {
      const { markers, done } = marked(false)
      const pid = await spawned()
      await done
      await killLeftoversIn(markers, 'tree')
      await gone(pid)
    })

    it('初始化脚本还在跑：只结束它的进程组，单独成组的后台服务保留', async () => {
      const { markers, done } = marked(true)
      const pid = await spawned()
      await killLeftoversIn(markers, 'group')
      expect((await done).ok).toBe(false)
      expect(alive(pid)).toBe(true)
    })

    it('初始化脚本已经结束：它启动的后台服务不动', async () => {
      const { markers, done } = marked(false)
      const pid = await spawned()
      await done
      await killLeftoversIn(markers, 'group')
      expect(alive(pid)).toBe(true)
    })

    it('正常结束后清掉登记', async () => {
      const { markers, done, clear } = marked(false)
      const pid = await spawned()
      await done
      clear()
      await killLeftoversIn(markers, 'tree')
      expect(alive(pid)).toBe(true)
    })
  })
})
