import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { SubRepoConfig } from '../../shared/subRepos'
import type { DirGate } from './dirGate'
import { parseWorktreeList, type GitResultFn } from './mainWorkDir'
import { CLONE_HINT, dirtyFiles, dirtyText, planFill, subRepoSource, type FillTarget, type SubRepoPlaces } from './subRepoMerge'
import { mountSubRepo, onRef } from './subRepoMounts'
import { startPoint, type StartPoint } from './subRepoStart'

/**
 * worker 接受任务时整理会话目录里的子仓库（docs/requirements/multi-repo.md §2）：
 * 接着做的切到已有的任务分支，其余更新到起点；有没提交的改动、或当前提交不在任何分支上时不动，把原因告诉 worker。
 */
export interface TidyResult {
  path: string
  /** 起点；算不出来时没有 */
  start?: StartPoint
  /** 现在停在哪：起点、任务分支，或原样没动 */
  at: 'start' | 'task' | 'kept'
  /** 没整理好的原因，或要 worker 知道的事 */
  note?: string
}

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false)

async function tidyOne(git: GitResultFn, t: FillTarget & { taskBranch: string }): Promise<TidyResult> {
  const rel = t.repo.path
  const plan = await planFill(git, t)
  if (plan.state === 'blocked') return { path: rel, at: 'kept', note: plan.reason }
  if (plan.state === 'fill') await mountSubRepo(git, plan, { root: t.root, rel, all: t.all })
  const { dir } = plan
  const found = plan.state === 'fill' ? plan.start : await startPoint(git, dir, t.repo, t.mainBranch)
  const start = 'problem' in found ? undefined : found
  const result = (at: TidyResult['at'], note?: string): TidyResult => ({ path: rel, ...(start ? { start } : {}), at, ...(note !== undefined ? { note } : {}) })
  if (plan.state === 'present' && plan.own) return result('kept', `这里是独立克隆，没有更新，里面的提交 app 合不了。${CLONE_HINT}`)

  const current = (await git(dir, ['branch', '--show-current'])).stdout.trim()
  const files = await dirtyFiles(git, dir, rel, t.all)
  if (files.length > 0) return result(current === t.taskBranch ? 'task' : 'kept', `${dirtyText(files)}，没有动它`)
  if (current === t.taskBranch) return result('task')

  const resumed = (await git(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${t.taskBranch}`])).code === 0
  if (!resumed && start === undefined) return result('kept', 'problem' in found ? found.problem : undefined)
  const head = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim()
  if (!resumed && current === '' && head === start?.commit) return result('start')
  if (current === '' && !(await onRef(git, dir, head))) return result('kept', `当前提交 ${head.slice(0, 7)} 不在任何分支上，没有动它`)
  // 被忽略的文件（如本地配置）和要检出的文件重名时，git 默认直接覆盖
  const r = await git(dir, ['switch', '--quiet', '--no-overwrite-ignore', ...(resumed ? [t.taskBranch] : ['--detach', start?.commit ?? ''])])
  return r.code === 0 ? result(resumed ? 'task' : 'start') : result('kept', `git 拒绝切换：${r.stderr.trim()}`)
}

export async function tidySubRepos(git: GitResultFn, o: Omit<FillTarget, 'repo'> & { taskBranch: string }): Promise<TidyResult[]> {
  const done: TidyResult[] = []
  // 外层在前：里层的子仓库要等外层建好
  for (const repo of [...o.all].sort((a, b) => a.path.length - b.path.length)) {
    done.push(await tidyOne(git, { ...o, repo }).catch((e: unknown): TidyResult => ({ path: repo.path, at: 'kept', note: e instanceof Error ? e.message : String(e) })))
  }
  return done.sort((a, b) => (a.path < b.path ? -1 : 1))
}

/** 会话目录、合并目录等由 app 管的目录 */
export interface KnownDir {
  name: string
  dir: string
}

/**
 * 任务换人：任务分支还检出在别的目录里时把它切开（停在原来的提交上，文件不动），新的会话目录才能检出。
 * 有没提交的改动、正在初始化、或不是 app 管的目录时不动。返回子仓库路径 → 没切开的原因。
 */
export async function releaseTaskBranch(git: GitResultFn, gate: DirGate, o: { mine: string; dirs: readonly KnownDir[]; places: SubRepoPlaces; all: readonly SubRepoConfig[]; taskBranch: string }): Promise<Record<string, string>> {
  const problems: Record<string, string> = {}
  for (const repo of o.all) {
    const shared = await subRepoSource(git, o.places.base, o.places.sessions, repo.path)
    if (shared === undefined) continue
    const at = parseWorktreeList((await git(shared, ['worktree', 'list', '--porcelain'])).stdout).find((w) => w.branch === o.taskBranch)?.dir
    if (at === undefined || at === path.join(o.mine, repo.path)) continue
    const owner = o.dirs.find((d) => path.join(d.dir, repo.path) === at)
    if (owner !== undefined && !(await exists(at))) {
      // 目录已经没了、只剩登记（不是 app 管的目录可能只是暂时没挂载，不清）
      await git(shared, ['worktree', 'remove', at])
      continue
    }
    if (owner === undefined || gate.busy(owner.dir)) {
      problems[repo.path] = `任务分支还检出在 ${at}，${owner ? '那里正在初始化' : 'app 不动那个目录'}，没有切开`
      continue
    }
    await gate.run(owner.dir, async () => {
      const files = await dirtyFiles(git, at, repo.path, o.all)
      const r = files.length > 0 ? undefined : await git(at, ['switch', '--quiet', '--detach'])
      if (r?.code !== 0) problems[repo.path] = `任务分支还检出在 ${owner.name} 的目录里（${at}），没有切开：${r ? r.stderr.trim() : dirtyText(files)}`
    }).catch((e: unknown) => {
      problems[repo.path] = `任务分支还检出在 ${owner.name} 的目录里，没有切开：${e instanceof Error ? e.message : String(e)}`
    })
  }
  return problems
}

/** `task_claim` 返回里的一段；没有子仓库时为空 */
export function tidyText(list: readonly TidyResult[], taskBranch: string): string {
  if (list.length === 0) return ''
  const lines = list.map((r) => {
    const start = r.start ? `起点 \`${r.start.name}\`（${r.start.commit.slice(0, 7)}）` : '没有起点'
    const state = r.at === 'start' ? '已停在起点' : r.at === 'task' ? '在任务分支上' : '**没有整理**'
    return `- \`${r.path}\`：${start}，${state}${r.note !== undefined ? `；${r.note}` : ''}`
  })
  const back = list.some((r) => r.note !== undefined) ? '\n有说明的先处理：不是本任务的改动不要丢，确认归属后再提交或还原；处理完再调一次 task_claim，app 会重新整理。' : ''
  return `\n\n子仓库（要改哪个，第一次改之前在它里面执行 \`git switch -c ${taskBranch}\`；不改的不用建分支）：\n${lines.join('\n')}${back}`
}
