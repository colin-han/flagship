import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ACTIVITY_ROLE, ACTIVITY_SESSION, COORDINATOR_COST_SLUG, JEV_EVAL_ROLE, JEV_EVAL_SESSION, JEV_TRIAGE_ROLE, JEV_TRIAGE_SESSION, RESEARCH_ROLE, RESEARCH_SESSION, REVIEW_ROLE, REVIEW_SESSION, SETUP_ASSISTANT_ROLE, UNATTRIBUTED_NAME, UNATTRIBUTED_SLUG, type CostByTask, type CostRange, type CostRealtime, type CostRealtimeQuery, type CostSummary, type CostTimeline, type CostTimelineQuery, type ModelPrice } from '../../shared/cost'
import { COORDINATOR_NAME } from '../../shared/coordinator'
import { isMonitor, roleGroup } from '../../shared/roles'
import type { FlagshipEvent, ProjectConfig, Task } from '../../shared/types'
import { ownedMergeDir } from '../review/mergeDir'
import { ownedParentDirs } from '../review/parentDirs'
import { encodeProjectDir } from '../session/contextUsage'
import { ProjectCostIndex } from './costIndex'
import type { MinuteRow } from './minuteStore'
import { activityEntriesToRecords, activityMinuteRows, activityUsageFile, readActivityUsage, researchUsageFile, reviewUsageFile } from './activityUsage'
import { evalUsageFile, jevEntriesToRecords, jevMinuteRows, readJevUsage, triageUsageFile } from './jevUsage'
import { costByTask, costRealtime, costSummary, costTimeline, type CostProjectData, type CostRealtimeProject } from './queries'

/** sessions.json 里与成本相关的部分：当前 sessionId 与历次 sessionId 的起止时间。 */
interface SessionsRecord {
  sessionId?: string
  cwd?: string
  history?: Array<{ sessionId: string; from?: string; to?: string }>
}

export interface CostServiceDeps {
  dataDir: string
  projectDir: (slug: string) => string
  listProjects: () => Promise<ProjectConfig[]>
  sessionName: (slug: string, role: string) => string
  /** 项目的事件与任务（缺省读磁盘上的 events.jsonl / tasks，由调用方注入） */
  events: (slug: string) => Promise<FlagshipEvent[]>
  tasks: (slug: string) => Promise<Task[]>
  /** 讨论标题：调研的费用可能记在讨论上 */
  discussions?: (slug: string) => Promise<Array<{ id: string; title: string }>>
  /** 价格覆盖（settings.costPrices） */
  prices?: () => Readonly<Record<string, ModelPrice>> | undefined
  /** ~/.claude/projects，默认取当前用户的 */
  claudeProjectsDir?: string
  /** 项目中会话的实际工作目录（repo / worktree / integration）；缺省按配置推算 */
  sessionCwds?: (cfg: ProjectConfig) => string[]
  /** 常驻扫描只处理这些项目（已启动 activated，含后台运行）；缺省 = 全部项目 */
  activeSlugs?: () => ReadonlySet<string>
  /** 跨项目协调者的会话名与工作目录 */
  coordinator?: { session: string; cwd: string }
  /** 当前时间（毫秒，测试注入） */
  now?: () => number
  /** 数据变化（有新增消息）时通知 */
  onChange?: () => void
  intervalMs?: number
  setInterval?: typeof setInterval
  clearInterval?: typeof clearInterval
}

export const COST_REFRESH_MS = 60_000

/** 建项目助手会话登记（TK-475）：会话名 + 它的 cwd（所选仓库），成本扫描据此找到没建成项目的助手 transcript。 */
export interface SetupSessionRecord {
  sessionName: string
  repoPath: string
}

/** 按配置推算各会话的 cwd：repo → repoPath；worktree → worktreeRoot/<role>；integration → worktreeRoot/integration 与 repoPath。 */
export function defaultSessionCwds(cfg: ProjectConfig): string[] {
  const dirs = new Set<string>()
  for (const s of cfg.sessions) {
    // Monitor 改到主工作目录前的历史会话在原 worktree 里（TK-660）；归属仍按会话名，不会算到别的会话头上
    if (isMonitor(s)) dirs.add(join(cfg.worktreeRoot, s.role))
    if (s.cwd === 'repo') dirs.add(cfg.repoPath)
    else if (s.cwd === 'worktree') dirs.add(join(cfg.worktreeRoot, s.role))
    else {
      dirs.add(join(cfg.worktreeRoot, 'integration'))
      dirs.add(cfg.repoPath)
    }
  }
  return [...dirs]
}

