/** 右栏 Git 状态段（TK-66）的数据结构：main 只读采集，renderer 展示。 */

export interface GitCommit {
  sha: string
  subject: string
  /** 提交时间（unix 秒）；列表里不需要时缺省 */
  time?: number
  /** 合并提交（多个父提交） */
  merge?: boolean
}

export interface GitCounts {
  staged: number
  modified: number
  untracked: number
  conflicted: number
}

export interface GitFileChange {
  /** 两位状态码（porcelain XY），未跟踪为 `??`，冲突为 `UU` 等 */
  status: string
  path: string
}

/** 相对某个分支的差异。missing：对方分支在该仓库里不存在。 */
export interface GitDiff {
  ahead: number
  behind: number
  missing?: boolean
}

export interface RepoStatus {
  /** 仓库根目录（绝对路径） */
  path: string
  /** 当前分支；detached 时为 null */
  branch: string | null
  /** HEAD 短 sha */
  sha?: string
  counts: GitCounts
  files: GitFileChange[]
  vsMain?: GitDiff
  last?: GitCommit
  error?: string
}

export interface NestedRepoStatus extends RepoStatus {
  /** 相对 worktree 根目录的路径，如 backend/elm-backend */
  rel: string
}

export interface WorktreeStatus extends RepoStatus {
  nested: NestedRepoStatus[]
}

export interface BranchVsRemote {
  /** 对比的远端引用，如 origin/develop；没有远端时缺省 */
  remoteRef?: string
  ahead: number
  behind: number
  /** 远端跟踪引用最后一次更新（FETCH_HEAD 修改时间，毫秒）；从未 fetch 缺省 */
  fetchedAt?: number
  noRemote?: boolean
  error?: string
}

export interface BranchCompare {
  a: string
  b: string
  /** a 独有的提交数 / b 独有的提交数 */
  ahead: number
  behind: number
  onlyA: GitCommit[]
  onlyB: GitCommit[]
}

/** 一个会话的 worktree 在 Git 段中的行。 */
export interface GitSessionEntry {
  session: string
  role: string
  cwdKind: 'worktree' | 'integration'
  status: WorktreeStatus
}

export interface GitSnapshot {
  /** 采集时间（毫秒） */
  at: number
  mainBranch: string
  /** 主工作分支 ↔ 远端 */
  remote: BranchVsRemote
  /** 主工作分支 ↔ 发布分支；项目没有设置（或与主工作分支相同）时缺省，卡片不显示该行 */
  vsRelease?: { branch: string; diff?: GitDiff; error?: string }
  sessions: GitSessionEntry[]
}

/** 单条 git 命令的超时（毫秒）。 */
export const GIT_TIMEOUT_MS = 5000
/** 提交列表上限。 */
export const GIT_COMMIT_LIMIT = 50
