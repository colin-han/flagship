import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * 「仓库目录与主工作目录不是同一个目录」的临时仓库（本机看板 TK-47）：
 * 仓库目录 repoPath 检出的是仓库默认分支 `main`，主工作分支 `feature/x` 检出在另一个 worktree（`<worktreeRoot>/integration`）。
 * - `v6/a.md` 只在 `feature/x` 上有；`only-main.txt` 只在 `main` 上有；
 * - `README.md` 两个分支都有，内容不同（按哪个目录读一眼就能看出来）。
 */
export const MAIN_README = '# demo\n\n仓库默认分支 main 上的版本\n'
export const FEATURE_README = '# demo\n\n主工作分支 feature/x 上的版本\n'

export interface SplitRepo {
  root: string
  /** 项目的仓库目录（检出 main） */
  repo: string
  /** 项目的 worktree 根目录 */
  worktreeRoot: string
  /** 主工作目录（检出 feature/x） */
  integration: string
  git: (cwd: string, ...args: string[]) => string
  put: (dir: string, rel: string, content: string) => Promise<void>
}

export async function makeSplitRepo(): Promise<SplitRepo> {
  // 取真实路径：macOS 上 /tmp 是 /private/tmp 的符号链接，解析结果也是真实路径，两边才好比
  const root = await realpath(await mkdtemp(join(tmpdir(), 'integration-dir-')))
  const repo = join(root, 'repo')
  const worktreeRoot = join(root, 'wt')
  const integration = join(worktreeRoot, 'integration')
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } })
  const put = async (dir: string, rel: string, content: string): Promise<void> => {
    await mkdir(dirname(join(dir, rel)), { recursive: true })
    await writeFile(join(dir, rel), content)
  }
  await mkdir(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  await put(repo, 'README.md', MAIN_README)
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'init')
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/x', integration)
  await put(integration, 'README.md', FEATURE_README)
  await put(integration, 'v6/a.md', '# v6\n\n只在主工作分支上\n')
  git(integration, 'add', '-A')
  git(integration, 'commit', '-q', '-m', 'feature')
  // 只在 main 上的文件：从 feature/x 分出去之后再提交到 main
  await put(repo, 'only-main.txt', 'only on main\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'main only')
  return { root, repo, worktreeRoot, integration, git, put }
}
