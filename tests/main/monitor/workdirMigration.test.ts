import { describe, expect, it, vi } from 'vitest'
import type { CwdKind, SessionStatus } from '../../../src/shared/types'
import { MIGRATE_DELAY_MS, MIGRATE_RETRY_MS, MonitorWorkdirMigrator, type WorkdirMigrationDeps } from '../../../src/main/monitor/workdirMigration'
import { manualClock } from '../../helpers/clock'

const OLD = '/repo-worktrees/m-1'

function harness() {
  const state = {
    cwd: 'worktree' as CwdKind,
    script: 'tail -F /var/log/demo.log',
    entries: ['README.md', 'src'] as string[] | undefined,
    status: 'idle' as SessionStatus,
    sessionCwd: OLD as string | undefined,
    pending: 0,
    running: true,
    resumeOk: [] as boolean[],
    mainError: undefined as Error | undefined,
    restartError: undefined as Error | undefined,
    keep: undefined as string | undefined
  }
  const calls: string[] = []
  const told: string[] = []
  const timers: { ms: number; fn: () => void }[] = []
  const deps: WorkdirMigrationDeps = {
    list: async () => [{ name: 'm-1', label: 'M-1（日志）' }],
    cwdOf: () => state.cwd,
    oldDir: () => OLD,
    oldDirEntries: async () => state.entries,
    script: async () => state.script,
    ensureMainDir: async () => {
      if (state.mainError) throw state.mainError
      calls.push('ensureMain')
    },
    session: () => ({ status: state.status, cwd: state.sessionCwd, pending: state.pending }),
    setCwd: async (_n, cwd) => {
      calls.push(`setCwd ${cwd}`)
      state.cwd = cwd
    },
    restartSession: async () => {
      calls.push('restart')
      const e = state.restartError
      state.restartError = undefined
      if (e) throw e
      state.sessionCwd = '/repo'
    },
    pauseScript: () => {
      calls.push('pause')
      return state.running
    },
    resumeScript: async () => {
      calls.push('resume')
      return state.resumeOk.shift() ?? true
    },
    removeOldDir: async () => {
      calls.push('remove')
      if (state.keep === undefined) state.entries = undefined
      return state.keep
    },
    tell: async (_n, text) => void told.push(text),
    log: () => {},
    setTimer: (fn, ms) => timers.push({ ms, fn }),
    clearTimer: () => {}
  }
  return { state, calls, told, timers, m: new MonitorWorkdirMigrator(deps) }
}

describe('Monitor 改到主工作目录（TK-660）', () => {
  it('空闲时：停脚本、改目录、重启会话、启动脚本、删原 worktree', async () => {
    const h = harness()
    await h.m.run()
    expect(h.calls).toEqual(['ensureMain', 'pause', 'setCwd integration', 'restart', 'resume', 'remove'])
    expect(h.told).toEqual([])
    expect(h.timers).toEqual([])
  })

  it('重复执行没有多余动作', async () => {
    const h = harness()
    await h.m.run()
    h.calls.length = 0
    await h.m.run()
    expect(h.calls).toEqual([])
  })

  it('没在运行的会话只改配置，不拉起', async () => {
    const h = harness()
    h.state.status = 'dormant'
    await h.m.run()
    expect(h.calls).toContain('setCwd integration')
    expect(h.calls).not.toContain('restart')
  })

  it.each([
    ['busy', 0],
    ['waiting', 0],
    ['starting', 0],
    ['idle', 1]
  ] as const)('会话 %s、排队 %i 条时等下一轮', async (status, pending) => {
    const h = harness()
    Object.assign(h.state, { status, pending })
    await h.m.run()
    expect(h.calls).toEqual([])
    expect(h.timers.map((t) => t.ms)).toEqual([MIGRATE_RETRY_MS])
  })

  it('脚本依赖原目录：不迁移并说明原因', async () => {
    const h = harness()
    h.state.script = 'cat README.md'
    await h.m.run()
    expect(h.calls).toEqual([])
    expect(h.told[0]).toContain('相对路径（README.md）')
  })

  it('读不到脚本：判断不了，不迁移', async () => {
    const h = harness()
    const m = new MonitorWorkdirMigrator({
      list: async () => [{ name: 'm-1', label: 'M-1' }],
      cwdOf: () => 'worktree',
      oldDir: () => OLD,
      oldDirEntries: async () => {
        throw new Error('EACCES')
      },
      tell: async (_n: string, text: string) => void h.told.push(text),
      log: () => {}
    } as unknown as WorkdirMigrationDeps)
    await m.run()
    expect(h.told[0]).toContain('判断不了')
  })

  it('主工作目录创建失败：保持原样', async () => {
    const h = harness()
    h.state.mainError = new Error('分支被占用')
    await h.m.run()
    expect(h.calls).toEqual([])
    expect(h.told[0]).toContain('主工作目录创建失败（分支被占用）')
  })

  it.each([
    ['会话重启失败', (h: ReturnType<typeof harness>) => (h.state.restartError = new Error('起不来'))],
    ['脚本启动失败', (h: ReturnType<typeof harness>) => (h.state.resumeOk = [false, true])]
  ])('%s：退回原目录并恢复脚本，本次运行不再重试', async (_name, breakIt) => {
    const h = harness()
    breakIt(h)
    await h.m.run()
    expect(h.state.cwd).toBe('worktree')
    expect(h.calls.slice(-3)).toEqual(['setCwd worktree', 'restart', 'resume'])
    expect(h.told[0]).toContain('已退回原来的 worktree')
    h.calls.length = 0
    await h.m.run()
    expect(h.calls).toEqual([])
  })

  it('原 worktree 有改动：保留并告诉用户', async () => {
    const h = harness()
    h.state.keep = 'worktree 不干净'
    await h.m.run()
    expect(h.told[0]).toContain('保留：worktree 不干净')
  })

  it('中途退出后接着做：配置已改、原目录还在，会话离开原目录后再删', async () => {
    const h = harness()
    h.state.cwd = 'integration'
    await h.m.run()
    expect(h.calls).toEqual([])
    expect(h.timers).toHaveLength(1)
    h.state.sessionCwd = '/repo'
    await h.m.run()
    expect(h.calls).toEqual(['remove'])
  })

  it('激活后延迟执行，停止后定时器不再排', async () => {
    const h = harness()
    const clock = manualClock()
    const run = vi.fn()
    const m = new MonitorWorkdirMigrator({ list: async () => (run(), []), setTimer: clock.setTimer, clearTimer: clock.clearTimer } as unknown as WorkdirMigrationDeps)
    m.start()
    await clock.advance(MIGRATE_DELAY_MS)
    expect(run).toHaveBeenCalledTimes(1)
    m.start()
    m.stop()
    await clock.advance(MIGRATE_DELAY_MS)
    expect(run).toHaveBeenCalledTimes(1)
    expect(h.calls).toEqual([])
  })
})
