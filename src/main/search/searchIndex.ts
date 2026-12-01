import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SearchDoc, SearchHit, SearchResult, SearchTab, RecentEntry } from '../../shared/search'
import { pushRecent, resolveRecent, searchDocs } from '../../shared/search'
import type { Discussion, Phase, ProjectConfig, Scheduler, SessionRuntime, Task } from '../../shared/types'
import type { MonitorView } from '../../shared/monitor'
import { labelOfSessionName } from '../../shared/workerIdentity'
import { writeFileAtomic } from '../store/atomicFile'
import { agentDoc, artifactDoc, type ArtifactSearchSource, discussionDoc, monitorDoc, phaseDoc, schedulerDoc, taskDoc } from './searchDocs'

/**
 * ⌘P 全局搜索的项目索引（TK-320 / D-59）：看板 / scheduler / Monitor 的文档缓存在内存里，项目事件流有新事件时标脏，
 * 下次查询再重建（同一时刻只重建一次）；会话（agent）状态变化频繁且来自内存，每次查询现算。
 * 最近访问存在项目数据目录的 `search-recent.json`，按项目、跨窗口共享。
 */

/** 索引需要的项目数据来源（ProjectContext 的子集，便于测试注入）。 */
export interface SearchSource {
  dir: string
  cfg: Pick<ProjectConfig, 'sessions'>
  sessionNames: Readonly<Record<string, string>>
  listTasks(): Promise<Task[]>
  listDiscussions(): Promise<Discussion[]>
  listPhases(): Promise<Phase[]>
  listSchedulers(): Promise<Scheduler[]>
  listMonitors(): Promise<MonitorView[]>
  monitorInstructions(name: string): Promise<string | undefined>
  sessions(): SessionRuntime[]
  /** Artifact 文档（项目没配置 Artifact 目录时为空） */
  listArtifacts(): Promise<ArtifactSearchSource[]>
  /** 订阅项目事件（任何变化都会触发） */
  onChange(fn: () => void): void
}

/** 兜底：没有事件（如直接改了文件）时，索引最多这么久重建一次 */
const MAX_AGE_MS = 30_000
export const RECENT_FILE = 'search-recent.json'

export class ProjectSearchIndex {
  private docs: SearchDoc[] = []
  private builtAt = -Infinity
  private dirty = true
  private building: Promise<void> | undefined
  private recent: RecentEntry[] | undefined
  private recentChain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly src: SearchSource,
    private readonly now: () => number = Date.now
  ) {
    src.onChange(() => {
      this.dirty = true
    })
  }

  private async rebuild(): Promise<void> {
    this.dirty = false
    const { src } = this
    const label = (name: string): string => labelOfSessionName(name, src.cfg.sessions, src.sessionNames)
    const [tasks, discussions, phases, schedulers, monitors] = await Promise.all([src.listTasks(), src.listDiscussions(), src.listPhases(), src.listSchedulers(), src.listMonitors()])
    const monitorDocs = await Promise.all(monitors.map(async (m) => monitorDoc(m, await src.monitorInstructions(m.name).catch(() => undefined))))
    this.docs = [...tasks.map((t) => taskDoc(t, label)), ...discussions.map(discussionDoc), ...monitorDocs, ...schedulers.map(schedulerDoc), ...phases.map(phaseDoc)]
    this.builtAt = this.now()
  }

  /** 全部文档：看板部分按需重建，agent 现算。 */
  async allDocs(): Promise<SearchDoc[]> {
    if (this.dirty || this.now() - this.builtAt > MAX_AGE_MS) {
      this.building ??= this.rebuild().finally(() => {
        this.building = undefined
      })
      await this.building
      // 重建期间又有新事件：本次先用刚建好的，下次查询再重建
    }
    const runtimes = new Map(this.src.sessions().map((r) => [r.name, r]))
    const agents = this.src.cfg.sessions
      .filter((sc) => sc.kind !== 'monitor')
      .flatMap((sc) => {
        const name = this.src.sessionNames[sc.role]
        return name ? [agentDoc(sc, name, runtimes.get(name))] : []
      })
    // 文档的改动不经项目事件流（文件监听另有推送），每次查询现取（扫描有缓存）
    const artifacts = await this.src.listArtifacts().catch(() => [])
    return [...this.docs, ...agents, ...artifacts.map(artifactDoc)]
  }

  async search(query: string, tab: SearchTab): Promise<SearchResult> {
    return searchDocs(await this.allDocs(), query, tab)
  }

  private async loadRecent(): Promise<RecentEntry[]> {
    if (this.recent) return this.recent
    try {
      const raw: unknown = JSON.parse(await readFile(join(this.src.dir, RECENT_FILE), 'utf8'))
      const list = Array.isArray(raw) ? raw : []
      this.recent = list.filter((e): e is RecentEntry => typeof e === 'object' && e !== null && typeof (e as RecentEntry).ref === 'string' && typeof (e as RecentEntry).at === 'string')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[搜索] 读取最近访问失败：', err instanceof Error ? err.message : String(err))
      this.recent = []
    }
    return this.recent
  }

  /** 最近访问（解析成命中项，已不存在的对象跳过）。 */
  async recentHits(): Promise<SearchHit[]> {
    const [list, docs] = await Promise.all([this.loadRecent(), this.allDocs()])
    return resolveRecent(list, docs)
  }

  /** 记录一次访问（打开详情 / 终端 / 设置）；串行写盘。 */
  recordRecent(ref: string): Promise<void> {
    const run = this.recentChain.then(async () => {
      const next = pushRecent(await this.loadRecent(), ref, new Date(this.now()).toISOString())
      this.recent = next
      await writeFileAtomic(join(this.src.dir, RECENT_FILE), `${JSON.stringify(next, null, 2)}\n`)
    })
    this.recentChain = run.catch(() => undefined)
    return run
  }
}
