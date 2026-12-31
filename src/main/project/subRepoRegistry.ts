import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isTaskClosed } from '@flagship/board-core'
import { branchPlanText, isBranchProblem, type RepoBranchCheck } from '../../shared/repoBranch'
import { applySubRepoEdit, newSubRepos, normalizeSubRepos, sameSubRepos, withFound, type GoneSubRepo, type LegacyBranch, type SubRepoConfig, type SubRepoRescan, type SubRepoStatus, type SubReposView } from '../../shared/subRepos'
import type { ProjectConfig, Task } from '../../shared/types'
import { applyRepoBranch, checkRepoBranch, commitLines, gitReason, publicCheck, type RepoBranchDeps } from '../git/repoBranch'
import type { RegistrationCheck } from '../git/subRepoMerge'
import { writeFileAtomic } from '../store/atomicFile'
import type { NewEvent } from '../store/eventLog'
import { checkSubRepoAdd, scanSubRepos, subRepoGone } from './subRepoList'

const STATE_FILE = 'sub-repos-state.json'
const COMMITS_SHOWN = 5

interface State {
  /** 还没检查过远端的；lastFetch = 用户选了按上次拉取的结果继续 */
  pending: Record<string, { lastFetch?: true }>
  /** 最近一次检查的结果 */
  checks: Record<string, RepoBranchCheck>
  /** 已经提示过的增减，同样的不重复说 */
  told?: string
}

/** 新项目：列表是创建时按新规则找出来的，不用再转换；远端检查留给打开项目后做。 */
export async function initSubRepoState(projectDir: string, list: readonly SubRepoConfig[] | undefined, lastFetch: readonly string[]): Promise<void> {
  const pending = Object.fromEntries((list ?? []).map((r) => [r.path, lastFetch.includes(r.path) ? { lastFetch: true as const } : {}]))
  await writeFileAtomic(join(projectDir, STATE_FILE), `${JSON.stringify({ pending, checks: {} } satisfies State, null, 2)}\n`)
}

export interface SubRepoRegistryDeps extends RepoBranchDeps {
  cfg: () => ProjectConfig
  /** 项目数据目录 */
  dir: string
  /** 改列表并落盘、更新提示词；edit 拿到的是当时最新的列表 */
  save: (edit: (list: SubRepoConfig[]) => SubRepoConfig[]) => Promise<void>
  tasks: () => Promise<Task[]>
  /** 主工作目录和 worktree 根目录下的各目录；session = 哪个会话的 */
  dirs: () => Promise<Array<{ name: string; dir: string; session?: string }>>
  /** 各会话目录里的情况（缺不缺、能不能补） */
  checkDirs: (list: readonly SubRepoConfig[]) => Promise<Array<RegistrationCheck & { path: string }>>
  /** 列表变了以后补齐各目录 */
  sync: (o: { reportFilled: boolean }) => Promise<void>
  /** 升级前就有子仓库、由 reviewer 合并的项目，第一次打开：现在改由 app 合并 */
  takenOver?: () => Promise<void>
  appendEvent: (e: NewEvent) => Promise<unknown>
  appActor: string
}

/**
 * 子仓库列表（docs/requirements/multi-repo.md §1）：旧配置转换、重新扫描、移出、远端的工作分支检查、以前单独填的工作分支怎么处理。
 * 从列表里移出从来不删文件。
 */
export class SubRepoRegistry {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly checking = new Set<string>()

  constructor(private readonly d: SubRepoRegistryDeps) {}

  private get root(): string {
    return this.d.cfg().repoPath
  }
  private list(): SubRepoConfig[] {
    return this.d.cfg().subRepos ?? []
  }
  private dirOf(rel: string): string {
    return join(this.root, rel)
  }

