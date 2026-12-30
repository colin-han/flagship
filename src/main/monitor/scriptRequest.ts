import type { ProjectConfig, SessionConfig } from '../../shared/types'
import { setupEnv } from '../git/worktreeSetup'
import type { ScriptSpawnRequest } from './scriptProc'

/**
 * 监视脚本怎么启动（TK-660）：在主工作目录里工作的 Monitor，脚本在自己的数据目录里运行，免得顺手写的文件弄脏主工作目录；
 * 还没迁移的旧 Monitor 仍在原 worktree 里运行。两种都用 `FLAGSHIP_INTEGRATION_DIR` 告诉脚本主工作目录在哪。
 */
export function monitorScriptRequest(o: {
  cfg: Pick<ProjectConfig, 'slug' | 'mainBranch' | 'repoPath'>
  session: Pick<SessionConfig, 'role' | 'cwd'>
  /** 会话的工作目录 */
  sessionDir: string
  /** 主工作目录 */
  mainDir: string
  monitorDir: string
  scriptPath: string
  baseEnv: NodeJS.ProcessEnv
  home: string
}): ScriptSpawnRequest {
  const env = setupEnv(o.baseEnv, o.home, { project: o.cfg.slug, role: o.session.role, worktree: o.sessionDir, mainBranch: o.cfg.mainBranch, repo: o.cfg.repoPath })
  env.FLAGSHIP_INTEGRATION_DIR = o.mainDir
  delete env.FLAGSHIP_INTEGRATION
  return { scriptPath: o.scriptPath, cwd: o.session.cwd === 'integration' ? o.monitorDir : o.sessionDir, env }
}