/**
 * 成本统计服务：每个项目一个 {@link ProjectCostIndex}；常驻每 60 秒增量扫描已启动的项目（分钟数据入库），有新增就通知。
 * 不读取 transcript 的消息正文，不调用任何外部接口。
 */
export class CostService {
  private readonly indexes = new Map<string, ProjectCostIndex>()
  /** 各项目最新的配置（indexFor 每次调用刷新） */
  private readonly latest = new Map<string, ProjectConfig>()
  private readonly subscribers = new Set<number>()
  private timer: ReturnType<typeof setInterval> | undefined
  private running = false
  private unownedIndex: ProjectCostIndex | undefined

  constructor(private readonly deps: CostServiceDeps) {}

  private projectsDir(): string {
    return this.deps.claudeProjectsDir ?? join(homedir(), '.claude', 'projects')
  }

  private async readSessions(slug: string): Promise<Record<string, SessionsRecord>> {
    try {
      return JSON.parse(await readFile(join(this.deps.projectDir(slug), 'sessions.json'), 'utf8')) as Record<string, SessionsRecord>
    } catch {
      return {}
    }
  }

  private setupFile(): string {
    return join(this.deps.dataDir, 'cost', 'setup-sessions.json')
  }

  private async readSetupSessions(): Promise<SetupSessionRecord[]> {
    try {
      const v = JSON.parse(await readFile(this.setupFile(), 'utf8')) as unknown
      return Array.isArray(v) ? v.filter((r): r is SetupSessionRecord => typeof (r as SetupSessionRecord)?.sessionName === 'string' && typeof (r as SetupSessionRecord)?.repoPath === 'string') : []
    } catch {
      return []
    }
  }

  /** 登记一个建项目助手会话（启动时调用）：之后它的费用要么随创建计入新项目，要么计入「未归属」。 */
  async registerSetupSession(rec: SetupSessionRecord): Promise<void> {
    const all = await this.readSetupSessions()
    if (all.some((r) => r.sessionName === rec.sessionName && r.repoPath === rec.repoPath)) return // 同一会话换仓库（TK-481）会登记多条：两个仓库的 transcript 都要统计
    await mkdir(join(this.deps.dataDir, 'cost'), { recursive: true })
    const tmp = `${this.setupFile()}.tmp`
    await writeFile(tmp, JSON.stringify([...all, rec], null, 2), 'utf8')
    await rename(tmp, this.setupFile())
  }

  /** 已被某个项目认领（创建项目时记进 setupAssistantSession）的助手会话名。 */
  private async claimedSetupSessions(): Promise<Set<string>> {
    return new Set((await this.deps.listProjects()).flatMap((c) => (c.setupAssistantSession ? [c.setupAssistantSession] : [])))
  }

  /** 「未归属」索引：登记过、但没有被任何项目认领的助手会话；没有登记就不建索引。 */
  private async unowned(): Promise<ProjectCostIndex | undefined> {
    const reg = await this.readSetupSessions()
    if (reg.length === 0 && !this.unownedIndex) return undefined
    if (!this.unownedIndex) {
      this.unownedIndex = new ProjectCostIndex({
        dir: join(this.deps.dataDir, 'cost', UNATTRIBUTED_SLUG),
        ...(this.deps.now ? { now: this.deps.now } : {}),
        rosterKey: () => String(this.setupRoster),
        transcriptDirs: async () => [...new Set((await this.readSetupSessions()).map((r) => join(this.projectsDir(), encodeProjectDir(r.repoPath))))],
        isManaged: (n) => this.setupNames.has(n),
        knownSessions: async () => new Map()
      })
    }
    this.setupNames = new Set(reg.map((r) => r.sessionName))
    this.setupRoster = reg.length
    return this.unownedIndex
  }
  private setupNames = new Set<string>()
  private setupRoster = 0

  private coordinatorIndex: ProjectCostIndex | undefined

  private coordinator(): ProjectCostIndex | undefined {
    const c = this.deps.coordinator
    if (!c) return undefined
    this.coordinatorIndex ??= new ProjectCostIndex({
      dir: join(this.deps.dataDir, 'cost', COORDINATOR_COST_SLUG),
      ...(this.deps.now ? { now: this.deps.now } : {}),
      rosterKey: () => c.session,
      transcriptDirs: async () => [join(this.projectsDir(), encodeProjectDir(c.cwd))],
      isManaged: (n) => n === c.session,
      knownSessions: async () => new Map()
    })
    return this.coordinatorIndex
  }

