/**
 * 主工作目录（TK-47）：检出主工作分支的目录。文件树、文件预览、主入口 @ 文件、话题入库都针对它。
 * 它不一定等于项目的仓库目录 `repoPath`：仓库目录检出的是仓库的默认分支、主工作分支检出在另一个 worktree 的项目里，
 * 两者是不同的目录（这时按 `repoPath` 读会读到别的分支，写入会提交到错的分支）。
 * 界面不自己拼这个路径，由主进程解析后经 IPC 下发。
 */

export interface IntegrationDirInfo {
  slug: string
  /** 主工作目录：主工作分支已经检出时是它所在的 worktree；还没有检出时是它应该在的位置（`<worktreeRoot>/integration`，可能还不存在） */
  dir: string
  /** 主工作分支 */
  branch: string
  /** 这个目录现在存不存在 */
  exists: boolean
  /** 项目的仓库目录（不一定是主工作目录） */
  repoPath: string
}

/** 主工作目录还不存在时的提示（文件树、预览、@ 文件、绑定文件都用它）。 */
export const integrationDirMissing = (r: { dir: string; branch: string }): string =>
  `主工作目录尚未创建（${r.dir}）：它是检出主工作分支 ${r.branch} 的目录，文件浏览、预览与话题入库都针对它。绑定 / 定论入库这类写操作会自动创建它；也可在仓库目录执行 git worktree add ${r.dir} ${r.branch}`
