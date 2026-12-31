import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isWorker } from '../../shared/roles'
import type { ProjectConfig, SessionConfig, Task } from '../../shared/types'
import { subRepoBranch, unregisteredSubRepos, type SubRepoCandidate, type SubRepoChange, type SubRepoChangeView, type SubRepoRegistrationCheck } from '../../shared/subRepos'
import type { DirGate } from '../git/dirGate'
import { findNestedRepos } from '../git/gitStatus'
import type { GitResultFn } from '../git/integrationDir'
import { checkSubRepoChanges, collectSubRepoChanges, registrationCheck, sharedRepo, type SubRepoPlaces } from '../git/subRepoMerge'
import { fillSessionSubRepos, MOUNTS_FILE, syncSubRepoMounts, type MountRecord, type SyncResult } from '../git/subRepoMounts'
import type { NewEvent } from '../store/eventLog'
import { writeFileAtomic } from '../store/atomicFile'

export interface SubRepoServiceDeps {
  cfg: () => ProjectConfig
  /** 项目数据目录：记下已经说明过的子仓库 */
  dir: string
  git: GitResultFn
  /** 主工作目录 */
  mainDir: () => Promise<string>
  /** 会话的工作目录 */
  sessionDir: (s: SessionConfig) => Promise<string>
  /** 会话名 → 会话配置 */
  sessionOf: (name: string) => SessionConfig | undefined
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

const NOTIFIED_FILE = 'sub-repos-notified.json'

/** 登记合并结果时核对的方式 */
export interface SubRepoGateOptions {
  /** reviewer 写明的放行理由 */
  waiver?: string
  /** app 自动合并（没有放行入口）：任务请求合并时还没有登记的不拦 */
  byApp?: boolean
}

/** 多仓库项目（docs/requirements/multi-repo.md）：扫描候选、请求合并时记录改动、登记「已合并」前核对。 */
export class SubRepoService {
  private syncing: Promise<void> = Promise.resolve()
  /** 正在新建 / 初始化而跳过的目录 → 空出来后要不要说明补了哪些 */
  private readonly waiting = new Map<string, boolean>()

  constructor(private readonly d: SubRepoServiceDeps) {}

  private async sessionDirs(): Promise<Array<{ role: string; name: string; dir: string }>> {
    const own = this.d.cfg().sessions.filter((s) => s.cwd === 'worktree')
    return Promise.all(own.map(async (s) => ({ role: s.role, name: s.displayName ?? s.role, dir: await this.d.sessionDir(s) })))
  }

  private async places(): Promise<SubRepoPlaces> {
    const [main, sessions] = await Promise.all([this.d.mainDir(), this.sessionDirs()])
    const repo = this.d.cfg().repoPath
    return { base: main === repo ? [main] : [main, repo], sessions: sessions.map((s) => s.dir) }
  }

  /** 主工作目录和各会话目录里找到的子仓库 */
  async scan(): Promise<SubRepoCandidate[]> {
    const dirs = [{ role: '主工作目录', dir: await this.d.mainDir() }, ...(await this.sessionDirs())]
    const found = new Map<string, string[]>()
    for (const { role, dir } of dirs) for (const rel of await findNestedRepos(dir)) found.set(rel, [...(found.get(rel) ?? []), role])
    return [...found].map(([path, foundIn]) => ({ path, foundIn })).sort((a, b) => (a.path < b.path ? -1 : 1))
  }

  /**
   * 登记前核对（TK-702）：按表单里当前的配置（含没保存的工作分支）逐个查，只读。
   * 没有问题的也返回（problems 为空），由界面决定显示。
   */
  async registrationChecks(repos: readonly { path: string; branch?: string }[]): Promise<SubRepoRegistrationCheck[]> {
    const { mainBranch } = this.d.cfg()
    // 请求合并只由 worker 发出，缺仓库的只关心 worker 目录（architect、reviewer 的目录不影响）
    const workerSessions = this.d.cfg().sessions.filter((s) => s.cwd === 'worktree' && isWorker(s))
    const [places, workers] = await Promise.all([this.places(), Promise.all(workerSessions.map(async (s) => ({ role: s.displayName ?? s.role, dir: await this.d.sessionDir(s) })))])
    const all = repos.map((r) => ({ path: r.path, ...(r.branch?.trim() ? { branch: r.branch.trim() } : {}) }))
    const out: SubRepoRegistrationCheck[] = []
    for (const r of all) out.push({ path: r.path, ...(await registrationCheck(this.d.git, places, workers, r, mainBranch, all)) })
    return out
  }