  private indexFor(cfg: ProjectConfig): ProjectCostIndex {
    // 索引按项目缓存，但会话名单 / 目录必须跟随最新配置：运行中新增 worker（如 worker-glm）后，
    // 它的 transcript 才会被识别为受管会话（TK-190：之前用建索引时的快照，新 worker 的成本永远统计不到）。
    this.latest.set(cfg.slug, cfg)
    const current = (): ProjectConfig => this.latest.get(cfg.slug) ?? cfg
    let idx = this.indexes.get(cfg.slug)
    if (!idx) {
      idx = new ProjectCostIndex({
        dir: join(this.deps.dataDir, 'cost', cfg.slug),
        ...(this.deps.now ? { now: this.deps.now } : {}),
        rosterKey: () => [...current().sessions.map((s) => this.deps.sessionName(cfg.slug, s.role)), current().setupAssistantSession ?? ''].sort().join(','),
        transcriptDirs: async () => {
          const rec = await this.readSessions(cfg.slug)
          const cwds = new Set([...(this.deps.sessionCwds ?? defaultSessionCwds)(current()), ...Object.values(rec).flatMap((r) => (r.cwd ? [r.cwd] : []))])
          // app 建的目录：关掉「app 自动合并」、父任务目录删除之后，全量重算仍要能找到以前的用量
          const projectDir = this.deps.projectDir(cfg.slug)
          for (const d of [ownedMergeDir(projectDir, current()), ...ownedParentDirs(projectDir, current(), true).map((x) => x.dir)]) if (d !== undefined) cwds.add(d)
          if (current().setupAssistantSession) {
            cwds.add(current().repoPath) // 建项目助手的 cwd 是所选仓库（TK-475）
            // 助手中途换过仓库（TK-481）：换仓库前的 transcript 在旧仓库的目录里
            for (const r of await this.readSetupSessions()) if (r.sessionName === current().setupAssistantSession) cwds.add(r.repoPath)
          }
          return [...cwds].map((c) => join(this.projectsDir(), encodeProjectDir(c)))
        },
        isManaged: (n) => current().sessions.some((s) => this.deps.sessionName(cfg.slug, s.role) === n) || n === current().setupAssistantSession,
        knownSessions: async () => {
          const map = new Map<string, string>()
          for (const [name, r] of Object.entries(await this.readSessions(cfg.slug))) {
            if (r.sessionId) map.set(r.sessionId, name)
            for (const h of r.history ?? []) map.set(h.sessionId, name)
          }
          return map
        }
      })
      this.indexes.set(cfg.slug, idx)
    }
    return idx
  }

  /** 正在进行的扫描：并发的查询与常驻 tick 共用同一次，不重复排队（TK-326）。 */
  private inflight: Promise<boolean> | undefined

  /** 增量扫描（已启动的项目）；返回是否有新增。并发调用共用同一次扫描。 */
  refresh(): Promise<boolean> {
    if (!this.inflight) {
      this.inflight = this.scanAll().finally(() => {
        this.inflight = undefined
      })
    }
    return this.inflight
  }

  private async scanAll(): Promise<boolean> {
    let added = 0
    const t0 = Date.now()
    let read = 0
    let bytes = 0
    let files = 0
    const active = this.deps.activeSlugs?.()
    for (const cfg of await this.deps.listProjects()) {
      if (active && !active.has(cfg.slug)) continue
      const idx = this.indexFor(cfg)
      added += await idx.refresh()
      files += idx.lastStats.files
      read += idx.lastStats.read
      bytes += idx.lastStats.bytes
    }
    // 「未归属」与协调者的索引不属于任何项目，不受 activeSlugs 限制
    for (const idx of [await this.unowned(), this.coordinator()]) {
      if (!idx) continue
      added += await idx.refresh()
      files += idx.lastStats.files
      read += idx.lastStats.read
      bytes += idx.lastStats.bytes
    }
    const ms = Date.now() - t0
    // 只在有读取或偏慢时记一行，避免每分钟刷屏（TK-326）
    if (bytes > 0 || ms >= 500) console.log(`[成本] 扫描 ${files} 个文件，读取 ${read} 个共 ${(bytes / 1024).toFixed(0)}KB，新增 ${added} 条，耗时 ${ms}ms`)
    return added > 0
  }

  /** 全量重建（可只重建一个项目）。 */
  async rebuild(slug?: string): Promise<void> {
    for (const cfg of await this.deps.listProjects()) {
      if (slug && cfg.slug !== slug) continue
      await this.indexFor(cfg).rebuild()
    }
    this.deps.onChange?.()
  }

