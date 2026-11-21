import type { TaskChangeFile, TaskChanges } from '../../shared/git'
import { realRun, type GitRun } from './gitStatus'

/** 解析 `git diff --numstat` 输出：`<增>\t<删>\t<路径>`，二进制文件为 `-\t-\t<路径>`。 */
export function parseNumstat(out: string): TaskChangeFile[] {
  const files: TaskChangeFile[] = []
  for (const line of out.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line)
    if (!m) continue
    files.push({ path: m[3], added: m[1] === '-' ? null : Number(m[1]), removed: m[2] === '-' ? null : Number(m[2]) })
  }
  return files
}

function summarize(files: TaskChangeFile[]): { added: number; removed: number } {
  return files.reduce((acc, f) => ({ added: acc.added + (f.added ?? 0), removed: acc.removed + (f.removed ?? 0) }), { added: 0, removed: 0 })
}

export interface TaskChangesInput {
  repoPath: string
  mainBranch: string
  status: string
  branch?: string
  mergeCommit?: string
}

/** 缓存键：随分支 / 提交变化而变；null = 这个状态不显示"改动"。 */
export async function taskChangesKey(input: TaskChangesInput, run: GitRun = realRun): Promise<string | null> {
  if (input.mergeCommit && (input.status === 'merged' || input.status === 'released')) return `merge:${input.mergeCommit}`
  if (!input.branch) return null
  const tip = async (ref: string): Promise<string> => (await run(input.repoPath, ['rev-parse', '--verify', '--quiet', ref]).catch(() => '')).trim()
  return `branch:${await tip(`refs/heads/${input.branch}`)}:${await tip(`refs/heads/${input.mainBranch}`)}`
}

/** 只读取任务改动摘要；分支 / 提交取不到时返回 error，不抛错。 */
export async function getTaskChanges(input: TaskChangesInput, run: GitRun = realRun): Promise<TaskChanges | null> {
  const { repoPath, mainBranch, branch, mergeCommit } = input
  if (mergeCommit && (input.status === 'merged' || input.status === 'released')) {
    try {
      const files = parseNumstat(await run(repoPath, ['diff', '--numstat', '--no-renames', `${mergeCommit}^1`, mergeCommit]))
      return { kind: 'merge', files, ...summarize(files), mergeCommit }
    } catch (e) {
      return { kind: 'merge', files: [], added: 0, removed: 0, mergeCommit, error: e instanceof Error ? e.message : String(e) }
    }
  }
  if (!branch) return null
  try {
    const range = `${mainBranch}...${branch}`
    const files = parseNumstat(await run(repoPath, ['diff', '--numstat', '--no-renames', range]))
    const commits = Number((await run(repoPath, ['rev-list', '--count', `${mainBranch}..${branch}`])).trim()) || 0
    return { kind: 'branch', commits, files, ...summarize(files) }
  } catch (e) {
    return { kind: 'branch', files: [], added: 0, removed: 0, error: e instanceof Error ? e.message : String(e) }
  }
}
