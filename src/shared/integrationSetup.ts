/** 主工作目录的 worktree 初始化状态（项目设置里显示）。 */
export interface IntegrationSetupView {
  dir: string
  /** 目录现在存不存在 */
  exists: boolean
  /** 主工作目录就是项目的仓库目录：不会自动执行 */
  isRepoDir: boolean
  /** 项目配置的初始化命令；未配置为 undefined */
  command?: string
  state: 'none' | 'running' | 'success' | 'failed'
  error?: string
  logFile?: string
  /** 失败时日志的末尾几行 */
  logTail?: string
  /** 上次执行结束的时间（ISO） */
  at?: string
}
