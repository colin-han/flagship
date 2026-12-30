import { describe, expect, it } from 'vitest'
import type { ProjectConfig } from '../../../src/shared/types'
import { ensureMonitorCwd } from '../../../src/main/monitor/ensureCwd'
import type { EnsureGit } from '../../../src/main/git/worktreeSetup'

const cfg = { slug: 'demo', repoPath: '/repo', mainBranch: 'develop', worktreeRoot: '/tmp/demo-worktrees' } as ProjectConfig
const session = { role: 'health-watcher', cwd: 'worktree' as const }
const resolved = { dir: '/tmp/demo-worktrees/health-watcher', branch: 'demo/health-watcher', createFrom: 'develop' }

function harness(opts: { existsSeq: boolean[]; ensureError?: Error }) {
  const calls: string[] = []
  const seq = [...opts.existsSeq]
  const git: EnsureGit = {
    ensureWorktree: async (repo, dir, o) => {
      calls.push(`ensure ${repo} ${dir} ${o.branch} ${String(o.createFrom)} ${String(o.requireBranch)}`)
      if (opts.ensureError) throw opts.ensureError
      return 'created'
    }
  }
  return { calls, git, exists: async () => seq.shift() ?? true, logs: [] as string[] }
}

describe('ensureMonitorCwd（TK-525）', () => {
  it('主工作目录还没创建：按主工作分支创建后脚本才启动；创建失败抛出原因（TK-660）', async () => {
    const main = { session: { role: 'm-1', cwd: 'integration' as const }, resolved: { dir: '/tmp/demo-worktrees/integration', branch: 'develop' } }
    const h = harness({ existsSeq: [false, true] })
    expect(await ensureMonitorCwd({ cfg, ...main, git: h.git, exists: h.exists })).toBe(true)
    expect(h.calls).toEqual(['ensure /repo /tmp/demo-worktrees/integration develop undefined true'])
    const bad = harness({ existsSeq: [false], ensureError: new Error('分支被占用') })
    await expect(ensureMonitorCwd({ cfg, ...main, git: bad.git, exists: bad.exists })).rejects.toThrow('分支被占用')
  })

  it('目录存在：不重建', async () => {
    const h = harness({ existsSeq: [true] })
    expect(await ensureMonitorCwd({ cfg, session, resolved, git: h.git, exists: h.exists })).toBe(false)
    expect(h.calls).toEqual([])
  })

  it('cwd=repo：不检查也不重建', async () => {
    const h = harness({ existsSeq: [false] })
    expect(await ensureMonitorCwd({ cfg, session: { role: 'w', cwd: 'repo' }, resolved: { dir: '/repo' }, git: h.git, exists: h.exists })).toBe(false)
    expect(h.calls).toEqual([])
  })

  it('目录不存在：按原分支重建（无 setup 服务时直接 ensureWorktree）', async () => {
    const h = harness({ existsSeq: [false, true] })
    expect(await ensureMonitorCwd({ cfg, session, resolved, git: h.git, exists: h.exists })).toBe(true)
    expect(h.calls).toEqual(['ensure /repo /tmp/demo-worktrees/health-watcher demo/health-watcher develop false'])
  })

  it('目录不存在：有 setup 服务时走 setup.ensure（含初始化钩子），钩子失败只记日志不阻断', async () => {
    const h = harness({ existsSeq: [false, true] })
    const logs: string[] = []
    const setupCalls: string[] = []
    const ok = await ensureMonitorCwd({
      cfg,
      session,
      resolved,
      git: h.git,
      exists: h.exists,
      log: (m) => logs.push(m),
      setup: {
        ensure: async (_g, _c, s, r) => {
          setupCalls.push(`${s.role} ${r.dir}`)
          return { created: true, setup: { ok: false, logFile: '/tmp/demo.log', error: '退出码 1', timedOut: false } }
        }
      }
    })
    expect(ok).toBe(true)
    expect(setupCalls).toEqual(['health-watcher /tmp/demo-worktrees/health-watcher'])
    expect(logs.some((l) => l.includes('初始化失败：退出码 1'))).toBe(true)
  })

  it('重建失败：抛出带具体错误的异常', async () => {
    const h = harness({ existsSeq: [false], ensureError: new Error('分支 demo/health-watcher 不存在') })
    await expect(ensureMonitorCwd({ cfg, session, resolved, git: h.git, exists: h.exists })).rejects.toThrow('重建工作目录 /tmp/demo-worktrees/health-watcher 失败：分支 demo/health-watcher 不存在')
  })

  it('重建后目录仍不存在：报错', async () => {
    const h = harness({ existsSeq: [false, false] })
    await expect(ensureMonitorCwd({ cfg, session, resolved, git: h.git, exists: h.exists })).rejects.toThrow('重建后工作目录仍不存在')
  })
})
