import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isWorker, MERGE_DIR_NAME } from '../../shared/roles'
import type { ProjectConfig, SessionConfig, Task } from '../../shared/types'
import { subRepoBranch, type SubRepoChange, type SubRepoChangeView, type SubRepoConfig } from '../../shared/subRepos'
import type { DirGate } from '../git/dirGate'
import type { GitResultFn } from '../git/integrationDir'
import { BACKUP_DIR, convertClone, resumeCloneSwaps } from '../git/subRepoClone'
import { checkSubRepoChanges, collectSubRepoChanges, mounted, registrationCheck, sharedRepo, type RegistrationCheck, type SubRepoPlaces } from '../git/subRepoMerge'
import { fillSessionSubRepos, MOUNTS_FILE, syncSubRepoMounts, type MountRecord, type SyncResult } from '../git/subRepoMounts'
import { startPoint } from '../git/subRepoStart'
import { releaseTaskBranch, tidySubRepos, tidyText, type KnownDir } from '../git/subRepoTidy'
import type { NewEvent } from '../store/eventLog'
import { writeFileAtomic } from '../store/atomicFile'

export interface SubRepoServiceDeps {
  cfg: () => ProjectConfig
  /** 项目数据目录 */
  dir: string
  git: GitResultFn
  /** 主工作目录 */
  mainDir: () => Promise<string>
  /** 会话的工作目录 */
  sessionDir: (s: SessionConfig) => Promise<string>
  /** 会话名 → 会话配置 */
  sessionOf: (name: string) => SessionConfig | undefined
  /** 会话正在工作：不替它切分支、不换它目录里的仓库 */
  busy?: (s: SessionConfig) => boolean
  /** app 合并用的目录（没有就不处理） */
  mergeDir?: () => Promise<string | undefined>
  /** app 正在合并 */
  merging?: () => boolean
  /** 改了这个子仓库的任务现在不能合并的原因（等用户决定、工作分支有问题） */
  blocked?: (path: string) => Promise<string | undefined>
  /** 和会话目录的新建、初始化错开 */
  gate: DirGate
  /** 项目还开着（等目录空出来再补时用） */
  active?: () => boolean
  /** 和初始化脚本、快进、文档写入共用的主工作目录锁 */
  lock: <T>(fn: () => Promise<T>) => Promise<T>
  appendEvent: (e: NewEvent) => Promise<unknown>
  appActor: string
  log?: (m: string) => void
}

const TAKEN_OVER = '有子仓库的项目由 app 合并，会把几个仓库一起合入；不用自己合并子仓库，也不用登记'

/** 多仓库项目（docs/requirements/multi-repo.md）：请求合并时记录改动、登记「已合并」前核对、补齐各目录。列表本身由 SubRepoRegistry 管。 */
export class SubRepoService {
  private syncing: Promise<void> = Promise.resolve()
  /** 正在新建 / 初始化而跳过的目录 → 空出来后要不要说明补了哪些 */
  private readonly waiting = new Map<string, boolean>()

  constructor(private readonly d: SubRepoServiceDeps) {}

  private async sessionDirs(): Promise<Array<{ role: string; name: string; dir: string }>> {
    const own = this.d.cfg().sessions.filter((s) => s.cwd === 'worktree')
    return Promise.all(own.map(async (s) => ({ role: s.role, name: s.displayName ?? s.role, dir: await this.d.sessionDir(s) })))
  }

  /** 能找到子仓库的各个目录（初始化脚本执行前补建时也用） */
  async places(): Promise<SubRepoPlaces> {
    const [main, sessions] = await Promise.all([this.d.mainDir(), this.sessionDirs()])
    const repo = this.d.cfg().repoPath
    return { base: main === repo ? [main] : [main, repo], sessions: sessions.map((s) => s.dir) }
  }

