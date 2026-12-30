import { describe, expect, it } from 'vitest'
import { monitorScriptRequest } from '../../../src/main/monitor/scriptRequest'

const base = {
  cfg: { slug: 'demo', mainBranch: 'develop', repoPath: '/repo' },
  mainDir: '/repo-worktrees/integration',
  monitorDir: '/data/projects/demo/monitors/m-1',
  scriptPath: '/data/projects/demo/monitors/m-1/watch.sh',
  baseEnv: { FLAGSHIP_INTEGRATION: '1' },
  home: '/home/demo'
}

describe('监视脚本的运行目录与环境变量（TK-660）', () => {
  it('在主工作目录里工作的 Monitor：脚本在数据目录里运行', () => {
    const r = monitorScriptRequest({ ...base, session: { role: 'm-1', cwd: 'integration' }, sessionDir: base.mainDir })
    expect(r.cwd).toBe(base.monitorDir)
    expect(r.env.FLAGSHIP_INTEGRATION_DIR).toBe(base.mainDir)
    expect(r.env.FLAGSHIP_WORKTREE).toBe(base.mainDir)
    expect(r.env.FLAGSHIP_INTEGRATION).toBeUndefined()
  })

  it('还没迁移的旧 Monitor：仍在原 worktree 里运行', () => {
    const r = monitorScriptRequest({ ...base, session: { role: 'm-1', cwd: 'worktree' }, sessionDir: '/repo-worktrees/m-1' })
    expect(r.cwd).toBe('/repo-worktrees/m-1')
    expect(r.env.FLAGSHIP_INTEGRATION_DIR).toBe(base.mainDir)
  })
})
