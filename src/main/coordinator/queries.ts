/**
 * 协调者能查到的内容：所有项目的任务、话题、等用户处理的事、会话状态、计划任务，以及全局的资源与额度。
 * 全部只读；给出去之前先打码。没有运行的项目直接读看板文件。
 */
import { SESSION_STATUS_LABEL, sessionProblem } from '../../shared/sessionState'
import { copyableBody, isTaskClosed, taskStatusName } from '@flagship/board-core'
import { effectiveReleaseBranch } from '../../shared/release'
import type { AgentRequest } from '../../shared/agentControl'
import { agentOpLine } from '../../shared/agentControl'
import type { ExternalPendingCard } from '../../shared/externalMessages'
import { stoppedText, AVAILABILITY_LABEL, availabilityOf, type ResourceSnapshot } from '../../shared/resources'
import { formatWait, type OverviewProject, type OverviewSnapshot } from '../../shared/overview'
import { quotaFallbackText, quotaWindowText } from '../../shared/quotaUsage'
import { stalledForMs } from '../../shared/taskStall'
import type { Discussion, DiscussionStatus, Phase, ProjectConfig, Scheduler, SessionRuntime, Task, TaskStatus } from '../../shared/types'
import { WAITING_LABEL, waitLookup, type DispatchWait, type TaskWait } from '../../shared/taskWait'
import { displayNameOfSessionName } from '../../shared/workerIdentity'
import { formatMinute } from '../store/memoryStore'

/** 一个项目的看板与运行状态；没有运行的项目 sessions 为 undefined */
export interface ProjectSource {
  board: {
    listTasks(status?: TaskStatus): Promise<Task[]>
    getTask(id: string): Promise<Task>
    listDiscussions(status?: DiscussionStatus): Promise<Discussion[]>
    getDiscussion(id: string): Promise<Discussion>
    listPhases(): Promise<Phase[]>
  }
  /** 派单引擎的原因（项目运行时才有） */
  dispatches?: Readonly<Record<string, DispatchWait>>
  schedulers(): Promise<Scheduler[]>
  /** 已启用、还没批准的 Monitor 的显示名 */
  unapprovedMonitors(): Promise<string[]>
  /** role → 会话名 */
  sessionNames: Readonly<Record<string, string>>
  sessions?: SessionRuntime[]
  expectedOffline?: ReadonlySet<string>
  /** 等用户确认的操作请求 */
  agentRequests?: () => Promise<AgentRequest[]>
}

export interface QueriesDeps {
  projects: () => Promise<ProjectConfig[]>
  source: (cfg: ProjectConfig) => ProjectSource
  overview: () => Promise<OverviewSnapshot>
  resources: () => ResourceSnapshot
  externalPending: () => ExternalPendingCard[]
  redact: (text: string) => string
  now?: () => number
}

const STATE_TEXT: Record<OverviewProject['state'], string> = { running: '运行中', background: '后台运行', hibernated: '休眠', closed: '没有运行' }
const DISCUSSION_TEXT: Record<DiscussionStatus, string> = { 'needs-user': '等你回答', answered: '已回答', discussing: '讨论中', settled: '已定论', closed: '已关闭' }

export const LIST_DEFAULT = 50
export const LIST_MAX = 200
/** 全文按这个长度分页（字符） */
export const PAGE_CHARS = 30_000
/** 没有运行的项目，列表和全文里都要注明 */
export const NOT_RUNNING = '项目没有运行，数据停在上次运行时'

const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}
const time = (iso: string | undefined): string => {
  const t = iso === undefined ? NaN : Date.parse(iso)
  return Number.isNaN(t) ? '未知' : formatMinute(new Date(t))
}

export interface ListFilter {
  project?: string
  limit?: number
}