  /** Jev 分诊调用记录（项目目录下 jev-usage.jsonl，TK-485） */
  private triageEntries(slug: string): ReturnType<typeof readJevUsage> {
    return readJevUsage(triageUsageFile(this.deps.projectDir(slug)))
  }

  /** 活动总结调用记录（项目目录下 activity-usage.jsonl，TK-540） */
  private activityEntries(slug: string): ReturnType<typeof readActivityUsage> {
    return readActivityUsage(activityUsageFile(this.deps.projectDir(slug)))
  }

  /** 一次性审查调用记录（项目目录下 review-usage.jsonl，TK-556） */
  private reviewEntries(slug: string): ReturnType<typeof readActivityUsage> {
    return readActivityUsage(reviewUsageFile(this.deps.projectDir(slug)))
  }

  /** 调研助手调用记录（项目目录下 research-usage.jsonl） */
  private researchEntries(slug: string): ReturnType<typeof readActivityUsage> {
    return readActivityUsage(researchUsageFile(this.deps.projectDir(slug)))
  }

  /** 一个项目最近 30 天每分钟的用量（各会话与几种单独记账的调用都在内）。 */
  async minuteRowsOf(cfg: ProjectConfig): Promise<MinuteRow[]> {
    return [
      ...(await this.indexFor(cfg).minuteRows()),
      ...jevMinuteRows(await this.triageEntries(cfg.slug)),
      ...activityMinuteRows(await this.activityEntries(cfg.slug)),
      ...activityMinuteRows(await this.reviewEntries(cfg.slug), REVIEW_SESSION),
      ...activityMinuteRows(await this.researchEntries(cfg.slug), RESEARCH_SESSION)
    ]
  }

  /** Jev 评测调用记录（不属于任何项目，数据目录下） */
  private evalEntries(): ReturnType<typeof readJevUsage> {
    return readJevUsage(evalUsageFile(this.deps.dataDir))
  }

  private async data(only?: readonly string[], opts: { withUnowned?: boolean } = {}): Promise<CostProjectData[]> {
    const out: CostProjectData[] = []
    await this.refresh() // 查询前补一次增量（并发查询共用同一次扫描；非受管文件不再整文件重读，很快）
    for (const cfg of await this.deps.listProjects()) {
      if (only && only.length > 0 && !only.includes(cfg.slug)) continue
      const idx = this.indexFor(cfg)
      const sessions = new Map(cfg.sessions.map((s) => [this.deps.sessionName(cfg.slug, s.role), { role: s.role, group: roleGroup(s.role) }]))
      if (cfg.setupAssistantSession) sessions.set(cfg.setupAssistantSession, { role: SETUP_ASSISTANT_ROLE, group: 'infra' })
      sessions.set(JEV_TRIAGE_SESSION, { role: JEV_TRIAGE_ROLE, group: 'infra' })
      sessions.set(ACTIVITY_SESSION, { role: ACTIVITY_ROLE, group: 'infra' })
      sessions.set(REVIEW_SESSION, { role: REVIEW_ROLE, group: 'infra' })
      sessions.set(RESEARCH_SESSION, { role: RESEARCH_ROLE, group: 'infra' })
      out.push({
        slug: cfg.slug,
        name: cfg.name,
        records: [...(await idx.all()), ...jevEntriesToRecords(await this.triageEntries(cfg.slug)), ...activityEntriesToRecords(await this.activityEntries(cfg.slug)), ...activityEntriesToRecords(await this.reviewEntries(cfg.slug), REVIEW_SESSION), ...activityEntriesToRecords(await this.researchEntries(cfg.slug), RESEARCH_SESSION)],
        events: await this.deps.events(cfg.slug),
        sessions,
        tasks: new Map<string, { title: string; status: string }>([...(await this.deps.tasks(cfg.slug)).map((t) => [t.id, { title: t.title, status: t.status }] as const), ...((await this.deps.discussions?.(cfg.slug)) ?? []).map((d) => [d.id, { title: d.title, status: '讨论' }] as const)])
      })
    }
    // 「未归属」（TK-475）：只在「全部项目」视图里出现；已被项目认领的助手会话不重复计入；Jev 评测（TK-485）也记在这里
    if (opts.withUnowned && (!only || only.length === 0)) {
      const un = await this.unowned()
      const claimed = await this.claimedSetupSessions()
      const records = [...(un ? (await un.all()).filter((r) => !claimed.has(r.n)) : []), ...jevEntriesToRecords(await this.evalEntries())]
      if (records.length > 0) {
        const sessions = new Map<string, { role: string; group: 'infra' | 'worker' }>([...this.setupNames].map((n) => [n, { role: SETUP_ASSISTANT_ROLE, group: 'infra' as const }]))
        sessions.set(JEV_EVAL_SESSION, { role: JEV_EVAL_ROLE, group: 'infra' })
        out.push({ slug: UNATTRIBUTED_SLUG, name: UNATTRIBUTED_NAME, records, events: [], sessions, tasks: new Map() })
      }
      const own = (await this.coordinator()?.all()) ?? []
      if (own.length > 0) out.push({ slug: COORDINATOR_COST_SLUG, name: COORDINATOR_NAME, records: own, events: [], sessions: this.coordinatorSessions(), tasks: new Map() })
    }
    return out
  }

