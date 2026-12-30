import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectConfig, SessionConfig, Task } from '../../shared/types'
import { subRepoBranch, unregisteredSubRepos, type SubRepoCandidate, type SubRepoChange, type SubRepoChangeView } from '../../shared/subRepos'
import { findNestedRepos } from '../git/gitStatus'
import type { GitResultFn } from '../git/integrationDir'
import { checkSubRepoChanges, collectSubRepoChanges, type SubRepoPlaces } from '../git/subRepoMerge'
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
  constructor(private readonly d: SubRepoServiceDeps) {}

  private async sessionDirs(): Promise<Array<{ role: string; dir: string }>> {
    const own = this.d.cfg().sessions.filter((s) => s.cwd === 'worktree')
    return Promise.all(own.map(async (s) => ({ role: s.role, dir: await this.d.sessionDir(s) })))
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
