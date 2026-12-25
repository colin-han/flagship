import { promises as fs } from 'node:fs'
import { join } from 'node:path'

/**
 * 把建好的临时仓库目录拷贝一份（TK-572）：每个用例都要仓库时只建一次，省去每个用例近十次 git。
 * worktree 与仓库互相记着绝对路径，拷贝后改成新位置。
 * @param repo 仓库相对 template 的路径
 * @param worktrees worktree 相对 template 的路径；目录名就是它在 .git/worktrees 下的名字
 */
export async function copyRepoTemplate(template: string, dest: string, repo: string, worktrees: readonly string[]): Promise<void> {
  await fs.cp(template, dest, { recursive: true, preserveTimestamps: true })
  for (const wt of worktrees) {
    const admin = join(dest, repo, '.git/worktrees', wt.split('/').at(-1) as string)
    await fs.writeFile(join(dest, wt, '.git'), `gitdir: ${admin}\n`)
    await fs.writeFile(join(admin, 'gitdir'), `${join(dest, wt, '.git')}\n`)
  }
}