  /**
   * 请求合并时：查负责人目录里每个已登记的子仓库，返回要记进任务的改动；有问题抛错。
   * 没有登记返回 undefined（任务上不记这一项）。
   */
  async collect(t: Pick<Task, 'branch' | 'assignee'>, caller: string): Promise<SubRepoChange[] | undefined> {
    const { subRepos, mainBranch } = this.d.cfg()
    if (!subRepos?.length) return undefined
    const s = this.d.sessionOf(t.assignee ?? caller)
    if (!s) throw new Error(`查不了子仓库的改动：找不到负责人 ${t.assignee ?? caller} 的工作目录`)
    return collectSubRepoChanges(this.d.git, { root: await this.d.sessionDir(s), places: await this.places(), repos: subRepos, mainBranch, ...(t.branch ? { taskBranch: t.branch } : {}) })
  }

  /** 登记后又改了工作分支的，以现在的设置为准 */
  private current(changes: readonly SubRepoChange[]): SubRepoChange[] {
    const { subRepos, mainBranch } = this.d.cfg()
    return changes.map((c) => {
      const r = subRepos?.find((x) => x.path === c.path)
      return r ? { ...c, branch: subRepoBranch(r, mainBranch) } : c
    })
  }

  /** 登记「已合并」之前核对；不能登记时返回原因。 */
  async gate(t: Pick<Task, 'id' | 'subRepoChanges'>, o: SubRepoGateOptions = {}): Promise<string | undefined> {
    if (o.waiver !== undefined) return undefined
    const changes = t.subRepoChanges
    if (changes === undefined) {
      if (o.byApp || !this.d.cfg().subRepos?.length) return undefined
      return `${t.id} 请求合并时项目还没有登记子仓库，app 没有记录它改了哪些子仓库，不能登记「已合并」。请确认它在各子仓库的改动都已合入，再用 merge_result 的 subRepoWaiver 写明理由放行`
    }
    if (changes.length === 0) return undefined
    const bad = (await checkSubRepoChanges(this.d.git, await this.places(), this.current(changes))).filter((c) => c.state !== 'merged')
    if (bad.length === 0) return undefined
    const list = bad.map((c) => `- \`${c.path}\`：提交 ${c.commit.slice(0, 7)} ${c.detail ?? '还没合入'}（应合入 \`${c.branch}\`）`)
    return `${t.id} 还有子仓库没合入，不能登记「已合并」；任务仍是待合并，主仓库没有改动：\n${list.join('\n')}\n先把它们合入各自的工作分支，再登记合并结果。如果是压缩提交等改变了提交号，确认内容已合入后用 merge_result 的 subRepoWaiver 写明理由放行`
  }

  /** 任务详情：改过的仓库与各自是否已合入 */
  async view(t: Pick<Task, 'status' | 'subRepoChanges' | 'subRepoWaiver'>): Promise<SubRepoChangeView[]> {
    const changes = t.subRepoChanges ?? []
    if (changes.length === 0) return []
    // 登记时已经核对或放行过，不随仓库以后的变化改变
    if (t.status === 'merged' || t.status === 'released') return changes.map((c) => ({ ...c, state: t.subRepoWaiver !== undefined ? 'waived' : 'merged' }))
    return checkSubRepoChanges(this.d.git, await this.places(), this.current(changes))
  }

