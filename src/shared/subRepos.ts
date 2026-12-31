/**
 * 多仓库项目的子仓库列表与合入核对（docs/requirements/multi-repo.md）——主进程与界面共用。
 * 没有子仓库的项目，合并流程不受影响。
 */

import type { RepoBranchCheck } from './repoBranch'

/** 列表里的一个子仓库 */
export interface SubRepoConfig {
  /** 相对仓库目录、各会话目录、主工作目录根的路径 */
  path: string
  /**
   * 以前单独填过、和主工作分支不同名的工作分支，等用户决定怎么处理（docs/requirements/multi-repo.md §1.6）。
   * 决定之前仍按它判断有没有改动；改了这个仓库的任务不能合并。不能再设置。
   */
  branch?: string
  /** 手工添加的（自动扫描找不到）；只有它能从列表里移除 */
  manual?: true
  /** 检查命令；'none' = 明确选了不需要检查；不设 = 还没设置 */
  checks?: string[] | 'none'
  /** 合入方式；不设 = 合并提交 */
  landing?: 'rebase'
  /** 用哪个远端；不设 = origin */
  remote?: string
}

/** 请求合并时记下的一处子仓库改动 */
export interface SubRepoChange {
  path: string
  /** 应合入的工作分支 */
  branch: string
  /** 任务分支当时的提交 */
  commit: string
}

/** 项目设置里一个子仓库的情况 */
export interface SubRepoStatus {
  path: string
  /** 仓库目录里已经没有它 */
  gone: boolean
  /** 正在联网检查 */
  checking?: true
  /** 最近一次远端检查的结果；没检查过为空 */
  branch?: RepoBranchCheck
  /** 会让请求合并被拒的问题 */
  problems: string[]
  /** 缺这个仓库、会自动补建的会话目录 */
  willMount?: string[]
  /** 里面是独立克隆的会话目录，可以换成 worktree */
  clones?: Array<{ role: string; name: string }>
  /** 查不了的原因（不当作没问题） */
  unknown?: string
  /** 以前单独填过别的工作分支名，等用户决定 */
  legacy?: LegacyBranch
}

/** 原工作分支上还不在同名分支里的提交 */
export interface LegacyBranch {
  branch: string
  /** 本地已经有和主工作分支同名的分支（不能再从原分支建） */
  targetExists: boolean
  /** 和谁比的：同名分支，没有时是远端默认分支 */
  comparedTo?: string
  total: number
  /** 前几条：`短提交号 标题` */
  commits: string[]
  /** 查不了的原因 */
  problem?: string
}

export interface SubReposView {
  repos: SubRepoStatus[]
  /** 仓库目录里有、列表里没有的 */
  added: string[]
}

/** 仓库目录里已经没有的子仓库：移出列表前要给用户看的 */
export interface GoneSubRepo {
  path: string
  /** 改过它、还没做完的任务 */
  tasks: Array<{ id: string; title: string }>
  /** 哪些目录里还有它 */
  dirs: string[]
  /** 没能查清的地方 */
  unknown: string[]
}

export interface SubRepoRescan {
  /** 已经加进列表的 */
  added: string[]
  /** 等用户确认移出的 */
  gone: GoneSubRepo[]
}

/** 手工添加前的核对结果 */
export type SubRepoAddCheck = { ok: true; path: string } | { ok: false; reason: string }

export type SubRepoMergeState = 'merged' | 'missing' | 'unknown' | 'waived'

/** 任务详情里的一行 */
export interface SubRepoChangeView extends SubRepoChange {
  state: SubRepoMergeState
  /** 没合入或查不了的原因 */
  detail?: string
}

export const SUB_REPO_STATE_LABEL: Record<SubRepoMergeState, string> = { merged: '已合入', missing: '未合入', unknown: '查不了', waived: '已放行' }

export const MAX_SUB_REPOS = 200
export const SUB_REPO_CHECK_LIMITS = { commands: 20, commandLength: 500 } as const

export const SUB_REPOS_BLOCK_APP_MERGE = '有子仓库的项目不能打开「app 自动合并」：app 只会合并主仓库，子仓库仍要由 reviewer 合并'

/** 分支名的基本规则（git check-ref-format 的常见部分），并挡住会被当成参数的写法 */
export function validBranch(b: string): boolean {
  if (b.length > 200 || b === '@' || /^[-/.]|[/.]$|\.\.|\/\/|@\{|\.lock(\/|$)|\/\./.test(b)) return false
  return ![...b].some((c) => c <= ' ' || c === '\u007f' || '~^:?*[\\'.includes(c))
}

/** 规整一个路径；不合法抛错 */
function normalizePath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('子仓库路径不能为空')
  const text = raw.trim()
  if (text.startsWith('/') || text.startsWith('~') || text.includes('\\') || [...text].some((c) => c < ' ')) throw new Error(`子仓库路径必须是相对路径：${text}`)
  const seg = text.split('/').filter((s) => s !== '' && s !== '.')
  if (seg.length === 0) throw new Error(`子仓库路径不能是项目目录本身：${text}`)
  if (seg.includes('..')) throw new Error(`子仓库路径不能超出项目目录：${text}`)
  if (seg.some((s) => s.toLowerCase() === '.git')) throw new Error(`子仓库路径不能在 .git 里：${text}`)
  return seg.join('/')
}

