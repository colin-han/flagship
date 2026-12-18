import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { recordExec } from '../execStats'
import type { ArchivePlanItem } from '../../shared/archiveRequest'

/**
 * 归档清单的白名单校验（归档前沟通，docs/requirements/project-archive.md §11）：
 * - 可打包：项目仓库与各 worktree 内的任意路径（含被忽略的）；本项目各会话的 Claude Code 会话记录目录；
 * - 可清理：仓库 / worktree 内被 .gitignore 忽略、且不含已跟踪文件的路径；本项目的会话记录（必须同时在打包清单里）；
 * - 绝不清理：已跟踪文件、`.git`、主仓库目录本身、worktree 根目录（默认就删）、仓库外的其他路径。
 * 每一项都按真实路径（realpath）判断，符号链接不能把路径带出白名单。
 */

const execFileAsync = promisify(execFile)

export interface PlanScope {
  /** 主仓库目录 */
  repoPath: string
  /** 本项目会话的 worktree 目录（只算存在的） */
  worktreeDirs: readonly string[]
  /** 本项目各会话的 Claude Code 会话记录目录（`~/.claude/projects/<编码>`） */
  claudeDirs: readonly string[]
}

/** 校验通过的一项：真实绝对路径、理由、类型。 */
export interface ResolvedPlanItem extends ArchivePlanItem {
  kind: 'file' | 'dir'
}

export interface ResolvedPlan {
  include: ResolvedPlanItem[]
  cleanup: ResolvedPlanItem[]
}

/** git 调用（可注入以测试）：返回 exit code 与 stdout。 */
export type PlanGit = (cwd: string, args: string[]) => Promise<{ code: number; stdout: string }>

const realGit: PlanGit = async (cwd, args) => {
  recordExec(`git:${args[0] ?? ''}`)
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 })
    return { code: 0, stdout }
  } catch (e) {
    const code = e && typeof e === 'object' && 'code' in e && typeof e.code === 'number' ? e.code : 128
    return { code, stdout: '' }
  }
}

async function realpathOr(p: string): Promise<string> {
  try {
    return await fs.realpath(p)
  } catch {
    return path.resolve(p)
  }
}

/** child 是否等于 root 或在 root 之下。 */
export function within(root: string, child: string): boolean {
  const rel = path.relative(root, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** 路径里是否有 `.git` 段（仓库元数据、worktree 的 .git 文件）。 */
function touchesGitDir(root: string, p: string): boolean {
  return path.relative(root, p).split(path.sep).includes('.git')
}

interface Area {
  kind: 'repo' | 'worktree' | 'claude'
  root: string
}

export class PlanError extends Error {
  constructor(readonly problems: string[]) {
    super(`清单不合格，未保存：\n${problems.map((p) => `- ${p}`).join('\n')}`)
  }
}

/**
 * 校验并规范化清单；任一项不合格就抛 PlanError（列出全部问题）。
 * 相对路径按主仓库目录解析；`~` 开头按 home 解析。
 */
export async function validateArchivePlan(input: { include: readonly ArchivePlanItem[]; cleanup: readonly ArchivePlanItem[] }, scope: PlanScope, opts: { git?: PlanGit; home?: string } = {}): Promise<ResolvedPlan> {
  const git = opts.git ?? realGit
  const home = opts.home ?? process.env.HOME ?? ''
  const repo = await realpathOr(scope.repoPath)
  // worktree 在前：worktree 嵌在仓库目录里时按 worktree 判断（git 命令要在它自己的目录里跑）
  const areas: Area[] = [
    ...(await Promise.all(scope.worktreeDirs.map(async (d) => ({ kind: 'worktree' as const, root: await realpathOr(d) })))),
    { kind: 'repo', root: repo },
    ...(await Promise.all(scope.claudeDirs.map(async (d) => ({ kind: 'claude' as const, root: await realpathOr(d) }))))
  ]
  const problems: string[] = []

  const resolve = async (item: ArchivePlanItem, list: string): Promise<{ real: string; kind: 'file' | 'dir'; area: Area } | undefined> => {
    const raw = item.path.trim()
    if (raw === '') {
      problems.push(`${list}：路径为空`)
      return undefined
    }
    if (!item.reason?.trim()) problems.push(`${list} ${raw}：缺少理由（reason）`)
    const abs = raw.startsWith('~/') ? path.join(home, raw.slice(2)) : path.resolve(repo, raw)
    let st: import('node:fs').Stats
    try {
      st = await fs.lstat(abs)
    } catch {
      problems.push(`${list} ${raw}：路径不存在`)
      return undefined
    }
    const real = await realpathOr(abs)
    // 最具体的区域优先（worktree 嵌在仓库里、会话记录目录）
    const area = areas.filter((a) => within(a.root, real)).sort((a, b) => b.root.length - a.root.length)[0]
    if (!area) {
      problems.push(`${list} ${raw}：不在本项目仓库、worktree 或会话记录目录里（仓库外的路径一律不允许）`)
      return undefined
    }
    if (area.kind !== 'claude' && touchesGitDir(area.root, real)) {
      problems.push(`${list} ${raw}：不能包含 .git（仓库元数据）`)
      return undefined
    }
    const kind = st.isDirectory() ? 'dir' : 'file'
    return { real, kind, area }
  }

  const include: ResolvedPlanItem[] = []
  for (const item of input.include) {
    const r = await resolve(item, '打包')
    if (r) include.push({ path: r.real, reason: item.reason.trim(), kind: r.kind })
  }

  const cleanup: ResolvedPlanItem[] = []
  for (const item of input.cleanup) {
    const r = await resolve(item, '清理')
    if (!r) continue
    const raw = item.path.trim()
    if (r.area.kind === 'claude') {
      if (!include.some((i) => within(i.path, r.real))) {
        problems.push(`清理 ${raw}：Claude Code 会话记录必须同时放进打包清单才能清理`)
        continue
      }
    } else {
      if (r.real === r.area.root) {
        problems.push(r.area.kind === 'repo' ? `清理 ${raw}：不能删除主仓库目录本身` : `清理 ${raw}：worktree 默认就会删除，不用列进清理清单`)
        continue
      }
      const rel = path.relative(r.area.root, r.real)
      const ignored = await git(r.area.root, ['check-ignore', '-q', '--', rel])
      if (ignored.code !== 0) {
        problems.push(`清理 ${raw}：没有被 .gitignore 忽略（只能清理被忽略的缓存、构建产物、日志）`)
        continue
      }
      const tracked = await git(r.area.root, ['ls-files', '-z', '--', rel])
      if (tracked.stdout.split('\0').some((f) => f !== '')) {
        problems.push(`清理 ${raw}：里面有已跟踪的文件，不能清理`)
        continue
      }
    }
    cleanup.push({ path: r.real, reason: item.reason.trim(), kind: r.kind })
  }

  if (problems.length > 0) throw new PlanError(problems)
  return { include: dedupe(include), cleanup: dedupe(cleanup) }
}

/** 去重：同一路径只留一次；已被另一项（目录）覆盖的子路径去掉。 */
function dedupe(items: ResolvedPlanItem[]): ResolvedPlanItem[] {
  const out: ResolvedPlanItem[] = []
  for (const it of [...items].sort((a, b) => a.path.length - b.path.length)) {
    if (out.some((o) => within(o.path, it.path))) continue
    out.push(it)
  }
  return out
}