  /** 各已登记子仓库的一个可查目录（主工作目录里没挂上的也找得到）与工作分支；找不到共用仓库的没有 dir（查不了）。 */
  async repoDirs(): Promise<Array<{ path: string; dir?: string; branch: string }>> {
    const { subRepos, mainBranch } = this.d.cfg()
    if (!subRepos?.length) return []
    const places = await this.places()
    const out: Array<{ path: string; dir?: string; branch: string }> = []
    for (const r of subRepos) {
      const dir = await sharedRepo(this.d.git, places.base, places.sessions, r.path)
      out.push({ path: r.path, ...(dir ? { dir } : {}), branch: subRepoBranch(r, mainBranch) })
    }
    return out
  }

  /**
   * 主工作目录和各会话目录里缺的子仓库补上，主工作目录里 app 挂的更新到工作分支最新（TK-667 / TK-706）。
   * 失败只提示，不抛错。reportFilled（保存登记后）：连补了哪些也说明。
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
      if (r.mounts.length > 0) filled.push({ where, paths: r.mounts.map((m) => m.path) })
      for (const [path, problem] of Object.entries(r.problems)) problems.push({ key: key(path), text: `${label(path)}：${problem}` })
    }

    /** 查过了的范围：只有它们原先记下的问题才能清掉 */
    const checked = new Set<string>()
    const sessions = this.d.cfg().sessions.filter((x) => x.cwd === 'worktree')

    // 会话目录只补缺的，不用等主工作目录的锁
    for (const s of sessions) {
      const name = s.displayName ?? s.role
      try {
        const dir = await this.d.sessionDir(s)
        // 正在新建或初始化：现在补会让脚本自己的挂载失败，结束后再来
        if (this.d.gate.busy(dir)) {
          this.later(dir, reportFilled)
          continue
        }
        const r = await this.d.gate.run(dir, async () => {
          const { subRepos, mainBranch } = this.d.cfg()
          return fillSessionSubRepos(this.d.git, { root: dir, all: subRepos ?? [], mainBranch, places: await this.places() })
        })
        checked.add(s.role)
        collect(name, (p) => `${s.role}:${p}`, (p) => `${name} 目录里的子仓库 \`${p}\``, r)
        if (r.mounts.length > 0) await save(mounts, saved.told ?? {})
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
      lines.push('已补建缺的子仓库（停在工作分支的最新提交）：', ...filled.map((f) => `- ${f.where}：${f.paths.map((p) => `\`${p}\``).join('、')}`), '补建的仓库没有安装依赖，需要时重跑 worktree 初始化脚本。')
      if (problems.length > 0) lines.push('', '这些没有处理成：')
    }
    lines.push(...(filled.length === 0 && problems.length === 1 ? [problems[0]?.text ?? ''] : problems.map((p) => `- ${p.text}`)))
    await this.d.appendEvent({ actor: this.d.appActor, kind: 'notice', level: problems.length > 0 ? 'warn' : 'info', text: lines.join('\n') })
  }

  private async notified(): Promise<string[]> {
    try {
      const v: unknown = JSON.parse(await readFile(join(this.d.dir, NOTIFIED_FILE), 'utf8'))
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
    } catch {
      return []
    }
  }

  /** 打开项目时：有没登记的子仓库就在主入口说明，每个子仓库只说一次。 */
  async announce(): Promise<void> {
    const found = await this.scan()
    const known = new Set(await this.notified())
    const { subRepos, appMerge } = this.d.cfg()
    const fresh = unregisteredSubRepos(found, subRepos).filter((c) => !known.has(c.path))
    // 登记过的也算说明过：以后取消登记不再提醒
    const all = [...new Set([...known, ...found.map((c) => c.path)])].sort()
    if (all.length === known.size) return
    await writeFileAtomic(join(this.d.dir, NOTIFIED_FILE), `${JSON.stringify(all)}\n`)
    if (fresh.length === 0) return
    const list = fresh.map((c) => `\`${c.path}\``).join('、')
    const how = appMerge
      ? '本项目打开了「app 自动合并」，它只合并主仓库；要登记子仓库需先关闭它。'
      : '在项目设置的「合并检查」里登记后，全部仓库都合入了，任务才会标为「已合并」；不登记则和现在一样，只看主仓库。'
    await this.d.appendEvent({ actor: this.d.appActor, kind: 'notice', level: 'info', text: `发现没有登记的子仓库：${list}。${how}这条说明只出现一次。` })
  }
}