function normalizeChecks(raw: unknown, path: string): string[] | 'none' | undefined {
  if (raw === undefined || raw === null) return undefined
  if (raw === 'none') return 'none'
  if (!Array.isArray(raw)) throw new Error(`${path} 的检查命令必须是列表，或 "none"（不需要检查）`)
  const list = raw.map((c: unknown) => {
    if (typeof c !== 'string') throw new Error(`${path} 的检查命令必须是文字`)
    const t = c.trim()
    if (/[\r\n\0]/.test(t)) throw new Error(`${path} 的每条检查命令必须是单行`)
    if (t.length > SUB_REPO_CHECK_LIMITS.commandLength) throw new Error(`${path} 的检查命令超过 ${SUB_REPO_CHECK_LIMITS.commandLength} 字符`)
    return t
  }).filter((c) => c !== '')
  if (list.length > SUB_REPO_CHECK_LIMITS.commands) throw new Error(`${path} 的检查命令最多 ${SUB_REPO_CHECK_LIMITS.commands} 条`)
  return list.length > 0 ? list : undefined
}

const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

/** 校验并规整子仓库列表（按路径排序）；没有子仓库返回 undefined，不合法抛错。 */
export function normalizeSubRepos(raw: unknown, mainBranch: string): SubRepoConfig[] | undefined {
  if (raw === null || raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new Error('子仓库必须是列表')
  if (raw.length > MAX_SUB_REPOS) throw new Error(`子仓库最多 ${MAX_SUB_REPOS} 个`)
  const seen = new Set<string>()
  const out = raw.map((item: unknown): SubRepoConfig => {
    if (typeof item !== 'object' || item === null) throw new Error('子仓库的每一项都要写明 path')
    const { path: p, branch: b, manual, checks: c, landing, remote: r } = item as Partial<Record<keyof SubRepoConfig, unknown>>
    const path = normalizePath(p)
    // macOS 默认不分大小写：只差大小写的是同一个目录
    if (seen.has(path.toLowerCase())) throw new Error(`子仓库重复：${path}`)
    seen.add(path.toLowerCase())
    if (b !== undefined && b !== null && typeof b !== 'string') throw new Error(`${path} 的原工作分支不合法`)
    const branch = typeof b === 'string' ? b.trim() : ''
    if (branch !== '' && !validBranch(branch)) throw new Error(`${path} 的原工作分支不合法：${branch}`)
    if (landing !== undefined && landing !== null && landing !== 'merge' && landing !== 'rebase') throw new Error(`${path} 的合入方式只能是 merge 或 rebase`)
    if (r !== undefined && r !== null && typeof r !== 'string') throw new Error(`${path} 的远端不合法`)
    const remote = typeof r === 'string' ? r.trim() : ''
    if (remote !== '' && !validBranch(remote)) throw new Error(`${path} 的远端不合法：${remote}`)
    const checks = normalizeChecks(c, path)
    return {
      path,
      ...(branch !== '' && branch !== mainBranch ? { branch } : {}),
      ...(manual === true ? { manual: true as const } : {}),
      ...(checks !== undefined ? { checks } : {}),
      ...(landing === 'rebase' ? { landing: 'rebase' as const } : {}),
      ...(remote !== '' && remote !== 'origin' ? { remote } : {})
    }
  })
  return out.length === 0 ? undefined : out.sort(byPath)
}

/** 去掉由 app 维护的原工作分支：用户和 agent 改设置时不带它 */
export const withoutLegacyBranch = (list: readonly SubRepoConfig[] | undefined): SubRepoConfig[] =>
  (list ?? []).map((r) => {
    const c = { ...r }
    delete c.branch
    return c
  })

/** 两份规整过的列表是否一样 */
export const sameSubRepos = (a: readonly SubRepoConfig[] | undefined, b: readonly SubRepoConfig[] | undefined): boolean => {
  const key = (l: readonly SubRepoConfig[] | undefined): string => JSON.stringify((l ?? []).map((r) => [r.path, r.branch ?? '', r.manual === true, r.checks ?? null, r.landing ?? '', r.remote ?? '']))
  return key(a) === key(b)
}

const has = (list: Iterable<string>, path: string): boolean => [...list].some((p) => p.toLowerCase() === path.toLowerCase())

/** 用扫描结果补全列表：多出来的加上，扫描能找到的不再算手工添加；原有的一个都不去掉。 */
export function withFound(list: readonly SubRepoConfig[] | undefined, found: readonly string[]): SubRepoConfig[] {
  const kept = (list ?? []).map(({ manual, ...r }): SubRepoConfig => ({ ...r, ...(manual && !has(found, r.path) ? { manual } : {}) }))
  return [...kept, ...found.filter((p) => !has(kept.map((r) => r.path), p)).map((path) => ({ path }))].sort(byPath)
}

/**
 * 改设置时的列表：手工添加的可以加、可以移除；自动找到的不能移除。
 * 仓库目录里已经没有的（gone，不论怎么来的）只能走「重新扫描」：移出前要先说明哪些没做完的任务改过它。
 * 来源和待决定的原工作分支由 app 维护，不看传进来的。返回新列表和要核对的新路径。
 */
export function applySubRepoEdit(prev: readonly SubRepoConfig[] | undefined, next: readonly SubRepoConfig[] | undefined, found: readonly string[], gone: readonly string[] = []): { list: SubRepoConfig[]; fresh: string[] } {
  const paths = (next ?? []).map((r) => r.path)
  for (const r of prev ?? []) {
    if (has(paths, r.path) || (r.manual && !has(gone, r.path))) continue
    throw new Error(has(found, r.path) ? `${r.path} 是自动找到的子仓库，只要还在仓库目录里就不能移除` : `${r.path} 不能直接移除：仓库目录里已经没有它的，请用「重新扫描」移出列表`)
  }
  const fresh: string[] = []
  const list = (next ?? []).map((r): SubRepoConfig => {
    const old = prev?.find((x) => x.path.toLowerCase() === r.path.toLowerCase())
    const manual = old ? old.manual === true : !has(found, r.path)
    if (!old && manual) fresh.push(r.path)
    return {
      path: old?.path ?? r.path,
      ...(old?.branch !== undefined ? { branch: old.branch } : {}),
      ...(manual ? { manual: true as const } : {}),
      ...(r.checks !== undefined ? { checks: r.checks } : {}),
      ...(r.landing !== undefined ? { landing: r.landing } : {}),
      ...(r.remote !== undefined ? { remote: r.remote } : {})
    }
  })
  return { list: list.sort(byPath), fresh }
}

/** 待决定时仍是原来填的，其余一律和主工作分支同名 */
export const subRepoBranch = (r: SubRepoConfig, mainBranch: string): string => r.branch ?? mainBranch

/** 扫描到、但不在列表里的 */
export const newSubRepos = (found: readonly string[], list: readonly SubRepoConfig[] | undefined): string[] => found.filter((p) => !has((list ?? []).map((r) => r.path), p))

/** 提示词里的「## 子仓库」一节（以换行开头，便于拼接）；没有子仓库时为空。 */
export function subReposSection(repos: readonly SubRepoConfig[] | undefined, audience: 'reviewer' | 'worker', mainBranch: string): string {
  if (!repos || repos.length === 0) return ''
  const list = repos.map((r) => `- \`${r.path}\`${r.branch !== undefined ? `（原工作分支 \`${r.branch}\`，等用户决定怎么处理；决定之前，改了它的任务不能合并）` : ''}`).join('\n')
  const intro = `工作分支一律和主工作分支同名（\`${mainBranch}\`）。`
  const body =
    audience === 'worker'
      ? `本项目有下面的子仓库，${intro}\`merge_request\` 时 app 逐个检查你目录里的这些仓库：

${list}

- **第一次要改某个子仓库时**，先在它里面从当前提交建**同名任务分支**（\`git switch -c <任务分支>\`），改完提交；app 自己记下改了哪些仓库，不用手写。没改的不用建分支，什么都不用做。
- \`task_claim\` 时 app 已把它们整理好：接着做的任务切到已有的任务分支，其余停在起点（有工作分支就是它，没有就是远端默认分支）。返回里写着每个的起点；写明「没有整理」的先处理。
- 不要检出子仓库的工作分支，它只由 app 更新。要回到起点用 \`git switch --detach <起点>\`。
- 有没提交的改动（含没跟踪的文件）、新提交不在任务分支上、仓库缺失或查不了，都会拒绝请求；按提示处理后重新请求。`
      : `本项目有下面的子仓库，${intro}任务改了哪些由 \`task_get\` 的「子仓库改动」列出：

${list}

- **先合子仓库，后登记**：主仓库的检查通过后、\`merge_result\` 之前，把列出的每个任务分支合入该仓库本地的工作分支（怎么合、跑什么检查、要不要推送按本项目约定）。任何一个冲突或检查失败就打回，note 写明是哪个仓库、哪些已经合入。
- app 在快进主仓库之前核对每个记下的提交都已在工作分支里；缺了就拒绝登记并写明是哪个仓库，任务仍是待合并，补上后再登记。
- 只改了子仓库的任务（主仓库没有任务分支，或合并时 \`Already up to date\`）：子仓库都合入后 \`merge_result(taskId, merged=true)\`，不传 commit。
- 用压缩提交、变基等方式合入会改变提交号，app 认不出来：确认内容已合入后传 \`subRepoWaiver="<理由>"\` 放行，理由会记进任务进展。不要用它跳过没合入的仓库。`
  return `\n## 子仓库（项目设置）\n\n${body}\n`
}
