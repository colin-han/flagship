/**
 * 多仓库项目的子仓库登记与合入核对（docs/requirements/multi-repo.md）——主进程与界面共用。
 * 没有登记子仓库的项目，合并流程不受影响。
 */

/** 登记的一个子仓库 */
export interface SubRepoConfig {
  /** 相对各会话目录、主工作目录根的路径 */
  path: string
  /** 工作分支；不填 = 与项目主工作分支同名 */
  branch?: string
}

/** 请求合并时记下的一处子仓库改动 */
export interface SubRepoChange {
  path: string
  /** 应合入的工作分支 */
  branch: string
  /** 任务分支当时的提交 */
  commit: string
}

/** 扫描到的子仓库 */
export interface SubRepoCandidate {
  path: string
  /** 在哪些目录里找到（主工作目录、会话的角色名） */
  foundIn: string[]
}

/** 登记前核对（TK-702）：按工作分支查出的、登记后会让请求合并被拒的问题；只提示，不阻止登记。 */
export interface SubRepoRegistrationCheck {
  path: string
  problems: string[]
  /** 缺这个仓库、保存后会自动补建的 worker 目录（TK-706） */
  willMount?: string[]
  /** 查不了的原因（不当作没问题） */
  unknown?: string
}

export type SubRepoMergeState = 'merged' | 'missing' | 'unknown' | 'waived'

/** 任务详情里的一行 */
export interface SubRepoChangeView extends SubRepoChange {
  state: SubRepoMergeState
  /** 没合入或查不了的原因 */
  detail?: string
}

export const SUB_REPO_STATE_LABEL: Record<SubRepoMergeState, string> = { merged: '已合入', missing: '未合入', unknown: '查不了', waived: '已放行' }

export const MAX_SUB_REPOS = 50

export const SUB_REPOS_BLOCK_APP_MERGE = '登记了子仓库的项目不能打开「app 自动合并」：app 只会合并主仓库，子仓库仍要由 reviewer 合并。要打开请先清空登记的子仓库'
export const APP_MERGE_BLOCKS_SUB_REPOS = '打开了「app 自动合并」的项目不能登记子仓库：app 只会合并主仓库，子仓库要由 reviewer 合并。要登记请先关闭「app 自动合并」'

/** 分支名的基本规则（git check-ref-format 的常见部分），并挡住会被当成参数的写法 */
function validBranch(b: string): boolean {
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

/** 校验并规整登记列表（按路径排序）；没有登记返回 undefined，不合法抛错。 */
export function normalizeSubRepos(raw: unknown, mainBranch: string): SubRepoConfig[] | undefined {
  if (raw === null || raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new Error('子仓库必须是列表')
  if (raw.length > MAX_SUB_REPOS) throw new Error(`子仓库最多登记 ${MAX_SUB_REPOS} 个`)
  const seen = new Set<string>()
  const out = raw.map((item: unknown): SubRepoConfig => {
    if (typeof item !== 'object' || item === null) throw new Error('子仓库的每一项都要写明 path')
    const { path: p, branch: b } = item as { path?: unknown; branch?: unknown }
    const path = normalizePath(p)
    // macOS 默认不分大小写：只差大小写的是同一个目录
    if (seen.has(path.toLowerCase())) throw new Error(`子仓库重复登记：${path}`)
    seen.add(path.toLowerCase())
    if (b !== undefined && b !== null && typeof b !== 'string') throw new Error(`${path} 的工作分支不合法`)
    const branch = typeof b === 'string' ? b.trim() : ''
    if (branch !== '' && !validBranch(branch)) throw new Error(`${path} 的工作分支不合法：${branch}`)
    return { path, ...(branch !== '' && branch !== mainBranch ? { branch } : {}) }
  })
  return out.length === 0 ? undefined : out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export const sameSubRepos = (a: readonly SubRepoConfig[] | undefined, b: readonly SubRepoConfig[] | undefined): boolean =>
  JSON.stringify((a ?? []).map((r) => [r.path, r.branch ?? ''])) === JSON.stringify((b ?? []).map((r) => [r.path, r.branch ?? '']))

export const subRepoBranch = (r: SubRepoConfig, mainBranch: string): string => r.branch ?? mainBranch

/** 扫描到但没登记的 */
export const unregisteredSubRepos = <T extends { path: string }>(found: readonly T[], registered: readonly SubRepoConfig[] | undefined): T[] => {
  const known = new Set((registered ?? []).map((r) => r.path.toLowerCase()))
  return found.filter((f) => !known.has(f.path.toLowerCase()))
}

/** 提示词里的「## 子仓库」一节（以换行开头，便于拼接）；没有登记时为空。 */
export function subReposSection(repos: readonly SubRepoConfig[] | undefined, audience: 'reviewer' | 'worker', mainBranch: string): string {
  if (!repos || repos.length === 0) return ''
  const list = repos.map((r) => `- \`${r.path}\`（工作分支 \`${subRepoBranch(r, mainBranch)}\`）`).join('\n')
  const body =
    audience === 'worker'
      ? `本项目登记了下面的子仓库，\`merge_request\` 时 app 逐个检查你目录里的这些仓库：

${list}

- 改子仓库时，在它里面也用**同名任务分支**，改完提交；app 自己记下改了哪些仓库，不用手写。
- 有没提交的改动（含没跟踪的文件）、新提交不在任务分支上、仓库缺失或查不了，都会拒绝请求；按提示处理后重新请求。
- 没改的子仓库停在工作分支的提交上即可（\`git switch --detach <工作分支>\`），不要停在别的任务的分支上。`
      : `本项目登记了下面的子仓库，任务改了哪些由 \`task_get\` 的「子仓库改动」列出：

${list}

- **先合子仓库，后登记**：主仓库的检查通过后、\`merge_result\` 之前，把列出的每个任务分支合入该仓库本地的工作分支（怎么合、跑什么检查、要不要推送按本项目约定）。任何一个冲突或检查失败就打回，note 写明是哪个仓库、哪些已经合入。
- app 在快进主仓库之前核对每个记下的提交都已在工作分支里；缺了就拒绝登记并写明是哪个仓库，任务仍是待合并，补上后再登记。
- 只改了子仓库的任务（主仓库没有任务分支，或合并时 \`Already up to date\`）：子仓库都合入后 \`merge_result(taskId, merged=true)\`，不传 commit。
- 用压缩提交、变基等方式合入会改变提交号，app 认不出来：确认内容已合入后传 \`subRepoWaiver="<理由>"\` 放行，理由会记进任务进展。不要用它跳过没合入的仓库。`
  return `\n## 子仓库（项目设置）\n\n${body}\n`
}
