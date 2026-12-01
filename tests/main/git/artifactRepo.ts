import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/** Artifact 真实 git 用例（TK-339）的临时仓库：主工作分支 develop，带一次初始提交，不装钩子。 */
export async function makeRepo(): Promise<{ root: string; repo: string; dataDir: string; git: (...args: string[]) => string; put: (rel: string, content: string) => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'artifact-git-'))
  const repo = join(root, 'repo')
  const dataDir = join(root, 'data')
  await mkdir(repo, { recursive: true })
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
  git('init', '-q', '-b', 'develop')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'test')
  git('config', 'core.hooksPath', '/dev/null')
  const put = async (rel: string, content: string): Promise<void> => {
    await mkdir(dirname(join(repo, rel)), { recursive: true })
    await writeFile(join(repo, rel), content)
  }
  await put('README.md', '# repo\n')
  git('add', 'README.md')
  git('commit', '-q', '-m', 'init')
  return { root, repo, dataDir, git, put }
}
