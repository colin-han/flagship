import { stat } from 'node:fs/promises'
import type { ProjectConfig, SessionConfig } from '../../shared/types'
import type { EnsureGit, SetupResult } from '../git/worktreeSetup'

export interface EnsureMonitorCwdDeps {
  cfg: ProjectConfig
  session: Pick<SessionConfig, 'role' | 'cwd'>
  resolved: { dir: string; branch?: string; createFrom?: string }
  git: EnsureGit
  /** 项目的 worktree 初始化钩子服务；缺省时只重建 worktree */
  setup?: { ensure: (git: EnsureGit, cfg: ProjectConfig, session: Pick<SessionConfig, 'role' | 'cwd'>, resolved: EnsureMonitorCwdDeps['resolved']) => Promise<{ created: boolean; setup?: SetupResult }> }
  /** 目录是否存在（测试注入） */
  exists?: (dir: string) => Promise<boolean>
  log?: (msg: string) => void
}

const dirExists = async (dir: string): Promise<boolean> => {
  try {
    return (await stat(dir)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Monitor 脚本启动前确认工作目录存在（TK-525）：worktree 类会话的目录被外部删除（如 `git worktree remove`）后，
 * 复用会话启动时的 ensureWorktree / setup 逻辑按原分支重建。重建失败抛出带具体原因的错误，由 MonitorRunner 走失败与退避流程。
 * 直接使用仓库目录（cwd=repo）的会话不处理。返回是否重建过。
 */
export async function ensureMonitorCwd(d: EnsureMonitorCwdDeps): Promise<boolean> {
  if (d.session.cwd === 'repo') return false
  if (await (d.exists ?? dirExists)(d.resolved.dir)) return false
  d.log?.(`[monitor] ${d.session.role} 的工作目录不存在，重建：${d.resolved.dir}`)
  try {
    if (d.setup) {
      const r = await d.setup.ensure(d.git, d.cfg, d.session, d.resolved)
      if (r.setup && !r.setup.ok) d.log?.(`[monitor] ${d.session.role} 的 worktree 初始化失败：${r.setup.error}（日志：${r.setup.logFile}）`)
    } else {
      await d.git.ensureWorktree(d.cfg.repoPath, d.resolved.dir, {
        branch: d.resolved.branch ?? d.cfg.mainBranch,
        createFrom: d.resolved.createFrom,
        requireBranch: d.session.cwd !== 'worktree'
      })
    }
  } catch (e) {
    throw new Error(`重建工作目录 ${d.resolved.dir} 失败：${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }
  if (!(await (d.exists ?? dirExists)(d.resolved.dir))) throw new Error(`重建后工作目录仍不存在：${d.resolved.dir}`)
  return true
}