  private coordinatorSessions(): Map<string, { role: string; group: 'infra' }> {
    return new Map([[this.deps.coordinator?.session ?? '', { role: COORDINATOR_NAME, group: 'infra' }]])
  }

  async summary(q: { range: CostRange; projects?: string[] }): Promise<CostSummary> {
    return costSummary(await this.data(q.projects, { withUnowned: true }), q.range, this.deps.prices?.())
  }

  async byTask(q: { range: CostRange; project?: string }): Promise<CostByTask> {
    return costByTask(await this.data(q.project ? [q.project] : undefined), q.range, this.deps.prices?.())
  }

  async timeline(q: CostTimelineQuery): Promise<CostTimeline> {
    return costTimeline(await this.data(q.project ? [q.project] : undefined, { withUnowned: true }), q, this.deps.prices?.())
  }

  /** 实时曲线（10 分钟桶）：从各项目的 minutes.jsonl 聚合，等效金额按当前价格表折算。 */
  async realtime(q: CostRealtimeQuery): Promise<CostRealtime> {
    const projects: CostRealtimeProject[] = []
    await this.refresh()
    for (const cfg of await this.deps.listProjects()) {
      if (q.projects && q.projects.length > 0 && !q.projects.includes(cfg.slug)) continue
      const sessions = new Map(cfg.sessions.map((s) => [this.deps.sessionName(cfg.slug, s.role), { role: s.role }]))
      sessions.set(JEV_TRIAGE_SESSION, { role: JEV_TRIAGE_ROLE })
      sessions.set(ACTIVITY_SESSION, { role: ACTIVITY_ROLE })
      sessions.set(REVIEW_SESSION, { role: REVIEW_ROLE })
      sessions.set(RESEARCH_SESSION, { role: RESEARCH_ROLE })
      projects.push({ slug: cfg.slug, name: cfg.name, rows: await this.minuteRowsOf(cfg), sessions })
    }
    if (!q.projects || q.projects.length === 0) {
      const evalRows = jevMinuteRows(await this.evalEntries())
      if (evalRows.length > 0) projects.push({ slug: UNATTRIBUTED_SLUG, name: UNATTRIBUTED_NAME, rows: evalRows, sessions: new Map([[JEV_EVAL_SESSION, { role: JEV_EVAL_ROLE }]]) })
      const own = (await this.coordinator()?.minuteRows()) ?? []
      if (own.length > 0) projects.push({ slug: COORDINATOR_COST_SLUG, name: COORDINATOR_NAME, rows: own, sessions: this.coordinatorSessions() })
    }
    return costRealtime(projects, q, this.deps.prices?.(), (this.deps.now ?? Date.now)())
  }

  /** 窗口订阅 / 取消订阅（仅记录面板是否打开；扫描是常驻的，见 {@link startAuto}）。 */
  subscribe(windowId: number, active: boolean): void {
    if (active) this.subscribers.add(windowId)
    else this.subscribers.delete(windowId)
  }

  /** 常驻每分钟增量扫描（TK-317）：不依赖状态窗口是否打开；启动时立即扫一次，补上 app 关闭期间的用量。 */
  startAuto(): void {
    if (this.timer) return
    void this.tick()
    this.start()
  }

  private start(): void {
    if (this.timer) return
    this.timer = (this.deps.setInterval ?? setInterval)(() => void this.tick(), this.deps.intervalMs ?? COST_REFRESH_MS)
  }

  private stop(): void {
    if (!this.timer) return
    ;(this.deps.clearInterval ?? clearInterval)(this.timer)
    this.timer = undefined
  }

  /** 一次后台扫描；有新增就通知。不抛错。 */
  async tick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      if (await this.refresh()) this.deps.onChange?.()
    } catch (e) {
      console.error('[成本] 扫描失败：', e instanceof Error ? e.message : String(e))
    } finally {
      this.running = false
    }
  }

  dispose(): void {
    this.subscribers.clear()
    this.stop()
  }
}
