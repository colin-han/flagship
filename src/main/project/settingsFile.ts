import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { commitPaths, withArtifactLock, type ArtifactGitDeps } from '../artifacts/artifactGit'
import { parseProjectSettings, settingsFileName } from '../../shared/projectSettingsFile'

/**
 * 项目设置保存到 git 仓库（D-6 / TK-21）：`.flagship/settings-<主工作分支>.json` 的读写与提交。
 * 写入沿用 Artifact 的锁（artifactGit）：持 `flagship-artifact.lock`，等发布锁 / 合并中 / 分支未检出
 * 的情形退避重试；只提交这一个路径，不 push，不加 --no-verify（敏感信息扫描命中时提交失败、原样报错）。
 */

/** 设置文件在仓库内的路径（`.flagship/settings-<主工作分支>.json`）。 */
export const settingsFilePathOf = (mainBranch: string): string => settingsFileName(mainBranch)

/**
 * 读仓库里的设置文件：主工作分支在主工作目录检出时直接读工作区文件；
 * 否则（如新建项目预填时仓库检出在别的分支）用 `git show <主工作分支>:<路径>` 读；
 * 都没有返回 undefined。
 */
export async function readFromRepo(repoPath: string, mainBranch: string, deps: ArtifactGitDeps): Promise<string | undefined> {
  const rel = settingsFilePathOf(mainBranch)
  const branch = (await deps.git(repoPath, ['branch', '--show-current'])).stdout.trim()
  if (branch === mainBranch) {
    const text = await readFile(join(repoPath, rel), 'utf8').catch(() => undefined)
    if (text !== undefined) return text
  }
  const show = await deps.git(repoPath, ['show', `${mainBranch}:${rel}`])
  return show.code === 0 ? show.stdout : undefined
}

export interface SaveResult {
  /** 新提交的 sha；undefined = 内容与仓库里现有文件完全一致，无变化不提交 */
  commit?: string
}

/**
 * 把设置文件文本写进主工作目录（检出主工作分支的目录）并提交这一个路径。
 * 设置内容（settings 字段）与仓库里现有文件完全一致时不提交（savedAt 是本次保存的时间，
 * 内容没变就不该产生无意义的新提交）。主工作目录暂时不能提交（发布同步 / 正在合并）时按
 * artifactGit 的退避逻辑等待，超过 waitLimitMs（默认 10 分钟）报错。
 */
export async function saveToRepo(repoPath: string, mainBranch: string, text: string, deps: ArtifactGitDeps, waitLimitMs?: number): Promise<SaveResult> {
  return withArtifactLock(
    repoPath,
    mainBranch,
    async () => {
      const rel = settingsFilePathOf(mainBranch)
      const current = await readFromRepo(repoPath, mainBranch, deps)
      if (current !== undefined && settingsContentEqual(current, text)) return {}
      await mkdir(dirname(join(repoPath, rel)), { recursive: true })
      await writeFile(join(repoPath, rel), text, 'utf8')
      const commit = await commitPaths(repoPath, [rel], `chore(flagship): 更新项目设置（${mainBranch}）`, deps)
      return commit ? { commit } : {}
    },
    deps,
    waitLimitMs
  )
}

/** 两个设置文件文本的 settings 内容是否一致（忽略 savedAt 等元数据；解析失败视为不一致）。 */
export function settingsContentEqual(a: string, b: string): boolean {
  try {
    return JSON.stringify(parseProjectSettings(a).settings) === JSON.stringify(parseProjectSettings(b).settings)
  } catch {
    return false
  }
}