  /** 会话目录之外、同样要补齐的合并目录 */
  private async mergeDirs(): Promise<KnownDir[]> {
    const dir = await this.d.mergeDir?.().catch(() => undefined)
    const own = await this.sessionDirs()
    return dir === undefined || own.some((s) => s.dir === dir) ? [] : [{ name: '合并目录', dir }]
  }

  /** app 开始合并前：合并目录里缺的补上，检出着工作分支的切开；返回没做成的（路径 → 原因）。 */
  async fillMergeDir(dir: string): Promise<Record<string, string>> {
    const { subRepos, mainBranch } = this.d.cfg()
    return (await this.d.gate.run(dir, async () => fillSessionSubRepos(this.d.git, { root: dir, all: subRepos ?? [], mainBranch, places: await this.places(), busy: false }))).problems
  }

  /** 负责人目录里是独立克隆、又有这个分支的子仓库 */
  async clonesWith(t: Pick<Task, 'assignee' | 'lastAssignee'>, branch: string): Promise<string[]> {
    const name = t.assignee ?? t.lastAssignee
    const s = name === undefined ? undefined : this.d.sessionOf(name)
    if (s?.cwd !== 'worktree') return []
    const root = await this.d.sessionDir(s)
    const out: string[] = []
    for (const r of this.d.cfg().subRepos ?? []) if (await this.cloneHas(root, r.path, branch)) out.push(r.path)
    return out
  }

  /**
   * worker 接受任务后整理它的会话目录：任务分支还占在别的目录里的先切开，再把子仓库切到任务分支或更新到起点。
   * 返回要告诉 worker 的话；没有子仓库、或不在自己的会话目录里工作的返回空。不抛错。
   */
  async prepareClaim(t: Pick<Task, 'branch' | 'lastAssignee'>, session: string): Promise<string> {
    const { subRepos, mainBranch } = this.d.cfg()
    const s = this.d.sessionOf(session)
    if (!subRepos?.length || t.branch === undefined || s?.cwd !== 'worktree') return ''
    const taskBranch = t.branch
    try {
      const root = await this.d.sessionDir(s)
      if (this.d.gate.busy(root)) return '\n\n子仓库：你的目录正在初始化，app 没有整理其中的子仓库。初始化结束后再调一次 task_claim。'
      const [places, sessions, merge] = await Promise.all([this.places(), this.sessionDirs(), this.mergeDirs()])
      // 先放开别处的，再占用自己的目录：两个会话同时接受任务时不会互相等
      const held = await releaseTaskBranch(this.d.git, this.d.gate, { mine: root, dirs: [...sessions, ...merge], places, all: subRepos, taskBranch })
      const list = await this.d.gate.run(root, () => tidySubRepos(this.d.git, { root, all: subRepos, mainBranch, places, taskBranch }))
      const before = t.lastAssignee === undefined || t.lastAssignee === session ? undefined : this.d.sessionOf(t.lastAssignee)
      const old = before?.cwd === 'worktree' ? { name: before.displayName ?? before.role, dir: await this.d.sessionDir(before) } : undefined
      for (const r of list) {
        const extra = held[r.path] ?? (old && (await this.cloneHas(old.dir, r.path, taskBranch)) ? `上一任 ${old.name} 的目录里是独立克隆，里面有这个任务的分支，它的提交这里看不到。请用户在项目设置的「子仓库」里把它换成 worktree` : undefined)
        if (extra !== undefined) r.note = r.note === undefined ? extra : `${extra}；${r.note}`
      }
      return tidyText(list, taskBranch)
    } catch (e) {
      return `\n\n子仓库：这次没有整理成（${e instanceof Error ? e.message : String(e)}），改之前先自己确认停在哪个提交。`
    }
  }

