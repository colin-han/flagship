import type { GitResult } from '../artifacts/artifactGit'

/** head 合到 base 上的结果，做成一个不属于任何分支的提交；有冲突返回 undefined。 */
export async function mergedCommit(git: (args: readonly string[]) => Promise<GitResult>, base: string, head: string, message: string): Promise<string | undefined> {
  const r = await git(['merge-tree', '--write-tree', '--no-messages', base, head])
  if (r.code === 1) return undefined
  if (r.code !== 0) throw new Error(`git merge-tree 失败：${r.stderr.trim()}`)
  const c = await git(['commit-tree', r.stdout.trim(), '-p', base, '-p', head, '-m', message])
  if (c.code !== 0) throw new Error(`git commit-tree 失败：${c.stderr.trim()}`)
  return c.stdout.trim()
}