export class CoordinatorQueries {
  constructor(private readonly d: QueriesDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)()
  }

  /** 按标识或名称找项目；不给就是全部没归档的 */
  private async pick(project: string | undefined): Promise<ProjectConfig[]> {
    const all = await this.d.projects()
    if (project === undefined) return all.filter((p) => !p.archived)
    const hit = all.filter((p) => p.slug === project || p.name === project)
    if (hit.length === 0) throw new Error(`没有项目 ${project}（用 project_list 看有哪些）`)
    if (hit.length > 1) throw new Error(`有几个项目都叫 ${project}，请用标识：${hit.map((p) => p.slug).join('、')}`)
    if (hit[0].archived) throw new Error(`项目 ${hit[0].slug} 已归档，数据已经打包，查不到；要看请用户先恢复它`)
    return hit
  }

  /** 逐个项目生成一段；某个项目读不出来不影响其他的 */
  private async sections(project: string | undefined, body: (cfg: ProjectConfig, src: ProjectSource) => Promise<string[]>, empty: string | ((cfg: ProjectConfig) => string)): Promise<string> {
    const out: string[] = []
    // 没有结果的项目按说明归组
    const none = new Map<string, string[]>()
    for (const cfg of await this.pick(project)) {
      const src = this.d.source(cfg)
      const head = `## ${cfg.slug}（${cfg.name}）${src.sessions ? '' : `——${NOT_RUNNING}`}`
      try {
        const lines = await body(cfg, src)
        if (lines.length > 0) out.push([head, ...lines].join('\n'))
        else {
          const why = typeof empty === 'string' ? empty : empty(cfg)
          none.set(why, [...(none.get(why) ?? []), `${cfg.slug}${src.sessions ? '' : '（没有运行）'}`])
        }
      } catch (e) {
        out.push(`${head}\n读取失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    for (const [why, slugs] of none) out.push(`${why}：${slugs.join('、')}`)
    return this.d.redact(out.join('\n\n') || '（还没有项目）')
  }

  private limited(rows: string[], limit: number | undefined): string[] {
    const max = Math.min(limit ?? LIST_DEFAULT, LIST_MAX)
    return rows.length > max ? [...rows.slice(0, max), `（共 ${rows.length} 条，只列了 ${max} 条；可以按项目、状态筛选或加大 limit）`] : rows
  }

  private who(cfg: ProjectConfig, src: ProjectSource, session: string | undefined): string {
    return session === undefined ? '' : displayNameOfSessionName(session, cfg.sessions, src.sessionNames)
  }

  async projectList(): Promise<string> {
    const [snap, all] = await Promise.all([this.d.overview(), this.d.projects()])
    const goals = new Map(all.map((p) => [p.slug, p.goal]))
    const rows = snap.projects.map((p) => {
      const n = (label: string, count: number): string[] => (count > 0 ? [`${label} ${count}`] : [])
      const phase = p.roadmap.find((r) => r.status === 'active')
      const parts = [STATE_TEXT[p.state], ...n('执行中的任务', p.active.length), ...n('待派单', p.pending.length), ...n('等待中的任务', p.waiting.length), ...n('等你回答的话题', p.needsUser.length), ...n('异常会话', p.sessions.length), ...n('有问题的 Monitor', p.monitors.length), ...(phase ? [`当前阶段 ${p.slug}/${phase.id} ${phase.title}（${phase.finished}/${phase.total}）`] : [])]
      const goal = oneLine(goals.get(p.slug) ?? '', 80)
      return `- ${p.slug}（${p.name}）：${parts.join('，')}${goal ? `。目标：${goal}` : ''}`
    })
    const archived = (snap.archived ?? []).map((p) => `${p.slug}（${p.name}）`)
    return this.d.redact([rows.join('\n') || '（还没有项目）', ...(archived.length > 0 ? [`已归档，查不到内容：${archived.join('、')}`] : [])].join('\n\n'))
  }

  taskList(f: ListFilter & { status?: TaskStatus }): Promise<string> {
    return this.sections(
      f.project,
      async (cfg, src) => {
        const all = await src.board.listTasks()
        const waitOf = await this.waits(cfg, src, all)
        const statusOf = (t: Task): string => {
          const wait = waitOf(t)
          return wait ? `${WAITING_LABEL} · ${wait.text}` : taskStatusName(t, all, effectiveReleaseBranch(cfg) !== undefined)
        }
        const tasks = all.filter((t) => (f.status ? t.status === f.status : !isTaskClosed(t)))
        tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        return this.limited(
          tasks.map((t) => `- ${cfg.slug}/${t.id} [${statusOf(t)}] ${t.priority} ${t.title}${t.assignee ? `（${this.who(cfg, src, t.assignee)}）` : ''}，更新于 ${time(t.updatedAt)}`),
          f.limit
        )
      },
      // 「已合并」的任务按有没有发布分支显示「待发布」或「已完成」，说明用同一个名称
      (cfg) => (f.status ? `没有「${taskStatusName({ id: '', status: f.status }, [], effectiveReleaseBranch(cfg) !== undefined)}」的任务` : '没有未完成的任务')
    )
  }

  discussionList(f: ListFilter & { status?: DiscussionStatus }): Promise<string> {
    return this.sections(
      f.project,
      async (cfg, src) => {
        const all = (await src.board.listDiscussions()).filter((x) => (f.status ? x.status === f.status : x.status !== 'settled' && x.status !== 'closed'))
        all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        return this.limited(all.map((x) => `- ${cfg.slug}/${x.id} [${DISCUSSION_TEXT[x.status]}] ${x.title}，更新于 ${time(x.updatedAt)}`), f.limit)
      },
      f.status ? `没有「${DISCUSSION_TEXT[f.status]}」的话题` : '没有进行中的话题'
    )
  }

  /** 先整体打码再分页，避免密钥正好被切成两半 */
  private page(text: string, page: number | undefined): string {
    const clean = this.d.redact(text)
    const pages = Math.max(1, Math.ceil(clean.length / PAGE_CHARS))
    const n = page ?? 1
    if (n > pages) throw new Error(`只有 ${pages} 页`)
    const part = clean.slice((n - 1) * PAGE_CHARS, n * PAGE_CHARS)
    return pages === 1 ? part : `（第 ${n} / ${pages} 页，最新的内容在最后一页）\n\n${part}`
  }

  async task(project: string, id: string, page?: number): Promise<string> {
    const [cfg] = await this.pick(project)
    const src = this.d.source(cfg)
    const t = await src.board.getTask(id)
    const all = await src.board.listTasks()
    const wait = (await this.waits(cfg, src, all))(t)
    const meta = [
      `# ${cfg.slug}/${t.id} ${t.title}`,
      ...(src.sessions ? [] : [`（${NOT_RUNNING}）`]),
      `状态：${wait ? WAITING_LABEL : taskStatusName(t, all, effectiveReleaseBranch(cfg) !== undefined)}，优先级 ${t.priority}，级别 ${t.level ?? '未定'}，负责人 ${this.who(cfg, src, t.assignee) || '无'}`,
      `创建于 ${time(t.createdAt)}，更新于 ${time(t.updatedAt)}`,
      ...(wait ? [`在等：${wait.items.map((i) => i.text).join('；')}`] : []),
      ...(t.dependsOn?.length ? [`依赖：${t.dependsOn.join('、')}`] : []),
      ...(t.discussions?.length ? [`关联话题：${t.discussions.join('、')}`] : []),
      ...(t.pausedReason ? [`暂停原因：${t.pausedReason}`] : [])
    ]
    const comments = (t.comments ?? []).map((c) => `#${c.n} ${time(c.at)} ${c.author === 'user' ? '用户' : this.who(cfg, src, c.author)}：${copyableBody(c.body)}`)
    return this.page([meta.join('\n'), copyableBody(t.body), ...(comments.length > 0 ? [`## 留言\n\n${comments.join('\n\n')}`] : [])].join('\n\n'), page)
  }

  async discussion(project: string, id: string, page?: number): Promise<string> {
    const [cfg] = await this.pick(project)
    const src = this.d.source(cfg)
    const x = await src.board.getDiscussion(id)
    const meta = [`# ${cfg.slug}/${x.id} ${x.title}`, ...(src.sessions ? [] : [`（${NOT_RUNNING}）`]), `状态：${DISCUSSION_TEXT[x.status]}，创建于 ${time(x.createdAt)}，更新于 ${time(x.updatedAt)}`]
    return this.page(`${meta.join('\n')}\n\n${copyableBody(x.body)}`, page)
  }

  /** 项目里任意任务在等什么，与界面同一份判断 */
  private async waits(cfg: ProjectConfig, src: ProjectSource, tasks: readonly Task[]): Promise<(t: Task) => TaskWait | undefined> {
    const [discussions, phases] = await Promise.all([src.board.listDiscussions(), src.board.listPhases()])
    return waitLookup({ now: this.now(), project: cfg.slug, tasks, discussions, phases, resources: this.d.resources(), dispatches: src.dispatches })
  }

  async waitingList(project?: string): Promise<string> {
    const now = this.now()
    const res = this.d.resources()
    const ext = this.d.externalPending()
    const text = await this.sections(
      project,
      async (cfg, src) => {
        const [discussions, tasks, monitors, requests] = await Promise.all([src.board.listDiscussions('needs-user'), src.board.listTasks(), src.unapprovedMonitors(), src.agentRequests?.() ?? []])
        const waitOf = await this.waits(cfg, src, tasks)
        const ref = (id: string): string => `${cfg.slug}/${id}`
        const group = (title: string, rows: string[]): string[] => (rows.length > 0 ? [`### ${title}`, ...this.limited(rows, undefined)] : [])
        const exclusive = res.requests.filter((r) => r.status === 'pending' && r.project === cfg.slug)
        return [
          ...group('待回答的问题', discussions.map((x) => `- ${ref(x.id)} ${x.title}${x.pendingQuestions ? `（${x.pendingQuestions} 题）` : ''}，已等 ${formatWait(now - Date.parse(x.updatedAt))}`)),
          ...group('待批准的申请', [
            ...exclusive.map((r) => `- 独占本机：${r.id}，任务 ${ref(r.task)}，理由：${oneLine(r.reason, 200)}`),
            ...requests.filter((r) => r.status === 'pending').map((r) => `- 操作确认 ${r.id}：${r.callerLabel} 请求 ${oneLine(r.ops.map(agentOpLine).join('；'), 200)}`),
            ...monitors.map((m) => `- Monitor「${m}」的脚本还没批准`),
            ...ext.filter((c) => c.project === cfg.slug).map((c) => `- 外部程序「${c.source}」第一次发消息，等你决定是否允许`)
          ]),
          ...group('等待中的任务', tasks.flatMap((t) => { const wait = waitOf(t); return wait ? [`- ${ref(t.id)} ${t.title}，${wait.text}`] : [] })),
          ...group(
            '停摆的任务（很久没有进展）',
            tasks.flatMap((t) => {
              const ms = stalledForMs(t, now)
              return ms === undefined ? [] : [`- ${ref(t.id)} [${taskStatusName(t, tasks, effectiveReleaseBranch(cfg) !== undefined)}] ${t.title}（${this.who(cfg, src, t.assignee) || '没有负责人'}），已 ${formatWait(ms)} 没有更新`]
            })
          )
        ]
      },
      '没有等你处理的事'
    )
    const scripts = project === undefined ? (res.conditions ?? []).filter((c) => c.pending) : []
    return scripts.length > 0 ? this.d.redact(`## 不属于某个项目\n${scripts.map((c) => `- 条件资源「${c.pending?.name ?? c.name}」的检查脚本等你批准（设置 → 资源）`).join('\n')}\n\n${text}`) : text
  }

  sessionList(project?: string): Promise<string> {
    return this.sections(
      project,
      async (cfg, src) => {
        if (!src.sessions) return [`配置了 ${cfg.sessions.length} 个会话，现在都没有启动`]
        const tasks = (await src.board.listTasks()).filter((t) => t.assignee !== undefined && !isTaskClosed(t))
        return src.sessions.map((s) => {
          const own = tasks.filter((t) => t.assignee === s.name).map((t) => `${cfg.slug}/${t.id} ${t.title}`)
          const problem = sessionProblem(src.expectedOffline?.has(s.name) ? { ...s, expectedOffline: true } : s)
          return `- ${this.who(cfg, src, s.name)}：${SESSION_STATUS_LABEL[s.status]}，模型 ${s.model}${own.length > 0 ? `，在做 ${own.join('；')}` : ''}${s.quota ? `，${s.quota.text}` : ''}${problem ? `，异常：${oneLine(problem, 200)}` : ''}`
        })
      },
      '没有会话'
    )
  }

  schedulerList(project?: string): Promise<string> {
    return this.sections(
      project,
      async (cfg, src) =>
        (await src.schedulers())
          .filter((s) => !s.archived)
          .map((s) => `- ${cfg.slug}/${s.id}（${s.name}）${s.title}：${s.enabled ? '启用' : '停用'}，cron ${s.cron}${s.tz ? `（${s.tz}）` : ''}，下次 ${s.enabled && src.sessions ? time(s.nextRunAt) : '不会运行'}，上次 ${s.lastRunAt ? time(s.lastRunAt) : '没有运行过'}${s.lastTaskId ? `，生成了 ${cfg.slug}/${s.lastTaskId}` : ''}`),
      '没有计划任务'
    )
  }

  resourceList(): string {
    const s = this.d.resources()
    const out: string[] = []
    for (const r of s.resources) {
      const st = s.states.find((x) => x.resource === r.id)
      const holder = s.requests.find((x) => x.id === st?.request)
      const of = holder ? `${holder.project}/${holder.task}` : '未知任务'
      const phase = st?.phase === 'exclusive' ? `${of} 正在独占${st.windowEnd ? `，到 ${time(st.windowEnd)} 为止` : ''}` : st?.phase === 'yielding' ? `正在让出给 ${of}，等其他任务停下` : '共享，没有任务独占'
      const windows = availabilityOf(r) === 'window' ? `（${r.exclusiveWindows.map((w) => `${w.start}–${w.end}`).join('、')}）` : ''
      out.push([`## ${r.name}`, `现在：${phase}`, `允许独占的时段：${AVAILABILITY_LABEL[availabilityOf(r)]}${windows}`, ...s.requests.filter((x) => x.resource === r.id && ['pending', 'approved', 'suspended'].includes(x.status)).map((x) => `- ${x.id} ${x.project}/${x.task}：${x.status === 'pending' ? '等你批准' : (stoppedText(s, x.project) ?? '已批准，排队中')}，理由：${oneLine(x.reason, 200)}`)].join('\n'))
    }
    for (const m of s.mutexes ?? []) {
      out.push([`## ${m.name}（${m.id}，一次只能一个任务用）`, m.holder ? `现在：${m.holder.project}/${m.holder.task} 在用，从 ${time(m.holder.acquiredAt)} 开始` : '现在：空闲', ...m.queue.map((w, i) => `- 排队第 ${i + 1}：${w.project}/${w.task}，从 ${time(w.enqueuedAt)} 开始等${stoppedText(s, w.project) ? `；${stoppedText(s, w.project)}` : ''}`)].join('\n'))
    }
    for (const c of s.conditions ?? []) {
      const status = c.status === 'available' ? '可用' : c.status === 'unavailable' ? '不可用' : '未知'
      out.push([`## ${c.name}（${c.id}，外部条件）`, `现在：${status}${c.checking ? '' : `（没有在定期检查，结果来自 ${time(c.checkedAt)}）`}`, ...c.waiting.map((w) => `- 在等它：${w.project}/${w.task}`)].join('\n'))
    }
    return this.d.redact(out.join('\n\n'))
  }

  async quota(): Promise<string> {
    const { quota: q } = await this.d.overview()
    const now = this.now()
    if (!q.fiveHour && !q.weekly) return this.d.redact(quotaFallbackText(q, now))
    return [...(q.fiveHour ? [`5 小时额度：${quotaWindowText(q.fiveHour, now)}`] : []), ...(q.weekly ? [`每周额度：${quotaWindowText(q.weekly, now)}`] : []), `读数时间：${time(q.updatedAt)}`].join('\n')
  }

  /** 点开回答里的编号之前核对：项目在、没归档、对象存在 */
  async checkRef(slug: string, ref: string): Promise<void> {
    const [cfg] = await this.pick(slug)
    const src = this.d.source(cfg)
    if (ref.startsWith('TK-')) await src.board.getTask(ref)
    else if (ref.startsWith('D-')) await src.board.getDiscussion(ref)
  }
}