  private async cloneHas(root: string, path: string, branch: string): Promise<boolean> {
    const m = await mounted(this.d.git, root, path)
    return !('problem' in m) && m.own && (await this.d.git(m.dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0
  }

  /** 哪些会话目录里的它是独立克隆，可以换成 worktree */
  private async clonesOf(path: string, places: SubRepoPlaces, sessions: ReadonlyArray<{ role: string; name: string; dir: string }>): Promise<Array<{ role: string; name: string }>> {
    const source = await sharedRepo(this.d.git, places.base, places.sessions, path)
    if (source === undefined) return []
    const out: Array<{ role: string; name: string }> = []
    for (const s of sessions) {
      const m = await mounted(this.d.git, s.dir, path)
      if (!('problem' in m) && m.own && m.dir !== source) out.push({ role: s.role, name: s.name })
    }
    return out
  }

  /** 用户确认后，把一个会话目录里的独立克隆换成 worktree。做不了抛错，原样不动。 */
  async convertClone(path: string, role: string): Promise<void> {
    const { subRepos, mainBranch, worktreeRoot } = this.d.cfg()
    const repo = subRepos?.find((r) => r.path === path)
    const s = this.d.cfg().sessions.find((x) => x.role === role && x.cwd === 'worktree')
    const merge = role === MERGE_DIR_NAME && !s ? (await this.mergeDirs())[0] : undefined
    const at = s ? { name: s.displayName ?? s.role, dir: await this.d.sessionDir(s) } : merge
    if (!repo || !at) throw new Error('找不到这个子仓库或会话目录，请重新打开设置')
    const { name, dir: root } = at
    if (merge && this.d.merging?.()) throw new Error('app 正在合并，等它做完再换')
    if (s && this.d.busy?.(s)) throw new Error(`${name} 正在工作，等它空闲后再换`)
    if (this.d.gate.busy(root)) throw new Error(`${name} 的目录正在初始化或补建，稍后再试`)
    const places = await this.places()
    const source = await sharedRepo(this.d.git, places.base, places.sessions, path)
    if (source === undefined) throw new Error('仓库目录里没有它，换不了')
    const r = await this.d.gate.run(root, () => convertClone({ git: this.d.git, dataDir: this.d.dir, root, repo, all: subRepos ?? [], mainBranch, source, backupRoot: join(worktreeRoot, BACKUP_DIR), role, now: Date.now }))
    const kept = r.saved.length > 0 ? `\n本体里没有同名分支可用的提交，保留在：${r.saved.map((b) => `\`${b}\``).join('、')}。` : ''
    await this.d.appendEvent({ actor: this.d.appActor, kind: 'notice', level: 'info', text: `已把 ${name} 目录里的子仓库 \`${path}\` 从独立克隆换成 worktree，工作区的文件没有变。${kept}\n换下来的 .git 留在 ${r.backup}，确认没问题后可以删掉。` })
    void this.syncMounts()
  }

  /** 打开项目时：接着处理上次换到一半的独立克隆。不抛错。 */
  async open(): Promise<void> {
    try {
      const text = await resumeCloneSwaps(this.d.git, this.d.dir)
      if (text !== undefined) await this.d.appendEvent({ actor: this.d.appActor, kind: 'notice', level: 'warn', text })
    } catch (e) {
      await this.d.appendEvent({ actor: this.d.appActor, kind: 'notice', level: 'warn', text: `上次把独立克隆换成 worktree 时中途退出，现在恢复不了：${e instanceof Error ? e.message : String(e)}。经过记在 ${join(this.d.dir, 'sub-repo-swap.json')}，下次打开项目会再试。` })
    }
  }

  /** 各 worker 的会话目录里缺不缺、能不能补，哪些会话目录里是独立克隆（只读）。 */
  async checkDirs(all: readonly SubRepoConfig[]): Promise<Array<RegistrationCheck & { path: string }>> {
    const { mainBranch } = this.d.cfg()
    // 请求合并只由 worker 发出，缺仓库的只关心 worker 目录（architect、reviewer 的目录不影响）
    const workerSessions = this.d.cfg().sessions.filter((s) => s.cwd === 'worktree' && isWorker(s))
    const [places, sessions, workers] = await Promise.all([this.places(), this.sessionDirs(), Promise.all(workerSessions.map(async (s) => ({ role: s.displayName ?? s.role, dir: await this.d.sessionDir(s) })))])
    const merge = (await this.mergeDirs()).map((m) => ({ ...m, role: MERGE_DIR_NAME }))
    const out: Array<RegistrationCheck & { path: string }> = []
    for (const r of all) {
      const clones = await this.clonesOf(r.path, places, [...sessions, ...merge])
      out.push({ path: r.path, ...(await registrationCheck(this.d.git, places, workers, r, mainBranch, all)), ...(clones.length > 0 ? { clones } : {}) })
    }
    return out
  }

  /**
   * 请求合并时：查负责人目录里每个子仓库，返回要记进任务的改动；有问题抛错。
   * 没有子仓库返回 undefined（任务上不记这一项）。
   */
  async collect(t: Pick<Task, 'branch' | 'assignee' | 'parentId' | 'main'>, caller: string): Promise<SubRepoChange[] | undefined> {
    const { subRepos, mainBranch } = this.d.cfg()
    if (!subRepos?.length) return undefined
    const s = this.d.sessionOf(t.assignee ?? caller)
    if (!s) throw new Error(`查不了子仓库的改动：找不到负责人 ${t.assignee ?? caller} 的工作目录`)
    const changes = await collectSubRepoChanges(this.d.git, { root: await this.d.sessionDir(s), places: await this.places(), repos: subRepos, mainBranch, ...(t.branch ? { taskBranch: t.branch } : {}), ...(this.d.blocked ? { blocked: this.d.blocked } : {}) })
    if (changes.length > 0 && (t.parentId !== undefined || t.main)) throw new Error(`改了子仓库 ${changes.map((c) => c.path).join('、')}：父任务和子任务只支持主仓库。把这部分改动挪到不属于父任务的普通任务里做，再把子仓库里的任务分支退回起点`)
    return changes
  }

  /** 请求合并后工作分支变过的（以前单独填的改用同名分支），以现在的为准 */
  private current(changes: readonly SubRepoChange[]): SubRepoChange[] {
    const { subRepos, mainBranch } = this.d.cfg()
    return changes.map((c) => {
      const r = subRepos?.find((x) => x.path === c.path)
      return r ? { ...c, branch: subRepoBranch(r, mainBranch) } : c
    })
  }

  /** 切换到 app 合并时，reviewer 登记手上最后一个的结果之前核对；不能登记时返回原因。app 自己合并的不经过这里。 */
  async gate(t: Pick<Task, 'id' | 'subRepoChanges'>): Promise<string | undefined> {
    const changes = t.subRepoChanges
    // 请求合并之后才有的问题也拦下
    for (const c of changes ?? []) {
      const why = await this.d.blocked?.(c.path)
      if (why !== undefined) return `${t.id} 改了子仓库 \`${c.path}\`，现在不能合并：${why}`
    }
    if (changes === undefined) {
      if (!this.d.cfg().subRepos?.length) return undefined
      return `${t.id} 请求合并时项目的子仓库列表还是空的，app 没有记录它改了哪些子仓库，不能登记「已合并」。${TAKEN_OVER}`
    }
    if (changes.length === 0) return undefined
    const bad = (await checkSubRepoChanges(this.d.git, await this.places(), this.current(changes))).filter((c) => c.state !== 'merged')
    if (bad.length === 0) return undefined
    const list = bad.map((c) => `- \`${c.path}\`：提交 ${c.commit.slice(0, 7)} ${c.detail ?? '还没合入'}（应合入 \`${c.branch}\`）`)
    return `${t.id} 还有子仓库没合入，不能登记「已合并」；任务仍是待合并，主仓库没有改动：\n${list.join('\n')}\n${TAKEN_OVER}`
  }

  /** 任务详情：改过的仓库与各自是否已合入 */
  async view(t: Pick<Task, 'status' | 'subRepoChanges' | 'subRepoWaiver'>): Promise<SubRepoChangeView[]> {
    const changes = t.subRepoChanges ?? []
    if (changes.length === 0) return []
    // 登记时已经核对过（旧任务可能是 reviewer 放行的），不随仓库以后的变化改变
    if (t.status === 'merged' || t.status === 'released') return changes.map((c) => ({ ...c, state: t.subRepoWaiver !== undefined ? 'waived' : 'merged' }))
    return checkSubRepoChanges(this.d.git, await this.places(), this.current(changes))
  }

  /** 各子仓库的一个可查目录（主工作目录里没挂上的也找得到）与起点（没有起点时给工作分支名）；找不到子仓库的本体的没有 dir（查不了）。 */
  async repoDirs(): Promise<Array<{ path: string; dir?: string; branch: string }>> {
    const { subRepos, mainBranch } = this.d.cfg()
    if (!subRepos?.length) return []
    const places = await this.places()
    const out: Array<{ path: string; dir?: string; branch: string }> = []
    for (const r of subRepos) {
      const dir = await sharedRepo(this.d.git, places.base, places.sessions, r.path)
      const start = dir === undefined ? undefined : await startPoint(this.d.git, dir, r, mainBranch)
      out.push({ path: r.path, ...(dir ? { dir } : {}), branch: start && !('problem' in start) ? start.name : subRepoBranch(r, mainBranch) })
    }
    return out
  }

  /**
   * 主工作目录、各会话目录和合并目录里缺的子仓库补上，主工作目录里 app 挂的更新到起点。
   * 失败只提示，不抛错。reportFilled（列表刚变过）：连补了哪些也说明。
   */
  syncMounts(o: { reportFilled?: boolean } = {}): Promise<void> {
    this.syncing = this.syncing.then(() => this.sync(o.reportFilled === true)).catch((e: unknown) => this.d.log?.(`[子仓库] 同步失败：${e instanceof Error ? e.message : String(e)}`))
    return this.syncing
  }

  private async sync(reportFilled: boolean): Promise<void> {
    if (!this.d.cfg().subRepos?.length) return
    const file = join(this.d.dir, MOUNTS_FILE)
    const saved = await readFile(file, 'utf8').then((t) => JSON.parse(t) as { mounts?: MountRecord[]; told?: Record<string, string> }, () => ({}) as { mounts?: MountRecord[]; told?: Record<string, string> })
    const save = (mounts: readonly MountRecord[], told: Record<string, string>): Promise<void> => writeFileAtomic(file, `${JSON.stringify({ mounts, told }, null, 2)}\n`)
    let mounts = saved.mounts ?? []
    /** 目录名 → 这次补了哪些 */
    const filled: Array<{ where: string; paths: string[] }> = []
    const problems: Array<{ key: string; text: string }> = []
    const collect = (where: string, key: (path: string) => string, label: (path: string) => string, r: SyncResult): void => {
      mounts = [...mounts.filter((m) => !r.mounts.some((n) => n.dir === m.dir)), ...r.mounts]
      if (r.added.length > 0) filled.push({ where, paths: r.added })
      for (const [path, problem] of Object.entries(r.problems)) problems.push({ key: key(path), text: `${label(path)}：${problem}` })
    }

    /** 查过了的范围：只有它们原先记下的问题才能清掉 */
    const checked = new Set<string>()
    const sessions = [
      ...this.d.cfg().sessions.filter((x) => x.cwd === 'worktree').map((s) => ({ role: s.role, name: s.displayName ?? s.role, dirOf: () => this.d.sessionDir(s), busy: () => this.d.busy?.(s) === true })),
      ...(await this.mergeDirs()).map((m) => ({ role: MERGE_DIR_NAME, name: m.name, dirOf: async () => m.dir, busy: () => false }))
    ]

    // 会话目录只补缺的，不用等主工作目录的锁
    for (const s of sessions) {
      const { name } = s
      try {
        const dir = await s.dirOf()
        // 正在新建或初始化：现在补会让脚本自己的挂载失败，结束后再来
        if (this.d.gate.busy(dir)) {
          this.later(dir, reportFilled)
          continue
        }
        const r = await this.d.gate.run(dir, async () => {
          const { subRepos, mainBranch } = this.d.cfg()
          return fillSessionSubRepos(this.d.git, { root: dir, all: subRepos ?? [], mainBranch, places: await this.places(), busy: s.busy() })
        })
        checked.add(s.role)
        collect(name, (p) => `${s.role}:${p}`, (p) => `${name} 目录里的子仓库 \`${p}\``, r)
        if (r.added.length > 0) await save(mounts, saved.told ?? {})
      } catch (e) {
        problems.push({ key: `${s.role}:`, text: `${name} 目录的子仓库这次没有补建：${e instanceof Error ? e.message : String(e)}` })
      }
    }

    try {
      await this.d.lock(async () => {
        const { subRepos, mainBranch } = this.d.cfg()
        const main = await this.d.mainDir()
        if (!subRepos?.length || !(await stat(main).then((s) => s.isDirectory(), () => false))) return
        const r = await syncSubRepoMounts(this.d.git, { main, all: subRepos, mainBranch, places: await this.places() })
        checked.add('')
        collect('主工作目录', (p) => p, (p) => `主工作目录里的子仓库 \`${p}\``, r)
        // 在锁里就记下：中途退出也知道挂过哪些
        await save(mounts, saved.told ?? {})
      })
    } catch (e) {
      problems.push({ key: '', text: `主工作目录的子仓库这次没有同步：${e instanceof Error ? e.message : String(e)}` })
    }

    await this.report(reportFilled ? filled : [], problems.filter((p) => saved.told?.[p.key] !== p.text))
    // 这次没查成的范围，原先说过的问题留着，下次查到一样的不重复说
    const scope = (key: string): string => sessions.find((s) => key.startsWith(`${s.role}:`))?.role ?? ''
    const kept = Object.entries(saved.told ?? {}).filter(([key]) => !checked.has(scope(key)))
    const told = { ...Object.fromEntries(kept), ...Object.fromEntries(problems.map((p) => [p.key, p.text])) }
    if (mounts.length > 0 || Object.keys(told).length > 0 || saved.told) await save(mounts, told)
  }

  /** 目录空出来后再补一次；同一目录只排一次 */
  private later(dir: string, reportFilled: boolean): void {
    const queued = this.waiting.get(dir)
    this.waiting.set(dir, reportFilled || queued === true)
    if (queued !== undefined) return
    this.d.gate.whenFree(dir, () => {
      const report = this.waiting.get(dir) === true
      this.waiting.delete(dir)
      if (this.d.active?.() !== false) void this.syncMounts({ reportFilled: report })
    })
  }

  /** 在主入口说明一次：补了哪些、哪些没补成；都没有时不说。 */
  private async report(filled: ReadonlyArray<{ where: string; paths: string[] }>, problems: ReadonlyArray<{ text: string }>): Promise<void> {
    if (filled.length === 0 && problems.length === 0) return
    const lines: string[] = []
    if (filled.length > 0) {
      lines.push('已补建缺的子仓库（停在起点的最新提交）：', ...filled.map((f) => `- ${f.where}：${f.paths.map((p) => `\`${p}\``).join('、')}`), '补建的仓库没有安装依赖，需要时重跑 worktree 初始化脚本。')
      if (problems.length > 0) lines.push('', '这些没有处理成：')
    }
    lines.push(...(filled.length === 0 && problems.length === 1 ? [problems[0]?.text ?? ''] : problems.map((p) => `- ${p.text}`)))
    await this.d.appendEvent({ actor: this.d.appActor, kind: 'notice', level: problems.length > 0 ? 'warn' : 'info', text: lines.join('\n') })
  }
}