  /** undefined = 还没按新规则转换过 */
  private async state(): Promise<State | undefined> {
    const text = await readFile(join(this.d.dir, STATE_FILE), 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return undefined
      throw e
    })
    return text === undefined ? undefined : (JSON.parse(text) as State)
  }
  /** 改状态要排队：几个仓库会同时检查完 */
  private update(edit: (s: State) => void): Promise<void> {
    const run = this.chain.then(async () => {
      const s = (await this.state()) ?? { pending: {}, checks: {} }
      edit(s)
      await writeFileAtomic(join(this.d.dir, STATE_FILE), `${JSON.stringify(s, null, 2)}\n`)
    })
    this.chain = run.catch(() => undefined)
    return run
  }

  private async scan(): Promise<string[]> {
    const top = await this.d.git(this.root, ['rev-parse', '--git-dir']).catch(() => undefined)
    if (top?.code !== 0) throw new Error(`读不了仓库目录：${top ? gitReason(top.stderr) : this.root}`)
    return scanSubRepos(this.d.git, { root: this.root, worktreeRoot: this.d.cfg().worktreeRoot })
  }
  private async goneOf(list: readonly SubRepoConfig[]): Promise<string[]> {
    const gone = await Promise.all(list.map((r) => subRepoGone(this.d.git, this.root, r.path)))
    return list.filter((_, i) => gone[i]).map((r) => r.path)
  }
  private notice(text: string, level: 'info' | 'warn' = 'info'): Promise<unknown> {
    return this.d.appendEvent({ actor: this.d.appActor, kind: 'notice', level, text })
  }

  /** 打开项目时：第一次先转换旧配置，再做没做完的远端检查，最后有增减就提示去重新扫描（不改列表）。 */
  async open(): Promise<void> {
    const found = await this.scan()
    if ((await this.state()) === undefined) await this.convert(found)
    const pending = Object.keys((await this.state())?.pending ?? {})
    if (pending.length > 0) await this.runChecks(pending, true)
    await this.noticeDrift(found)
  }

  /** 旧配置 → 新规则：自动找到的全部带上；登记过但找不到的算手工添加；单独填过的工作分支名留给用户决定。 */
  private async convert(found: readonly string[]): Promise<void> {
    const before = this.list()
    const next = withFound(before.map((r) => ({ ...r, manual: true as const })), found)
    if (!sameSubRepos(next, before)) await this.d.save((list) => withFound(list.map((r) => ({ ...r, manual: true as const })), found))
    // 列表已经存好才记下转换过：中途退出时重做一遍，结果一样
    await this.update((s) => {
      for (const r of next) s.pending[r.path] ??= {}
    })
    // 升级前就有的，列表没有从无到有的变化，要自己通知一次
    if (before.length > 0 && this.d.cfg().appMerge !== true) await this.d.takenOver?.()
    const added = newSubRepos(found, before)
    const legacy = next.filter((r) => r.branch !== undefined)
    if (added.length > 0) {
      void this.d.sync({ reportFilled: true })
      await this.notice(`子仓库改为自动带上，不用再勾选。这次加入：${added.map((p) => `\`${p}\``).join('、')}。以后有增减时，在项目设置 → 合并检查 → 子仓库里点「重新扫描」。`)
    }
    if (legacy.length > 0) {
      const main = this.d.cfg().mainBranch
      await this.notice(`子仓库的工作分支现在一律和主工作分支同名（\`${main}\`）。这些以前填的是别的名字，请到项目设置 → 合并检查 → 子仓库里决定怎么处理；决定之前，改了它们的任务不能合并：\n${legacy.map((r) => `- \`${r.path}\`：\`${r.branch}\``).join('\n')}`, 'warn')
    }
  }

  private async noticeDrift(found: readonly string[]): Promise<void> {
    const list = this.list()
    const added = newSubRepos(found, list)
    const gone = await this.goneOf(list)
    const key = added.length + gone.length === 0 ? undefined : JSON.stringify([added, gone])
    if ((await this.state())?.told === key) return
    await this.update((s) => {
      if (key === undefined) delete s.told
      else s.told = key
    })
    if (key === undefined) return
    const names = (l: readonly string[]): string => l.map((p) => `\`${p}\``).join('、')
    await this.notice(`仓库目录里的子仓库有变化：${[...(added.length > 0 ? [`多了 ${names(added)}`] : []), ...(gone.length > 0 ? [`少了 ${names(gone)}`] : [])].join('；')}。请到项目设置 → 合并检查 → 子仓库里点「重新扫描」。`)
  }

  /** 联网检查并按结果建出或更新工作分支；report = 有问题的在主入口说明。 */
  private async runChecks(wanted: readonly string[], report: boolean): Promise<void> {
    // 已经在查的不重复查
    const paths = wanted.filter((p) => !this.checking.has(p))
    for (const p of paths) this.checking.add(p)
    try {
      await this.checkAll(paths, report)
    } finally {
      for (const p of paths) this.checking.delete(p)
    }
  }

  private async checkAll(paths: readonly string[], report: boolean): Promise<void> {
    const pending = (await this.state())?.pending ?? {}
    const bad: string[] = []
    await Promise.all(
      paths.map(async (path) => {
        const repo = this.list().find((r) => r.path === path)
        const c = repo ? await this.checkOne(repo, pending[path]?.lastFetch === true) : undefined
        if (c && isBranchProblem(c, true)) bad.push(`- \`${path}\`：${branchPlanText(c, true)}`)
      })
    )
    if (report && bad.length > 0) await this.notice(`这些子仓库的工作分支要处理，改了它们的任务要等处理好才能合并（项目设置 → 合并检查 → 子仓库）：\n${bad.sort().join('\n')}`, 'warn')
  }

  private async checkOne(repo: SubRepoConfig, lastFetch: boolean): Promise<RepoBranchCheck> {
    const dir = this.dirOf(repo.path)
    const plan = await checkRepoBranch(this.d, dir, this.d.cfg().mainBranch, { sub: true, ...(repo.remote !== undefined ? { remote: repo.remote } : {}), ...(lastFetch ? { lastFetch } : {}) })
    const c = publicCheck(await applyRepoBranch(this.d.git, dir, plan))
    await this.update((s) => {
      delete s.pending[repo.path]
      s.checks[repo.path] = c
    })
    return c
  }

  /** 现在的情况：有问题的按本机现状重看一遍（用户可能已经处理好），不联网。 */
  private async current(repo: SubRepoConfig, s: State | undefined): Promise<RepoBranchCheck | undefined> {
    const seen = s?.checks[repo.path]
    if (!seen || s?.pending[repo.path] || seen.state === 'unreachable') return seen
    if (!isBranchProblem(seen, true) && seen.state !== 'none') return seen
    const dir = this.dirOf(repo.path)
    const now = await checkRepoBranch(this.d, dir, this.d.cfg().mainBranch, { sub: true, lastFetch: true, ...(repo.remote !== undefined ? { remote: repo.remote } : {}) })
    // 处理好以后能直接快进的，顺手补上
    return publicCheck(now.state === 'update' ? await applyRepoBranch(this.d.git, dir, now) : now)
  }

  /** 改了这个子仓库的任务现在不能合并的原因；可以合并返回 undefined。不联网。 */
  async blocked(path: string): Promise<string | undefined> {
    const repo = this.list().find((r) => r.path === path)
    if (!repo) return undefined
    const { mainBranch } = this.d.cfg()
    const where = '项目设置 → 合并检查 → 子仓库'
    if (repo.branch !== undefined) return `以前单独填的工作分支是 \`${repo.branch}\`，和主工作分支 \`${mainBranch}\` 不同名，要等用户在${where}里决定怎么处理`
    const s = await this.state()
    if (s?.pending[path]) return '还没检查过远端有没有工作分支，稍后再试'
    const c = await this.current(repo, s)
    return c && isBranchProblem(c, true) ? `${branchPlanText(c, true)}（在${where}里处理）` : undefined
  }

  /** 设置页：每个子仓库的情况 */
  async view(): Promise<SubReposView> {
    const list = this.list()
    const [found, s, dirs] = await Promise.all([this.scan(), this.state(), this.d.checkDirs(list)])
    // 还没查过的马上补查；还没转换过的（刚打开项目）等转换时一起查
    const pending = list.map((r) => r.path).filter((p) => s === undefined || s.pending[p] !== undefined)
    if (s !== undefined && pending.length > 0) void this.runChecks(pending, true).catch((e: unknown) => console.error('[子仓库] 检查远端失败：', e))
    const repos = await Promise.all(
      list.map(async (r): Promise<SubRepoStatus> => {
        if (await subRepoGone(this.d.git, this.root, r.path)) return { path: r.path, gone: true, problems: [] }
        const own = dirs.find((x) => x.path === r.path) ?? { problems: [] }
        const branch = await this.current(r, s)
        return { ...own, path: r.path, gone: false, ...(this.checking.has(r.path) || pending.includes(r.path) ? { checking: true as const } : {}), ...(branch ? { branch } : {}), ...(r.branch !== undefined ? { legacy: await this.legacy(r, r.branch) } : {}) }
      })
    )
    return { repos, added: newSubRepos(found, list) }
  }

  private async legacy(r: SubRepoConfig, branch: string): Promise<LegacyBranch> {
    const { git } = this.d
    const dir = this.dirOf(r.path)
    const { mainBranch } = this.d.cfg()
    const has = async (ref: string): Promise<boolean> => (await git(dir, ['rev-parse', '--verify', '--quiet', ref])).code === 0
    const from = `refs/heads/${branch}`
    const targetExists = await has(`refs/heads/${mainBranch}`)
    if (!(await has(from))) return { branch, targetExists, total: 0, commits: [], problem: `本地已经没有分支 ${branch}` }
    const head = `refs/remotes/${r.remote ?? 'origin'}/HEAD`
    const base = targetExists ? `refs/heads/${mainBranch}` : (await has(head)) ? head : undefined
    const range = base === undefined ? from : `${base}..${from}`
    const count = await git(dir, ['rev-list', '--count', range])
    const log = await git(dir, ['log', `-n${COMMITS_SHOWN}`, '--format=%h %s', range])
    if (count.code !== 0 || log.code !== 0) return { branch, targetExists, total: 0, commits: [], problem: `查不了 ${branch} 上的提交：${gitReason(count.stderr || log.stderr)}` }
    return { branch, targetExists, total: Number(count.stdout.trim()), commits: commitLines(log.stdout), ...(base === undefined ? {} : { comparedTo: targetExists ? mainBranch : '远端默认分支' }) }
  }

  /** 以前单独填的工作分支：create = 从它建出同名分支；否则直接改用同名分支。原分支不改名、不删除。 */
  async decideLegacy(path: string, create: boolean): Promise<void> {
    const repo = this.list().find((r) => r.path === path)
    if (repo?.branch === undefined) throw new Error(`${path} 没有等待决定的工作分支`)
    const { mainBranch } = this.d.cfg()
    if (create) {
      const s = await this.state()
      const seen = s?.checks[path]
      if (s?.pending[path] || !seen || seen.state === 'unreachable' || seen.state === 'choose-remote') throw new Error(`还不知道远端有没有 ${mainBranch}，先重试检查，免得建出和远端重复的分支`)
      // 分支已经存在时 git 自己会拒绝
      const r = await this.d.git(this.dirOf(path), ['branch', '--no-track', mainBranch, `refs/heads/${repo.branch}`])
      if (r.code !== 0) throw new Error(`没有建出 ${mainBranch}：${gitReason(r.stderr)}`)
    }
    await this.d.save((list) => list.map((r) => {
      if (r.path !== path) return r
      const decided = { ...r }
      delete decided.branch
      return decided
    }))
    void this.d.sync({ reportFilled: false })
  }

  /** 重新检查一个子仓库；可以改用别的远端，或按上次拉取的结果继续。 */
  async retry(path: string, o: { remote?: string; lastFetch?: boolean }): Promise<void> {
    if (o.remote !== undefined) await this.d.save((list) => normalizeSubRepos(list.map((r) => (r.path === path ? { ...r, remote: o.remote } : r)), '') ?? [])
    const repo = this.list().find((r) => r.path === path)
    if (!repo) throw new Error(`${path} 不在子仓库列表里`)
    await this.checkOne(repo, o.lastFetch === true)
    void this.d.sync({ reportFilled: false })
  }

  /** 重新扫描：多了的直接加进列表并检查远端；少了的只列出来，等用户确认。 */
  async rescan(): Promise<SubRepoRescan> {
    const found = await this.scan()
    const added = newSubRepos(found, this.list())
    if (!sameSubRepos(withFound(this.list(), found), this.list())) {
      await this.update((s) => {
        for (const p of added) s.pending[p] = {}
      })
      await this.d.save((list) => withFound(list, found))
      await this.runChecks(added, false)
      void this.d.sync({ reportFilled: true })
    }
    const gone = await this.goneOf(this.list())
    return { added, gone: gone.length > 0 ? await this.describeGone(gone) : [] }
  }

  private async describeGone(paths: readonly string[]): Promise<GoneSubRepo[]> {
    const { git } = this.d
    const [dirs, tasks] = await Promise.all([this.d.dirs(), this.d.tasks()])
    const open = tasks.filter((t) => !isTaskClosed(t))
    return Promise.all(
      paths.map(async (path): Promise<GoneSubRepo> => {
        const hit = new Set(open.filter((t) => t.subRepoChanges?.some((c) => c.path === path)).map((t) => t.id))
        const at: string[] = []
        const unknown: string[] = []
        for (const { name, dir, session } of dirs) {
          const own = join(dir, path)
          if (!(await lstat(own).then(() => true, () => false))) continue
          at.push(name)
          if (await subRepoGone(git, dir, path)) continue // 只剩普通文件
          const refs = await git(own, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
          const dirty = await git(own, ['status', '--porcelain'])
          if (refs.code !== 0 || dirty.code !== 0) {
            unknown.push(name)
            continue
          }
          const branches = new Set(commitLines(refs.stdout))
          for (const t of open) {
            if (t.branch !== undefined && branches.has(t.branch)) {
              const work = this.d.cfg().mainBranch
              const extra = branches.has(work) ? await git(own, ['rev-list', '--count', `refs/heads/${work}..refs/heads/${t.branch}`]) : undefined
              if (extra?.stdout.trim() !== '0') hit.add(t.id)
            }
            if (session !== undefined && t.assignee === session && t.status === 'in_progress' && dirty.stdout.trim() !== '') hit.add(t.id)
          }
        }
        return { path, tasks: open.filter((t) => hit.has(t.id)).map((t) => ({ id: t.id, title: t.title })), dirs: at, unknown: unknown.length > 0 ? [`${unknown.join('、')} 里的它读不了（仓库目录里的本体不在了，或 .git 损坏），没法确认有没有任务改过`] : [] }
      })
    )
  }

  /** 用户确认后移出列表：只动列表，不删任何文件。又出现了的不移。 */
  async removeGone(paths: readonly string[]): Promise<void> {
    const gone = await this.goneOf(this.list().filter((r) => paths.includes(r.path)))
    const back = paths.filter((p) => !gone.includes(p))
    if (back.length > 0) throw new Error(`${back.join('、')} 还在仓库目录里，没有移出`)
    await this.d.save((list) => list.filter((r) => !gone.includes(r.path)))
    await this.update((s) => {
      for (const p of gone) {
        delete s.pending[p]
        delete s.checks[p]
      }
      delete s.told
    })
    await this.notice(`已从子仓库列表里移出：${gone.map((p) => `\`${p}\``).join('、')}。各目录里留下的文件没有删除。`)
  }

  /** 设置里改了列表：核对后返回新列表，以及保存后要检查远端的路径。不合法抛错。 */
  async planEdit(raw: unknown): Promise<{ list: SubRepoConfig[]; recheck: string[] }> {
    const cfg = this.d.cfg()
    const next = normalizeSubRepos(raw, cfg.mainBranch)
    const { list, fresh } = applySubRepoEdit(cfg.subRepos, next, await this.scan(), await this.goneOf(this.list().filter((r) => !next?.some((n) => n.path === r.path))))
    for (const p of fresh) {
      const c = await checkSubRepoAdd(this.d.git, { root: this.root, worktreeRoot: cfg.worktreeRoot }, p, list.filter((r) => r.path !== p).map((r) => r.path))
      if (!c.ok) throw new Error(`不能添加子仓库：${c.reason}`)
    }
    const recheck = list.filter((r) => {
      const old = cfg.subRepos?.find((x) => x.path === r.path)
      return !old || old.remote !== r.remote
    })
    return { list, recheck: recheck.map((r) => r.path) }
  }

  /** planEdit 的结果存好以后调用 */
  async edited(recheck: readonly string[]): Promise<void> {
    if (recheck.length > 0) {
      await this.update((s) => {
        for (const p of recheck) s.pending[p] = {}
      })
      await this.runChecks(recheck, true)
    }
    await this.d.sync({ reportFilled: true })
  }
}
