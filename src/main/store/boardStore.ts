import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  Attachment,
  Discussion,
  DiscussionStatus,
  FlagshipEvent,
  Phase,
  PhaseStatus,
  Priority,
  Task,
  TaskComment,
  Rejection,
  TaskSchedule,
  TaskStatus
} from '../../shared/types'
import { isTaskLevel, legacyLevel, levelOf, levelText, type TaskLevel } from '../../shared/dispatchRules'
import { commentClosedReason, DELIVERY_PENDING } from '../../shared/comments'
import { DISCUSSION_READS_FILE, InvalidTransitionError, USER_AUTHOR, activePhase, answeredForms, assertAcceptsSubtask, isUntouched, mainStepOf, needsConfirm, planMainReconcile, readyToVerify, parseAnswer, parseDiscussionBody, assertBlockedCondition, assertCloseReason, assertTransition, canComment, dependencyState, discussionEntry, formatMinute, initialReads, isHeldByPhase, normalizeDiscussionIds, normalizeTargetDate, parseEntryTime, parseNotBefore, parseReadsFile, noteSuffix, planBlockedReconcile, questionEditedText, quickUpgradeNote, readValueAfterMarkRead, readValueAfterMarkUnread, replyStatus, requireReleaseReason, serializeReadsFile, slugify, sortPhases, splitDiscussionBody, validateDependsOn, waitingText, withPendingQuestions, type DiscussionReads, type QuestionVersion, type StoragePort } from '@flagship/board-core'
import { isAppActor } from '../../shared/actors'
import type { TopicSource } from '../../shared/discussionRepo'
import { copyTopicDir, dirExists, loadTopicFiles, readTextTopicFile, removeTopicDir, replaceTopicDir, topicMainOf, topicMainOfDir, topicSummary, type TopicFile, type TopicFileInput } from './discussionTopic'
import { topicLayoutOf, type DiscussionTopicInfo } from '../../shared/discussionTopic'
import type { TestFixInfo } from '../../shared/fullTest'
import { formatWindow, normalizeSchedule } from '../../shared/schedule'
import type { SubRepoChange } from '../../shared/subRepos'
import { normalizeClaims, type TaskResourceClaim } from '../../shared/resources'
import { withLock, writeFileAtomic } from './atomicFile'
import type { EventLog, NewEvent } from './eventLog'
import { joinLog, logBase, splitLog, type SplitLog } from './timeline/records'
import type { NewItem } from './timeline/timelineDb'
import { parseDoc, serializeDoc } from './markdownDoc'

/** 去掉负责人（释放 / 挂起 / 收回 / 升档）：记下原负责人与时间（派单亲和），清除派单标记。 */
function unassign(doc: Task, now: Date): void {
  if (doc.assignee) {
    doc.lastAssignee = doc.assignee
    doc.unassignedAt = now.toISOString()
  }
  delete doc.assignee
  delete doc.dispatchedAt
  delete doc.confirmedAt
  delete doc.selfAssigned
}

type DiscussionMeta = Omit<Discussion, 'body'>

/** 修改主题的入参：md / text 传 content，html 传 files（校验后变成 loaded）。 */
export type TopicUpdateInput = { format: 'md'; content: string } | { format: 'html'; files: readonly TopicFileInput[] } | { format: 'html'; loaded: readonly TopicFile[] }

/** 当前主题：md 全文 / html 目录 / text 目录与原文。 */
export type CurrentTopic = { format: 'md'; content: string } | { format: 'html'; dir: string } | { format: 'text'; dir: string; content: string }
type TaskMeta = Omit<Task, 'body'>
/** D-40 之前的任务字段（读取时换算成 level 后丢弃）。 */
/** 已结束的任务：迁移 expedite 时不再升 P0。 */
const LEGACY_FINISHED: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['merged', 'released', 'done', 'cancelled'])
type LegacyDispatchMeta = { complexity?: string; clarity?: string; expedite?: boolean; stressCheck?: boolean; stressPending?: unknown; stressFix?: { run: number; failedTests: string[] } }

/** 任务文件 → Task：旧的 complexity / clarity 换算成 level（D-40），expedite 丢弃（升 P0 由 migrateDispatch 一次性完成）；压力段修复任务改成全量测试的。 */
function toTask(meta: TaskMeta & LegacyDispatchMeta, body: string): Task {
  const { complexity, clarity, expedite, stressCheck, stressPending, stressFix, ...rest } = meta
  // 已废弃：读取时丢弃（升级处理 D-40；压力段标记和待跑清单 D-163）
  void [expedite, stressCheck, stressPending]
  const t: Task = { ...rest, body }
  if (stressFix && !t.testFix) t.testFix = { kind: 'stable', run: stressFix.run, tests: stressFix.failedTests }
  if (!isTaskLevel(t.level)) {
    delete t.level
    if (complexity !== undefined || clarity !== undefined) t.level = legacyLevel(complexity, clarity)
  }
  return t
}

const DISCUSSION_LOG_HEADING = '## 讨论记录'
const TASK_LOG_HEADING = '## 进展记录'

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T
}

// 状态迁移表、校验与格式化函数已移入看板核心包（D-108 M0）；保留从这里导出，主进程现有调用方不必改
export { ALLOWED_TRANSITIONS, InvalidTransitionError, normalizeTargetDate, parseNotBefore, slugify, waitingText } from '@flagship/board-core'

const withPending = withPendingQuestions

/**
 * 看板：讨论、任务、阶段的主题 / 正文 / 状态存 markdown 文件；讨论记录、任务留言和事件存时间线数据库（TK-559）。
 * 两边用 EventLog.commit 一起写：都生效或都不生效。还没迁移的项目全部存文件：先原子写实体文件，再追加事件，
 * 追加失败向调用方抛出（实体已落盘，事件缺失属于可见错误而非静默）。
 */
/** 用户在主入口点选讨论或任务后发的话：正文与图片按主入口的写法保存。 */
export interface MainInput {
  text: string
  attachments?: Attachment[]
  mentions?: string[]
  /** 用 @ 选中的；点「回复」发的不传 */
  viaMention?: true
}
const inputEvent = (ref: string, i: MainInput): NewEvent => ({ actor: USER_AUTHOR, kind: 'user_input', text: i.text, targetRef: ref, ...(i.viaMention ? { viaMention: true } : {}), ...(i.mentions ? { mentions: i.mentions } : {}), ...(i.attachments?.length ? { attachments: i.attachments } : {}) })

/** 挂起解除时任务还设着没到的暂停时间：写明还要等，免得以为马上会执行（D-136） */
const stillPaused = (t: Pick<Task, 'notBefore'>, now: Date): string =>
  t.notBefore && Date.parse(t.notBefore) > now.getTime() ? `；挂起已解除，仍暂停到 ${formatMinute(new Date(t.notBefore))}` : ''

export class BoardStore implements StoragePort<Task, Discussion, Phase, NewEvent> {
  private readonly discussionsDir: string
  private readonly tasksDir: string
  private readonly phasesDir: string
  private readonly lockFile: string
  private readonly readsFile: string

  /**
   * 定论前的关卡（D-74 §3.3）：讨论要进入 settled 之前调用（在看板锁之外，可能等待主工作目录的写入锁）；
   * 绑定了仓库文件且有草稿时由它先入库，抛错则讨论不进入 settled、回复也不写入。
   */
  beforeSettle?: (id: string, actor: string) => Promise<void>
  /**
   * 定论之后（D-95 A，TK-468）：讨论从别的状态进入 settled 后调用（锁外），用来把结论同步到关联的未收尾任务。
   * 失败只记日志，不影响定论本身。
   */
  afterSettle?: (d: Discussion, actor: string, reply: string) => Promise<void>

  /**
   * 讨论被关闭（closed，D-95 / TK-469）之后调用：taskIds = 正在等这个讨论的挂起任务（已追加「D-n 已关闭」备注、不会自动解除）。
   * 由它通知 architect 决定怎么处理；抛错不影响关闭本身。
   */
  onDiscussionClosed?: (info: { id: string; reason: string; actor: string; taskIds: string[] }) => Promise<void>

  constructor(
    projectDir: string,
    private readonly events: EventLog
  ) {
    this.discussionsDir = join(projectDir, 'discussions')
    this.tasksDir = join(projectDir, 'tasks')
    this.phasesDir = join(projectDir, 'phases')
    this.lockFile = join(projectDir, 'board.lock')
    this.readsFile = join(projectDir, DISCUSSION_READS_FILE)
  }

  // ---------- 通用 ----------

  private async listFiles(dir: string, prefix: 'D' | 'TK' | 'P'): Promise<string[]> {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    return names.filter((n) => new RegExp(`^${prefix}-\\d+-.*\\.md$`).test(n)).sort()
  }

  private async nextNumber(dir: string, prefix: 'D' | 'TK' | 'P'): Promise<number> {
    const files = await this.listFiles(dir, prefix)
    const max = files.reduce((m, f) => {
      const n = Number(new RegExp(`^${prefix}-(\\d+)-`).exec(f)?.[1] ?? 0)
      return Math.max(m, n)
    }, 0)
    return max + 1
  }

  private async reservedDiscussion(): Promise<number> {
    try {
      return Number(await readFile(join(this.discussionsDir, 'reserved'), 'utf8')) || 0
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0
      throw err
    }
  }

  private async nextDiscussion(): Promise<number> {
    return Math.max(await this.nextNumber(this.discussionsDir, 'D'), (await this.reservedDiscussion()) + 1)
  }

  /** 预留一个讨论编号（直改，D-122）：提交说明里要先写上编号，讨论在检查通过后才建。没用上的编号不回收。 */
  async reserveDiscussionId(): Promise<string> {
    await mkdir(this.discussionsDir, { recursive: true })
    return withLock(this.lockFile, async () => {
      const n = await this.nextDiscussion()
      await writeFileAtomic(join(this.discussionsDir, 'reserved'), String(n))
      return `D-${n}`
    })
  }

  private async findFile(dir: string, prefix: 'D' | 'TK' | 'P', id: string): Promise<string | undefined> {
    const files = await this.listFiles(dir, prefix)
    const name = files.find((f) => f.startsWith(`${id}-`))
    return name === undefined ? undefined : join(dir, name)
  }

  // ---------- 讨论 ----------

  private async readDiscussion(id: string): Promise<{ path: string; doc: Discussion }> {
    const path = await this.findFile(this.discussionsDir, 'D', id)
    if (path === undefined) throw new Error(`讨论 ${id} 不存在`)
    const { meta, body } = parseDoc<DiscussionMeta>(await readFile(path, 'utf8'))
    return { path, doc: withPending({ ...meta, body: this.withLog(body, this.events.timeline()?.discussionLogs(id).get(id)) }) }
  }

  /**
   * 文件里的正文 + 数据库里的讨论记录 = 完整正文，与以前全部存在文件里时逐字相同（TK-559）。
   * 数据库里没有这个讨论的记录时用文件里的：没有启用数据库，或文件是从外面放进来的（下次写入时收进数据库）。
   */
  private withLog(body: string, entries: SplitLog['entries'] | undefined): string {
    return entries && entries.length > 0 ? joinLog(logBase(body), entries) : body
  }

  /**
   * 保存讨论，连同相应的事件一起提交，返回这些事件。log.added 是这次新增的讨论记录（d.body 已经包含它们），log.prior 是加上它们之前的正文；
   * merge = 第一条新增记录与第一条事件是同一件事，合成一条；它是用户输入时，补上自己是第几条记录。
   */
  private async saveDiscussion(
    path: string,
    d: Discussion,
    events: readonly NewEvent[] = [],
    log: { prior: string; added: ReadonlyArray<{ at: string; author: string; body: string; ts?: string }>; merge?: boolean } = { prior: d.body, added: [] }
  ): Promise<FlagshipEvent[]> {
    // pendingQuestions 是读取时计算的值，不落盘
    const { body, ...meta } = d
    delete meta.pendingQuestions
    const db = this.events.timeline()
    const numbered = (no: number): readonly NewEvent[] => (log.merge && events[0]?.kind === 'user_input' ? [{ ...events[0], entryNo: no }, ...events.slice(1)] : events)
    if (!db) return this.events.commit(numbered((splitLog(log.prior)?.entries.length ?? 0) + 1).map((event) => ({ event })), { path, content: serializeDoc(stripUndefined(meta), body) })

    const stored = db.discussionLogs(d.id).get(d.id) ?? []
    const loose = stored.length === 0 ? splitLog(log.prior) : undefined
    const records: NewItem[] = (loose?.entries ?? []).map(({ at, author, body: text, raw, lead }, i) => ({
      record: { object: d.id, no: i + 1, author, body: text, log: { at, ...(raw !== undefined ? { raw } : {}), ...(lead !== undefined ? { lead } : {}) } },
      ts: parseEntryTime(at)?.toISOString()
    }))
    const first = Math.max(stored.length, records.length) + 1
    for (const [i, a] of log.added.entries()) records.push({ record: { object: d.id, no: first + i, author: a.author, body: a.body, log: { at: a.at } }, ...(a.ts ? { ts: a.ts } : {}), ...(log.merge && i === 0 ? { event: numbered(first)[0] } : {}) })
    const tail = joinLog('', stored)
    const base = loose ? `${loose.base}\n` : stored.length === 0 ? log.prior : log.prior.endsWith(tail) ? `${log.prior.slice(0, -tail.length)}\n` : logBase(log.prior)
    const rest = (log.merge ? events.slice(1) : events).map((event) => ({ event }))
    return this.events.commit([...records, ...rest], { path, content: serializeDoc(stripUndefined(meta), base) })
  }

  /** 从外面放进来的讨论、任务文件：里面的讨论记录 / 留言还不在数据库里，时间线读不到，先收进来。 */
  async adoptRecords(id: string): Promise<void> {
    const db = this.events.timeline()
    if (!db || db.recordCount(id) > 0) return
    await withLock(this.lockFile, async () => {
      if (id.startsWith('D-')) {
        if ((await this.findFile(this.discussionsDir, 'D', id)) === undefined) return
        const { path, doc } = await this.readDiscussion(id)
        if ((splitLog(doc.body)?.entries.length ?? 0) > 0 && db.recordCount(id) === 0) await this.saveDiscussion(path, doc)
      } else if ((await this.findFile(this.tasksDir, 'TK', id)) !== undefined) {
        const { path, doc } = await this.readTask(id)
        if ((doc.comments?.length ?? 0) > 0 && db.recordCount(id) === 0) await this.saveTask(path, doc)
      }
    })
  }

  async createDiscussion(input: {
    title: string
    body: string
    needsUser: boolean
    createdBy: string
    linkedDocs?: string[]
    /** 提问评论（D-73）：已渲染好的表单正文，作为创建者的第一条留言写入讨论记录（主题里不放表单） */
    questionEntry?: string
    /** 订阅者（缺省 = 创建者）：用户 @ 文件新建的讨论、Artifact 迁移来的讨论订阅者是 architect（D-74） */
    subscribers?: string[]
    /** 预置的讨论记录（按给定时间与发言人写入；用户 @ 文件时的第一条评论、Artifact 迁移导入的记录） */
    entries?: ReadonlyArray<{ at: string; author: string; body: string }>
    /** 第一条预置记录就是用户在主入口发的这条输入：合成一条 */
    input?: MainInput
    /** 写成后回调，input 那一条的编号 */
    onSaved?: (seq: number) => void
    /** 初始状态（缺省按 needsUser）：迁移来的讨论直接是 settled */
    status?: DiscussionStatus
    pinned?: boolean
    /** 「确认」类（D-98）：一次性确认；app 自己发起的确认一律 true */
    quick?: boolean
    /** 「审查」类（D-122） */
    review?: boolean
    /** 拿到编号后、讨论文件写入前调用：先把附属数据写好，讨论一出现就是完整的；抛错则不建讨论 */
    prepare?: (id: string) => Promise<void>
    /** 用 reserveDiscussionId 预留的编号；缺省取下一个 */
    id?: string
    /** 回应的用户输入 seq（主入口时间线的「已转成 D-n」状态据此关联，D-96 M3） */
    inputSeq?: number
  }): Promise<Discussion> {
    await mkdir(this.discussionsDir, { recursive: true })
    return withLock(this.lockFile, async () => {
      const id = input.id ?? `D-${await this.nextDiscussion()}`
      if (input.id !== undefined && (await this.findFile(this.discussionsDir, 'D', id)) !== undefined) throw new Error(`讨论 ${id} 已经存在`)
      const now = new Date().toISOString()
      const prior = `${input.body.trimEnd()}\n\n${DISCUSSION_LOG_HEADING}\n`
      const added = [...(input.entries ?? []), ...(input.questionEntry ? [{ at: now, author: input.createdBy, body: input.questionEntry }] : [])].map((e) => ({ at: formatMinute(new Date(e.at)), ts: new Date(e.at).toISOString(), author: e.author, body: e.body.trimEnd() }))
      const d: Discussion = {
        id,
        title: input.title,
        status: input.status ?? (input.needsUser ? 'needs-user' : 'discussing'),
        createdBy: input.createdBy,
        // app 自己建的讨论（阶段完成、需求讨论等）不把 app 当订阅者：订阅者只写会话，由 app 另行订阅（TK-412）
        subscribers: input.subscribers ?? (isAppActor(input.createdBy) ? [] : [input.createdBy]),
        linkedDocs: input.linkedDocs ?? [],
        ...(input.pinned ? { pinned: true } : {}),
        ...(input.quick ? { quick: true } : {}),
        ...(input.review ? { review: true } : {}),
        createdAt: now,
        updatedAt: now,
        body: `${prior}${added.map((e) => `\n### ${e.at} · ${e.author}\n\n${e.body}\n`).join('')}`
      }
      await input.prepare?.(id)
      const saved = await this.saveDiscussion(join(this.discussionsDir, `${id}-${slugify(input.title)}.md`), d, [...(input.input ? [inputEvent(id, input.input)] : []), {
        actor: input.createdBy,
        kind: 'discussion_created',
        ref: id,
        action: { type: 'discussion_create', title: input.title, ...(input.review ? { review: true } : {}) },
        ...(input.inputSeq !== undefined ? { inputSeq: input.inputSeq } : {}),
        text: `创建${input.review ? '审查' : '讨论'}：${input.title}`
      }], { prior, added, ...(input.input ? { merge: true } : {}) })
      input.onSaved?.((saved[0] as FlagshipEvent).seq)
      return withPending(d)
    })
  }

  async replyDiscussion(...a: Parameters<BoardStore['replyDiscussionRaw']>): Promise<Discussion> {
    const closing = a[3] === 'closed'
    if (closing) assertCloseReason(a[2])
    if (a[3] !== undefined && !a[4]?.reviewFinish) await this.assertReviewStatus(a[0], a[3])
    const wasSettled = a[3] === 'settled' ? (await this.getDiscussion(a[0])).status === 'settled' : true
    if (a[3] === 'settled') await this.beforeSettle?.(a[0], a[1])
    const wasClosed = closing ? (await this.getDiscussion(a[0])).status === 'closed' : false
    const d = await this.replyDiscussionRaw(...a)
    if (closing && !wasClosed) await this.afterClosed(a[0], a[1], a[2].trim())
    await this.reconcileBlocked()
    if (!wasSettled && d.status === 'settled') await this.runAfterSettle(d, a[1], a[2])
    return d
  }

  /** 审查讨论的定论只能来自合入（D-122）：会话或用户直接改成 settled 会让没合入的改动看起来已合入；合入后也不能再改回去。 */
  private async assertReviewStatus(id: string, status: DiscussionStatus): Promise<void> {
    const d = await this.getDiscussion(id)
    if (!d.review || d.status === status) return
    if (status === 'settled') throw new Error(`${id} 是审查讨论：只有用户点「合入」、改动合入后才由 app 定论，不能直接定论；不再需要这个改动时用 closed 并写明原因`)
    if (d.status === 'settled') throw new Error(`${id} 的改动已经合入，不能再改状态；还要修改请另开一个审查`)
  }

  /** reply = 定论那条回复的正文（text 主题没有结论段，本机看板 D-7：结论就是它）；只改状态定论时为空串。 */
  private async runAfterSettle(d: Discussion, actor: string, reply: string): Promise<void> {
    try {
      await this.afterSettle?.(d, actor, reply)
    } catch (e) {
      console.error(`[讨论定论] ${d.id} 同步结论到关联任务失败：`, e instanceof Error ? e.message : String(e))
    }
  }

  /** 讨论刚被关闭：给等它的挂起任务追加备注（不解除），再通知 architect。 */
  private async afterClosed(id: string, actor: string, reason: string): Promise<void> {
    const taskIds = await withLock(this.lockFile, async () => {
      const ids: string[] = []
      for (const t of await this.listTasks('blocked')) {
        if (!t.blockedOn?.discussions?.includes(id)) continue
        const { path, doc } = await this.readTask(t.id)
        const now = new Date()
        doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · ${actor}：${id} 已关闭（${reason}），任务仍保持挂起，请 architect 决定改条件、解除或取消\n`
        doc.updatedAt = now.toISOString()
        await this.saveTask(path, doc, [{ actor, kind: 'task_updated', ref: t.id, text: `任务 ${t.id} 等待的讨论 ${id} 已关闭` }])
        ids.push(t.id)
      }
      return ids
    })
    await this.onDiscussionClosed?.({ id, reason, actor, taskIds }).catch(() => undefined)
  }

  private async replyDiscussionRaw(
    id: string,
    author: string,
    body: string,
    status?: DiscussionStatus,
    opts: { answerIfNeedsUser?: boolean; /** 只是先回一句（TK-567） */ ack?: boolean; /** 答复的是哪一条 [input #n] */ inputSeq?: number; /** 用户在主入口发的：这条记录同时就是主入口的那条输入 */ input?: MainInput; /** 写成后回调，这条回复的编号 */ onSaved?: (seq: number) => void; /** 审查结束（合入 / 放弃 / 转为任务）时由 app 写入，见 ReviewService.finish */ reviewFinish?: boolean } = {}
  ): Promise<Discussion> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readDiscussion(id)
      // 同一张表单在主时间线和讨论里都能作答：先到的算数（§4）
      const form = author === USER_AUTHOR ? parseAnswer(body)?.form : undefined
      if (form !== undefined && answeredForms(parseDiscussionBody(doc.body)?.entries ?? []).has(form)) throw new Error('这组题目已经回答过了，没有重复提交；要补充请直接回复')
      const now = new Date()
      // 「确认」自动升级（D-98）与回复后的状态判定（D-73 §3.3）：规则在看板核心包；读状态与写入在同一把锁内，避免与 agent 的状态更新撞车
      const upgradeNote = quickUpgradeNote(doc, author, body)
      if (upgradeNote) delete doc.quick
      const prior = doc.body
      doc.body = `${doc.body.trimEnd()}\n\n${discussionEntry(now, author, body)}`
      status = replyStatus(doc, author, body, status, opts)
      doc.updatedAt = now.toISOString()
      const statusChanged = status !== undefined && status !== doc.status
      if (status !== undefined) doc.status = status
      const events: NewEvent[] = [opts.input ? inputEvent(id, opts.input) : { actor: author, kind: 'discussion_replied', ref: id, text: `回复讨论 ${id}`, action: { type: 'discussion_reply' }, ...(opts.inputSeq !== undefined ? { inputSeq: opts.inputSeq } : {}), ...(opts.ack ? { ack: true } : {}) }]
      if (upgradeNote) events.push({ actor: author, kind: 'discussion_replied', ref: id, text: `讨论 ${id}${upgradeNote}` })
      if (statusChanged) events.push({ actor: author, kind: 'discussion_status', ref: id, text: `讨论 ${id} 状态变为 ${status}`, action: { type: 'discussion_status', to: doc.status } })
      // 第一条事件就是这条回复本身
      const saved = await this.saveDiscussion(path, doc, events, { prior, added: [{ at: formatMinute(now), author, body: body.trimEnd() }], merge: true })
      opts.onSaved?.((saved[0] as FlagshipEvent).seq)
      return withPending(doc)
    })
  }

  private questionHistoryDir(id: string): string {
    return join(this.discussionsDir, 'history', id)
  }

  /** html / text 主题的当前目录：`discussions/D-n/topic/`（html：主文件 + 资源；text：只有 index.txt）。 */
  topicDir(id: string): string {
    return join(this.discussionsDir, id, 'topic')
  }

  /**
   * html 主题的主文件与布局：version 缺省 = 当前版本（主题不是 html 返回 undefined——md 与 text 主题都一样）；给了历史版本号则读该版本的 topic 副本
   * （不是 html 或没有副本返回 undefined，所以 text 版本的副本不会被当成 html）。返回里的 dir 是资源目录；url 由调用方（知道项目 slug）拼。
   */
  async topicInfo(id: string, version?: number): Promise<{ dir: string; main: string; layout: DiscussionTopicInfo['layout']; version: number } | undefined> {
    const d = await this.getDiscussion(id)
    const current = d.questionVersion ?? 1
    const isCurrent = version === undefined || version === current
    if (isCurrent && d.topicFormat !== 'html') return undefined
    const dir = isCurrent ? this.topicDir(id) : await this.topicVersionDir(id, version)
    if (dir === undefined) return undefined
    const m = await topicMainOfDir(dir)
    return m ? { dir, main: m.main, layout: topicLayoutOf(m.main), version: isCurrent ? current : (version as number) } : undefined
  }

  /** 历史版本里 html 主题的目录（`history/D-n/v<k>-<时间戳>.topic/`）；找不到返回 undefined。 */
  async topicVersionDir(id: string, version: number): Promise<string | undefined> {
    const dir = this.questionHistoryDir(id)
    const names = await readdir(dir).catch(() => [] as string[])
    const name = names.filter((n) => n.startsWith(`v${version}-`) && n.endsWith('.topic')).sort().at(-1)
    return name === undefined ? undefined : join(dir, name)
  }

  /**
   * 修改讨论的主题（D-73，原 editQuestion，TK-131）：只替换 `## 讨论记录` 之前的部分，讨论记录区原样保留；
   * 同一次写入里以 author 的身份追加一条「已更新主题（v<n>）：<reason>」留言；旧版本先存入 history（不入仓库）。
   * - md：`content` 是新的主题全文；
   * - html：`files` 是完整的 topic 目录内容（须含 index.html，整体替换旧目录）；正文主题位置写自动摘要，frontmatter 记 `topicFormat: html`；
   * - md 与 html 可互相切换；旧的 text 主题（D-151 起不能再写入）被改掉时，整个 topic 目录一起存进历史；
   * - reason 必填；已定论（settled）的讨论也允许更新（用来写最终结论）。
   */
  async updateTopic(
    id: string,
    author: string,
    input: TopicUpdateInput,
    reason: string,
    opts: {
      /** 这个版本的来源（D-74）：记在讨论上，被替换时随旧版本存进历史 */
      source?: TopicSource
      /** 不追加「已更新主题」留言、不写事件（主题随仓库文件更新时用：不发通知） */
      silent?: boolean
      /** 允许空的 md 主题（仓库里的文件是空的） */
      allowEmpty?: boolean
      /** 同一次写入里顺带修改讨论的其他字段（绑定状态等）；抛错则整次更新作废 */
      patch?: (doc: Discussion) => void
    } = {}
  ): Promise<Discussion> {
    if (!reason.trim()) throw new Error('必须附修改原因 reason（说明改了什么、为什么）')
    if (input.format !== 'md' && input.format !== 'html') throw new Error('主题格式只支持 md / html')
    if (input.format === 'md' && !opts.allowEmpty && !input.content.trim()) throw new Error('主题不能为空')
    // 先校验并读入文件（不涉及任何落盘），失败时讨论一字不改
    const files = input.format === 'html' ? ('loaded' in input ? input.loaded : await loadTopicFiles(input.files)) : undefined
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readDiscussion(id)
      const parts = splitDiscussionBody(doc.body)
      if (!parts) throw new Error(`讨论 ${id} 的正文格式异常（缺少“${DISCUSSION_LOG_HEADING}”标题），不能修改主题`)
      const prevFormat = doc.topicFormat ?? 'md'
      let next: string
      if (files) {
        const main = topicMainOf(files)
        next = topicSummary((files.find((f) => f.path === main) as { data: Buffer }).data.toString('utf8'))
      } else {
        next = input.format === 'md' ? input.content.replace(/\r\n/g, '\n').trim() : ''
        if (prevFormat === 'md' && next === parts.question) throw new Error('新的主题与当前内容相同，没有修改')
        // md 主题里不能有会被当成「讨论记录」起点的内容（如未闭合的代码块、单独一行的同名标题），否则正文无法再切分
        if (splitDiscussionBody(`${next}\n\n${parts.log}`)?.question !== next) throw new Error(`主题内容里有单独一行的“${DISCUSSION_LOG_HEADING}”标题或未闭合的代码块，无法作为讨论主题`)
      }
      const prev = doc.questionVersion ?? 1
      const version = prev + 1
      const now = new Date()
      // 先保存旧版本（失败则不改讨论）：v<被替换的版本号>-<时间戳>.md 是该版本的元数据与正文（html / 旧的 text 为摘要），它们另存整个 topic 目录
      const hist = this.questionHistoryDir(id)
      await mkdir(hist, { recursive: true })
      const stamp = now.toISOString().replace(/[-:.]/g, '')
      const topicDir = this.topicDir(id)
      if (prevFormat !== 'md' && (await dirExists(topicDir))) await copyTopicDir(topicDir, join(hist, `v${prev}-${stamp}.topic`))
      await writeFileAtomic(
        join(hist, `v${prev}-${stamp}.md`),
        serializeDoc(stripUndefined({ version: prev, editedAt: now.toISOString(), editedBy: author, reason: reason.trim(), format: prevFormat, source: doc.topicSource }), parts.question)
      )
      if (files) {
        await mkdir(join(this.discussionsDir, id), { recursive: true })
        await replaceTopicDir(topicDir, files)
        doc.topicFormat = 'html'
      } else {
        await removeTopicDir(topicDir)
        delete doc.topicFormat
      }
      const prior = `${next}\n\n${parts.log.trimEnd()}\n`
      const note = { at: formatMinute(now), author, body: questionEditedText(version, reason) }
      doc.body = opts.silent ? prior : `${prior}\n### ${note.at} · ${author}\n\n${note.body}\n`
      doc.questionVersion = version
      doc.updatedAt = now.toISOString()
      if (opts.source) doc.topicSource = opts.source
      else delete doc.topicSource
      opts.patch?.(doc)
      if (opts.silent) await this.saveDiscussion(path, doc)
      else await this.saveDiscussion(path, doc, [{ actor: author, kind: 'discussion_replied', ref: id, text: `更新讨论 ${id} 的主题（v${version}）：${reason.trim()}` }], { prior, added: [note], merge: true })
      return withPending(doc)
    })
  }

  /** 旧名：修改问题陈述 = 更新 md 主题（discussion_edit_question 别名）。 */
  editQuestion(id: string, author: string, question: string, reason: string): Promise<Discussion> {
    return this.updateTopic(id, author, { format: 'md', content: question }, reason)
  }

  /** 主题的历史版本（被改掉的旧版本），按版本号升序；没有修改过返回空数组。 */
  async questionHistory(id: string): Promise<QuestionVersion[]> {
    await this.readDiscussion(id) // 讨论不存在时报错
    let names: string[]
    try {
      names = await readdir(this.questionHistoryDir(id))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const out: QuestionVersion[] = []
    for (const n of names.filter((x) => /^v\d+-.*\.md$/.test(x))) {
      const { meta, body } = parseDoc<{ version: number; editedAt: string; editedBy: string; reason: string; format?: string; source?: TopicSource }>(await readFile(join(this.questionHistoryDir(id), n), 'utf8'))
      out.push({
        version: Number(meta.version),
        editedAt: String(meta.editedAt),
        editedBy: String(meta.editedBy),
        reason: String(meta.reason ?? ''),
        question: body.trim(),
        ...(meta.format === 'html' || meta.format === 'text' ? { format: meta.format } : {}),
        ...(meta.source ? { source: meta.source } : {})
      })
    }
    return out.sort((a, b) => a.version - b.version)
  }

  async setDiscussionStatus(id: string, actor: string, status: DiscussionStatus): Promise<Discussion> {
    if (status === 'closed') throw new Error('关闭讨论必须填写原因：请用 replyDiscussion(status="closed") 并在正文里写原因')
    await this.assertReviewStatus(id, status)
    const wasSettled = status === 'settled' ? (await this.getDiscussion(id)).status === 'settled' : true
    if (status === 'settled') await this.beforeSettle?.(id, actor)
    const d = await this.setDiscussionStatusRaw(id, actor, status)
    await this.reconcileBlocked()
    if (!wasSettled && d.status === 'settled') await this.runAfterSettle(d, actor, '')
    return d
  }

  private async setDiscussionStatusRaw(id: string, actor: string, status: DiscussionStatus): Promise<Discussion> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readDiscussion(id)
      doc.status = status
      doc.updatedAt = new Date().toISOString()
      await this.saveDiscussion(path, doc, [{
        actor,
        kind: 'discussion_status',
        ref: id,
        text: `讨论 ${id} 状态变为 ${status}`,
        action: { type: 'discussion_status', to: status }
      }])
      return doc
    })
  }

  /**
   * Pin / 取消 Pin（持久化在讨论 frontmatter，所有窗口一致）。加锁 + 原子写；不改 updatedAt（Pin 不是讨论内容的变化）；
   * 状态没有变化时不写文件也不写事件。只由用户界面调用，没有对应的 MCP 工具。
   */
  async setDiscussionPinned(id: string, actor: string, pinned: boolean): Promise<Discussion> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readDiscussion(id)
      if ((doc.pinned ?? false) === pinned) return doc
      if (pinned) doc.pinned = true
      else delete doc.pinned
      await this.saveDiscussion(path, doc, [{ actor, kind: 'discussion_pin', ref: id, text: `讨论 ${id} ${pinned ? '已 Pin' : '已取消 Pin'}`, action: { type: 'discussion_pin', pinned } }])
      return doc
    })
  }

  /**
   * 在看板锁内修改讨论的字段（D-74：绑定状态 repoPath / repoDraft / repoBase / repoSeen 等）。
   * 不追加留言、不写事件；fn 抛错则不落盘；touch = 同时更新 updatedAt。
   */
  async patchDiscussion(id: string, fn: (doc: Discussion) => void, opts: { touch?: boolean } = {}): Promise<Discussion> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readDiscussion(id)
      fn(doc)
      if (opts.touch) doc.updatedAt = new Date().toISOString()
      await this.saveDiscussion(path, doc)
      return withPending(doc)
    })
  }

  /** 当前主题：md 返回全文；html 返回 topic 目录（内容由调用方读取）；text（旧数据，只读，D-151）返回 topic 目录与原文全文。 */
  async currentTopic(id: string): Promise<CurrentTopic> {
    const d = await this.getDiscussion(id)
    if (d.topicFormat === 'html') return { format: 'html', dir: this.topicDir(id) }
    if (d.topicFormat === 'text') return { format: 'text', dir: this.topicDir(id), content: (await readTextTopicFile(this.topicDir(id))) ?? '' }
    return { format: 'md', content: splitDiscussionBody(d.body)?.question ?? '' }
  }

  /**
   * 旧的 text 主题的原文（只读，D-151 起不能再写入）：version 缺省 = 当前版本；给了历史版本号则读该版本在 history 里的 topic 副本。
   * 该版本不是 text 格式、或副本 / 主文件不存在返回 undefined（讨论不存在时报错）。
   */
  async textTopic(id: string, version?: number): Promise<string | undefined> {
    const d = await this.getDiscussion(id)
    if (version === undefined || version === (d.questionVersion ?? 1)) return d.topicFormat === 'text' ? readTextTopicFile(this.topicDir(id)) : undefined
    const dir = await this.topicVersionDir(id, version)
    return dir === undefined ? undefined : readTextTopicFile(dir)
  }

  async subscribe(id: string, session: string): Promise<Discussion> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readDiscussion(id)
      if (!doc.subscribers.includes(session)) {
        doc.subscribers = [...doc.subscribers, session]
        doc.updatedAt = new Date().toISOString()
        await this.saveDiscussion(path, doc)
      }
      return doc
    })
  }

  async getDiscussion(id: string): Promise<Discussion> {
    return (await this.readDiscussion(id)).doc
  }

  // ---------- 讨论已读状态（TK-306） ----------

  /** 读已读状态；文件不存在或损坏（首次启用）时按迁移规则初始化并落盘：现有讨论除 needs-user 外都视为已读。须在锁内调用。 */
  private async loadReads(): Promise<DiscussionReads> {
    const text = await readFile(this.readsFile, 'utf8').catch(() => undefined)
    const parsed = text === undefined ? null : parseReadsFile(text)
    if (parsed) return parsed
    const reads = initialReads(await this.listDiscussions())
    await writeFileAtomic(this.readsFile, serializeReadsFile(reads))
    return reads
  }

  async discussionReads(): Promise<DiscussionReads> {
    await mkdir(this.discussionsDir, { recursive: true })
    return withLock(this.lockFile, () => this.loadReads())
  }

  /** 标为已读（读到当前最新 agent 消息，不回退）；返回状态是否变化。 */
  async markDiscussionRead(id: string): Promise<boolean> {
    return this.updateRead(id, readValueAfterMarkRead)
  }

  /** 标为未读（退回到最新 agent 消息之前）；返回状态是否变化。 */
  async markDiscussionUnread(id: string): Promise<boolean> {
    return this.updateRead(id, (d) => readValueAfterMarkUnread(d))
  }

  private async updateRead(id: string, next: (d: Discussion, current: number | undefined) => number): Promise<boolean> {
    await mkdir(this.discussionsDir, { recursive: true })
    return withLock(this.lockFile, async () => {
      const { doc } = await this.readDiscussion(id)
      const reads = await this.loadReads()
      const value = next(doc, reads[id])
      if (reads[id] === value) return false
      await writeFileAtomic(this.readsFile, serializeReadsFile({ ...reads, [id]: value }))
      return true
    })
  }

  async listDiscussions(status?: DiscussionStatus): Promise<Discussion[]> {
    const files = await this.listFiles(this.discussionsDir, 'D')
    const all = (
      await Promise.all(
        files.map(async (f) => {
          try {
            const { meta, body } = parseDoc<DiscussionMeta>(await readFile(join(this.discussionsDir, f), 'utf8'))
            if (typeof meta.id !== 'string' || meta.id === '' || typeof meta.title !== 'string') return undefined // 半截文件：跳过（TK-54）
            return { ...meta, body } as Discussion
          } catch {
            return undefined
          }
        })
      )
    ).filter((d) => d !== undefined)
    const logs = this.events.timeline()?.discussionLogs()
    return all
      .filter((d) => status === undefined || d.status === status)
      .map((d) => withPending({ ...d, body: this.withLog(d.body, logs?.get(d.id)) }))
      .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)))
  }

  // ---------- 阶段（Roadmap，P-n，TK-182） ----------

  private async readPhase(id: string): Promise<{ path: string; doc: Phase }> {
    const path = await this.findFile(this.phasesDir, 'P', id)
    if (path === undefined) throw new Error(`阶段 ${id} 不存在`)
    const { meta, body } = parseDoc<Omit<Phase, 'goal'>>(await readFile(path, 'utf8'))
    return { path, doc: { ...meta, goal: body.trim() } }
  }

  private async savePhase(path: string, p: Phase): Promise<void> {
    const { goal, ...meta } = p
    await writeFileAtomic(path, serializeDoc(stripUndefined(meta), `${goal.trim()}\n`))
  }

  async listPhases(status?: PhaseStatus): Promise<Phase[]> {
    const files = await this.listFiles(this.phasesDir, 'P')
    const all = await Promise.all(
      files.map(async (f) => {
        const { meta, body } = parseDoc<Omit<Phase, 'goal'>>(await readFile(join(this.phasesDir, f), 'utf8'))
        return { ...meta, goal: body.trim() } as Phase
      })
    )
    return sortPhases(all.filter((p) => status === undefined || p.status === status))
  }

  async getPhase(id: string): Promise<Phase> {
    return (await this.readPhase(id)).doc
  }

  async createPhase(input: { title: string; goal: string; actor: string; order?: number; targetDate?: string; status?: 'planned' | 'active'; autoAdvance?: boolean }): Promise<Phase> {
    const title = input.title.trim()
    if (!title) throw new Error('阶段标题不能为空')
    await mkdir(this.phasesDir, { recursive: true })
    return withLock(this.lockFile, async () => {
      const existing = await this.listPhases()
      const status = input.status ?? 'planned'
      if (status === 'active') this.assertNoOtherActive(existing, undefined)
      const n = await this.nextNumber(this.phasesDir, 'P')
      const id = `P-${n}`
      const now = new Date().toISOString()
      const p: Phase = {
        id,
        title,
        status,
        order: input.order ?? Math.max(0, ...existing.map((x) => x.order)) + 1,
        ...(input.targetDate ? { targetDate: normalizeTargetDate(input.targetDate) } : {}),
        ...(status === 'active' ? { startedAt: now } : {}),
        ...(input.autoAdvance ? { autoAdvance: true } : {}),
        createdAt: now,
        updatedAt: now,
        goal: input.goal
      }
      await this.savePhase(join(this.phasesDir, `${id}-${slugify(title)}.md`), p)
      await this.events.append({ actor: input.actor, kind: 'phase_updated', ref: id, text: `创建阶段 ${id}：${title}${status === 'active' ? '（进行中）' : ''}${input.autoAdvance ? '（完成后自动进入下一阶段）' : ''}` })
      return p
    })
  }

  /** 批量归属前的校验：整理任务号（去重、去空白）；有不存在的任务号就整体拒绝（不做部分归属）。 */
  async validateTaskIds(ids: readonly string[]): Promise<string[]> {
    const uniq = [...new Set(ids.map((x) => x.trim()).filter((x) => x !== ''))]
    const known = new Set((await this.listTasks()).map((t) => t.id))
    const missing = uniq.filter((id) => !known.has(id))
    if (missing.length > 0) throw new Error(`任务不存在：${missing.join('、')}（整体未执行，请核对任务号）`)
    return uniq
  }

  /**
   * 把任务批量归属到阶段（TK-231）：每个任务的 phase 设为该阶段，进展记录各追加一条「阶段 … → P-n」。
   * 已在该阶段的任务跳过。任务号须全部存在（先校验）。返回实际挪动的与本来就在该阶段的任务号。
   */
  async assignTasksToPhase(phaseId: string, ids: readonly string[], actor: string): Promise<{ moved: string[]; already: string[] }> {
    await this.getPhase(phaseId)
    const list = await this.validateTaskIds(ids)
    const moved: string[] = []
    const already: string[] = []
    for (const id of list) {
      if ((await this.getTask(id)).phase === phaseId) {
        already.push(id)
        continue
      }
      await this.updateTask(id, actor, { phase: phaseId })
      moved.push(id)
    }
    return { moved, already }
  }

  /** 同一时间最多一个 active 阶段：已有别的 active 阶段则拒绝，并提示先完成它。 */
  private assertNoOtherActive(phases: readonly Phase[], selfId: string | undefined): void {
    const other = phases.find((p) => p.status === 'active' && p.id !== selfId)
    if (other) throw new Error(`已有进行中的阶段 ${other.id}《${other.title}》：同一时间只能有一个 active 阶段，请先把它完成（status=done）再开始新阶段`)
  }

  async updatePhase(
    id: string,
    actor: string,
    patch: { title?: string; goal?: string; order?: number; status?: PhaseStatus; targetDate?: string; summary?: string; autoAdvance?: boolean; completionNotifiedAt?: string | null }
  ): Promise<Phase> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readPhase(id)
      const trace: string[] = []
      const now = new Date()
      if (patch.title !== undefined) {
        const t = patch.title.trim()
        if (!t) throw new Error('阶段标题不能为空')
        if (t !== doc.title) {
          trace.push(`标题「${doc.title}」→「${t}」`)
          doc.title = t
        }
      }
      if (patch.goal !== undefined && patch.goal.trim() !== doc.goal) {
        doc.goal = patch.goal
        trace.push('修改阶段目标')
      }
      if (patch.order !== undefined && patch.order !== doc.order) {
        trace.push(`顺序 ${doc.order} → ${patch.order}`)
        doc.order = patch.order
      }
      if (patch.targetDate !== undefined) {
        const next = patch.targetDate === '' ? undefined : normalizeTargetDate(patch.targetDate)
        if (next !== doc.targetDate) {
          trace.push(`目标日期 ${doc.targetDate ?? '无'} → ${next ?? '无'}`)
          if (next) doc.targetDate = next
          else delete doc.targetDate
        }
      }
      if (patch.summary !== undefined && patch.summary !== (doc.summary ?? '')) {
        if (patch.summary.trim()) doc.summary = patch.summary
        else delete doc.summary
        trace.push('更新阶段小结')
      }
      if (patch.autoAdvance !== undefined && patch.autoAdvance !== (doc.autoAdvance === true)) {
        trace.push(`完成后自动进入下一阶段：${patch.autoAdvance ? '开启' : '关闭'}`)
        if (patch.autoAdvance) doc.autoAdvance = true
        else delete doc.autoAdvance
      }
      if (patch.status !== undefined && patch.status !== doc.status) {
        if (patch.status === 'active') this.assertNoOtherActive(await this.listPhases(), id)
        trace.push(`状态 ${doc.status} → ${patch.status}`)
        if (patch.status === 'active') {
          doc.startedAt ??= now.toISOString()
          delete doc.completionNotifiedAt
          // 接续一个"完成后自动进入下一阶段"且已通知 architect 核对的已完成阶段：记一笔 autoAdvance，并消耗该标记（避免之后手动开始被误记）
          const prev = (await this.listPhases()).find((x) => x.id !== id && x.status === 'done' && x.autoAdvance === true && x.completionNotifiedAt !== undefined)
          if (prev) {
            trace.push(`自动进入（autoAdvance，接续 ${prev.id}）`)
            const pr = await this.readPhase(prev.id)
            delete pr.doc.completionNotifiedAt
            await this.savePhase(pr.path, pr.doc)
          }
        }
        if (patch.status === 'done') doc.doneAt = now.toISOString()
        doc.status = patch.status
      }
      if (patch.completionNotifiedAt !== undefined) {
        if (patch.completionNotifiedAt === null) delete doc.completionNotifiedAt
        else doc.completionNotifiedAt = patch.completionNotifiedAt
      }
      if (trace.length > 0 || patch.completionNotifiedAt !== undefined) {
        doc.updatedAt = now.toISOString()
        await this.savePhase(path, doc)
      }
      if (trace.length > 0) await this.events.append({ actor, kind: 'phase_updated', ref: id, text: `更新阶段 ${id}：${trace.join('，')}` })
      return doc
    })
  }

  // ---------- 任务 ----------

  private async readTask(id: string): Promise<{ path: string; doc: Task }> {
    const path = await this.findFile(this.tasksDir, 'TK', id)
    if (path === undefined) throw new Error(`任务 ${id} 不存在`)
    const { meta, body } = parseDoc<TaskMeta & LegacyDispatchMeta>(await readFile(path, 'utf8'))
    return { path, doc: this.withComments(toTask(meta, body), this.events.timeline()?.taskComments(id).get(id)) }
  }

  /** 留言存在数据库里（TK-559）；数据库里没有时用文件里的，规则同 {@link withLog}。 */
  private withComments(t: Task, comments: TaskComment[] | undefined): Task {
    return comments && comments.length > 0 ? { ...t, comments } : t
  }

  /** 保存任务，连同相应的事件一起提交；commentNo = 第一条事件记的就是这条留言，合成一条。 */
  private async saveTask(path: string, t: Task, events: readonly NewEvent[] = [], commentNo?: number): Promise<FlagshipEvent[]> {
    const { body, ...meta } = t
    const db = this.events.timeline()
    if (!db) return this.events.commit(events.map((event) => ({ event })), { path, content: serializeDoc(stripUndefined(meta), body) })

    const stored = new Map((db.taskComments(t.id).get(t.id) ?? []).map((c) => [c.n, c]))
    const records: NewItem[] = []
    for (const c of t.comments ?? []) {
      const old = stored.get(c.n)
      if (!old) {
        const { n, at, author, body: text, replyTo, delivery, ack } = c
        records.push({ record: { object: t.id, no: n, author, body: text, log: { at, ...(delivery !== undefined ? { delivery } : {}), ...(ack ? { ack } : {}) }, ...(replyTo !== undefined ? { replyToNo: replyTo } : {}) }, ts: parseEntryTime(at)?.toISOString(), ...(n === commentNo ? { event: events[0] } : {}) })
      } else if (c.delivery !== undefined && c.delivery !== old.delivery) db.setDelivery(t.id, c.n, c.delivery)
    }
    // 留个空的 comments 表示留言在数据库里，也保持字段的先后（导出时与原文件一致）
    if (meta.comments) meta.comments = []
    const rest = (commentNo !== undefined ? events.slice(1) : events).map((event) => ({ event }))
    return this.events.commit([...records, ...rest], { path, content: serializeDoc(stripUndefined(meta), body) })
  }

  async createTask(input: Parameters<BoardStore['createTaskRaw']>[0]): Promise<Task> {
    const t = await this.createTaskRaw(input)
    return this.afterChange(t)
  }

  private async createTaskRaw(input: {
    title: string
    body: string
    priority: Priority
    createdBy: string
    /** 难度级别（D-40）：1 最难、5 最简单；缺省按 3 */
    level?: TaskLevel
    /** 每天时段（TK-103），可选 */
    schedule?: TaskSchedule
    /** 依赖的任务号（TK-127），可选 */
    dependsOn?: string[]
    /** 所属阶段（TK-182），可选；不指定 = "随时"通道 */
    phase?: string
    /** architect 自己执行（D-79）：创建即 in_progress、负责人为 createdBy，不经过派单 */
    selfAssign?: boolean
    /** 全量测试建的修复任务（仅 app 创建） */
    testFix?: TestFixInfo
    /** 回应的用户输入 seq（D-96 M3） */
    inputSeq?: number
    /** 关联的讨论（D-95 B，TK-468）：D-n 列表，必须存在 */
    discussions?: string[]
    /** 资源声明（TK-544）：开工前就要的互斥资源 */
    resources?: TaskResourceClaim[]
    /** 所属父任务 TK-n：建成它的子任务 */
    parentId?: string
    /** 传了（true / false 都算）就是父任务：true = 尝试性，合回前必须由用户确认 */
    tentative?: boolean
    /** 已经有改动的分支（直改转为任务，D-122）：拿到任务号后、任务写入前调用，返回分支名；执行者沿用它 */
    branchFor?: (id: string) => Promise<string>
  }): Promise<Task> {
    await mkdir(this.tasksDir, { recursive: true })
    return withLock(this.lockFile, async () => {
      const parentId = input.parentId?.trim() || undefined
      if (parentId !== undefined || input.tentative !== undefined) this.assertMainTasksAllowed()
      if (parentId !== undefined && input.tentative !== undefined) throw new Error('只有一层：子任务不能同时是父任务，尝试性标记只用于父任务')
      if (input.selfAssign && (parentId !== undefined || input.tentative !== undefined)) throw new Error('父任务和子任务都由 app 派单，不能用 selfAssign')
      if (parentId !== undefined) assertAcceptsSubtask(parentId, await this.listTasks())
      const deps = input.dependsOn?.length ? validateDependsOn(undefined, input.dependsOn, await this.listTasks(), parentId) : []
      // 子任务默认跟着父任务的阶段
      const phaseId = input.phase?.trim() || (parentId !== undefined ? (await this.readTask(parentId)).doc.phase : undefined)
      const phase = phaseId ? await this.assertPhaseExists(phaseId) : undefined
      const discussions = input.discussions?.length ? await this.validateDiscussions(input.discussions) : []
      const resources = normalizeClaims(input.resources ?? [])
      const n = await this.nextNumber(this.tasksDir, 'TK')
      const id = `TK-${n}`
      const branch = await input.branchFor?.(id)
      const now = new Date().toISOString()
      const t: Task = {
        id,
        ...(branch !== undefined ? { branch } : {}),
        title: input.title,
        status: 'todo',
        priority: input.priority,
        createdBy: input.createdBy,
        ...(input.level !== undefined ? { level: input.level } : {}),
        ...(input.schedule ? { schedule: normalizeSchedule(input.schedule) } : {}),
        ...(deps.length > 0 ? { dependsOn: deps } : {}),
        ...(phase ? { phase } : {}),
        ...(input.selfAssign ? { status: 'in_progress' as const, assignee: input.createdBy, selfAssigned: true } : {}),
        ...(input.testFix ? { testFix: input.testFix } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
        ...(input.tentative !== undefined ? { main: { tentative: input.tentative } } : {}),
        ...(discussions.length > 0 ? { discussions } : {}),
        ...(resources.length > 0 ? { resources } : {}),
        createdAt: now,
        updatedAt: now,
        body: `${input.body.trimEnd()}\n\n${TASK_LOG_HEADING}\n${input.selfAssign ? `\n- ${formatMinute(new Date(now))} · ${input.createdBy}：architect 自己执行（selfAssign），不进派单\n` : ''}`
      }
      await this.saveTask(join(this.tasksDir, `${id}-${slugify(input.title)}.md`), t, [{
        actor: input.createdBy,
        kind: 'task_created',
        ref: id,
        ...(input.inputSeq !== undefined ? { inputSeq: input.inputSeq } : {}),
        text: `创建任务：${input.title}${input.selfAssign ? '（architect 自己执行）' : ''}${input.level !== undefined ? `（${levelText(t)}）` : ''}${t.schedule ? `（每天时段 ${formatWindow(t.schedule)}）` : ''}${deps.length > 0 ? `（依赖 ${deps.join(', ')}）` : ''}${phase ? `（阶段 ${phase}）` : ''}${discussions.length > 0 ? `（关联讨论 ${discussions.join(', ')}）` : ''}${parentId !== undefined ? `（${parentId} 的子任务）` : ''}${t.main ? `（${t.main.tentative ? '尝试性' : ''}父任务）` : ''}`
      }])
      if (parentId !== undefined) await this.subtaskAdded(parentId, id, input.createdBy)
      return t
    })
  }

  /** 父任务取消、或验收途中加了子任务，从负责人手里收回的任务；由宿主设置，通知负责人 */
  onTaskWithdrawn?: (id: string, owner: string, why: string) => void
  /** 不能用父任务 / 子任务的原因（没有打开「app 自动合并」）；由宿主设置 */
  mainTasksUnsupported?: () => string | undefined

  private assertMainTasksAllowed(): void {
    const why = this.mainTasksUnsupported?.()
    if (why !== undefined) throw new Error(why)
  }

  /** 父任务下加了子任务：为等子任务而挂起的验收解除（退回等待由 reconcile 处理），之前的用户确认作废。须在锁内调用。 */
  private async subtaskAdded(parentId: string, id: string, actor: string): Promise<void> {
    const { path, doc } = await this.readTask(parentId)
    if (!doc.main) return
    const now = new Date()
    delete doc.main.confirmed
    const others = (await this.listTasks()).filter((t) => t.id !== id)
    const waited = doc.status === 'blocked' && doc.blockedOn?.reason !== undefined && readyToVerify(parentId, others)
    if (waited) {
      delete doc.blockedOn
      doc.status = 'todo'
    }
    doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · ${actor}：加了子任务 ${id}${waited ? '，解除挂起' : ''}\n`
    doc.updatedAt = now.toISOString()
    await this.saveTask(path, doc, [{ actor, kind: 'task_updated', ref: parentId, text: `更新任务 ${parentId}：加了子任务 ${id}` }])
  }

  /** app 内部：在锁内改任务的父任务 / 子任务字段；fn 返回 false = 不改。note 写进展。 */
  async editTask(id: string, actor: string, note: string | undefined, fn: (t: Task, all: readonly Task[]) => boolean | void): Promise<Task> {
    const t = await withLock(this.lockFile, async () => {
      const { path, doc } = await this.readTask(id)
      const from = doc.status
      if (fn(doc, await this.listTasks()) === false) return doc
      const now = new Date()
      if (doc.status === 'todo') unassign(doc, now)
      if (note !== undefined) doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · ${actor}：${note}\n`
      doc.updatedAt = now.toISOString()
      const parts = [...(doc.status !== from ? [`状态 ${from} → ${doc.status}`] : []), ...(note !== undefined ? [note.split('\n')[0]] : [])]
      await this.saveTask(path, doc, parts.length > 0 ? [{ actor, kind: 'task_updated', ref: id, text: `更新任务 ${id}：${parts.join('，')}` }] : [])
      return doc
    })
    return this.afterChange(t)
  }

  /**
   * 确认接受派单（D-32）：task_claim 只用于确认 app 派给自己的任务（in_progress 且负责人是自己）；幂等。
   * 首次确认写 confirmedAt 与分支（暂停后恢复的任务沿用已有分支）。其它情况一律拒绝并说明原因。
   */
  async claimTask(id: string, session: string, branch: string): Promise<Task> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readTask(id)
      if (doc.status !== 'in_progress' || doc.assignee !== session) {
        const why = doc.status === 'todo' ? '尚未派单' : doc.assignee && doc.assignee !== session ? `已派给 ${doc.assignee}` : `状态是 ${doc.status}`
        throw new Error(`${id} 不是派给你的（${why}）：任务由 app 按规则派单，worker 不能自己认领；收到「已派给你」通知后再 task_claim 确认`)
      }
      const now = new Date()
      const resumed = doc.branch !== undefined
      if (doc.confirmedAt === undefined) {
        doc.confirmedAt = now.toISOString()
        doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · ${session}：确认接受派单并开始执行\n`
        doc.updatedAt = now.toISOString()
        doc.branch ??= branch
        await this.saveTask(path, doc, [{ actor: session, kind: 'task_updated', ref: id, text: `确认接受派单 ${id}（分支 ${doc.branch}${resumed ? '，沿用已有分支' : ''}）`, action: { type: 'task_claim' } }])
      } else if (doc.branch === undefined) {
        doc.branch = branch
        await this.saveTask(path, doc)
      }
      return doc
    })
  }

  /** 把 todo 任务派给 worker（D-32，app 代认领）：进入 in_progress、负责人设为该 worker、记 dispatchedAt；worker 用 task_claim 确认。 */
  async dispatchTask(id: string, worker: string, note?: string): Promise<Task> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readTask(id)
      if (doc.status !== 'todo') throw new InvalidTransitionError(id, doc.status, 'in_progress', `任务 ${id} 当前是 ${doc.status}，不能派单`)
      const all = await this.listTasks()
      if (!dependencyState(doc, all).satisfied) throw new Error(`任务 ${id} 的依赖尚未满足，不能派单`)
      if (doc.main && !readyToVerify(id, all)) throw new Error(`父任务 ${id} 要等子任务全部完成后才派单验收`)
      if (doc.phase && isHeldByPhase(doc, await this.listPhases())) throw new Error(`任务 ${id} 属于未来阶段 ${doc.phase}，不能派单`)
      const now = new Date()
      doc.status = 'in_progress'
      doc.assignee = worker
      doc.dispatchedAt = now.toISOString()
      delete doc.confirmedAt
      delete doc.pausedReason
      delete doc.notBefore
      doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · flagship：派给 ${worker}${note ? `（${note}）` : ''}\n`
      doc.updatedAt = now.toISOString()
      await this.saveTask(path, doc, [{ actor: 'flagship', kind: 'task_updated', ref: id, text: `派单 ${id} → ${worker}${note ? `（${note}）` : ''}`, action: { type: 'task_dispatch' } }])
      return doc
    })
  }

  /** 收回未确认的派单（D-32）：2 分钟内没开始执行或唤醒失败；任务回到 todo（保留分支），记下原负责人用于亲和。 */
  async revokeDispatch(id: string, reason: string): Promise<Task | undefined> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readTask(id)
      if (doc.status !== 'in_progress' || !doc.dispatchedAt || doc.confirmedAt) return undefined
      const now = new Date()
      const worker = doc.assignee
      unassign(doc, now)
      doc.status = 'todo'
      doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · flagship：收回派单（${worker ?? '?'}）：${reason}\n`
      doc.updatedAt = now.toISOString()
      await this.saveTask(path, doc, [{ actor: 'flagship', kind: 'task_updated', ref: id, text: `收回派单 ${id}（${worker ?? '?'}）：${reason}`, action: { type: 'task_reclaim' } }])
      return doc
    })
  }

  /**
   * 升级难度（task_escalate，D-40）：worker 发现任务比声明的难，把 level 调小（更难），任务释放回 todo（保留分支），之后由能做该级别的 worker 接手。
   * 不传 level 时调小一级；只能调小，1 级不能再升。
   */
  async escalateTask(id: string, actor: string, input: { reason: string; level?: TaskLevel }): Promise<Task> {
    const reason = input.reason.trim()
    if (!reason) throw new Error('升级难度必须说明原因')
    const escalated = await withLock(this.lockFile, async () => {
      const { path, doc } = await this.readTask(id)
      if (doc.status !== 'in_progress' && doc.status !== 'rejected') throw new Error(`任务 ${id} 当前是 ${doc.status}，只有执行中 / 被打回的任务可以升级难度`)
      const from = levelOf(doc)
      if (from === 1) throw new Error(`${id} 已是 1 级（最难），不能再升级`)
      const to = input.level ?? ((from - 1) as TaskLevel)
      if (!isTaskLevel(to)) throw new Error('level 必须是 1–5 的整数')
      if (to >= from) throw new Error(`升级只能把 level 调小（更难）：当前 ${from} 级，传入 ${to} 级`)
      const now = new Date()
      doc.level = to
      unassign(doc, now)
      doc.status = 'todo'
      doc.pausedReason = `升级难度：${reason}`
      delete doc.notBefore
      doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · ${actor}：升级难度 ${from} 级 → ${to} 级：${reason}\n`
      doc.updatedAt = now.toISOString()
      await this.saveTask(path, doc, [{ actor, kind: 'task_updated', ref: id, text: `升级难度 ${id}：${from} 级 → ${to} 级（${reason}）` }])
      return doc
    })
    return this.afterChange(escalated)
  }

  /**
   * 派单规则的一次性迁移，幂等（没有旧数据就什么都不做），返回处理的任务数：
   * - D-32：清空历史任务上的 `worker`（指定执行者）并在进展记录注明；`claimed` 状态迁成 in_progress；
   * - D-40：complexity / clarity 换算成 level 后删除；仍未结束且 expedite 的任务升为 P0（进展记录注明“D-40：用户在等 → P0”）。
   */
  async migrateDispatch(): Promise<number> {
    return withLock(this.lockFile, async () => {
      const files = await this.listFiles(this.tasksDir, 'TK')
      let n = 0
      for (const f of files) {
        const path = join(this.tasksDir, f)
        const { meta, body } = parseDoc<TaskMeta & LegacyDispatchMeta & { worker?: string }>(await readFile(path, 'utf8'))
        const legacy = meta as TaskMeta & LegacyDispatchMeta & { worker?: string; status: string }
        const hasWorker = legacy.worker !== undefined
        const claimed = (legacy.status as string) === 'claimed'
        const hasLegacyLevel = legacy.complexity !== undefined || legacy.clarity !== undefined || legacy.expedite !== undefined
        if (!hasWorker && !claimed && !hasLegacyLevel) continue
        const now = new Date()
        const lines: string[] = []
        const raw = { ...meta } as TaskMeta & LegacyDispatchMeta & { worker?: string; status: string }
        if (hasWorker) {
          lines.push(`D-32 废弃指定执行者（原 ${raw.worker}），已清空`)
          delete raw.worker
        }
        if (claimed) {
          raw.status = 'in_progress'
          lines.push('D-32 废弃 claimed 状态，已迁为 in_progress')
        }
        if (legacy.expedite === true && !LEGACY_FINISHED.has(raw.status as TaskStatus) && raw.priority !== 'P0') {
          lines.push(`D-40：用户在等 → P0（原 ${raw.priority}）`)
          raw.priority = 'P0'
        }
        const doc = toTask(raw, body)
        for (const l of lines) doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · flagship：${l}\n`
        await this.saveTask(path, doc)
        n += 1
      }
      return n
    })
  }

  async updateTask(id: string, actor: string, patch: Parameters<BoardStore['updateTaskRaw']>[2]): Promise<Task> {
    const t = await this.updateTaskRaw(id, actor, patch)
    return this.afterChange(t)
  }

  private async updateTaskRaw(
    id: string,
    actor: string,
    patch: {
      status?: TaskStatus
      note?: string
      conflicts?: string[]
      priority?: Priority
      title?: string
      /** 难度级别（D-40） */
      level?: TaskLevel
      /** 释放（in_progress / rejected → todo）时的最早调度时间（ISO） */
      notBefore?: string
      /** 每天时段（TK-103）：设置；null 清除；不传不变 */
      schedule?: TaskSchedule | null
      /** 跳过每天时段的本次等待到这个时间（TK-613，仅 app）；重新设置每天时段时自然去掉 */
      skipScheduleUntil?: string
      /** 依赖的任务号（TK-127）：整体替换；空数组清除；不传不变 */
      dependsOn?: string[]
      /** 所属阶段（TK-182）：P-n；空字符串清除（= "随时"通道）；不传不变 */
      phase?: string
      /** 挂起（status=blocked）时等待的讨论与原因；任务已是 blocked 时可单独传来整体替换（TK-159） */
      waitFor?: { discussions?: string[]; resources?: string[]; reason?: string; note?: string }
      lastRejection?: Rejection
      reviewNote?: string
      mergeCommit?: string
      /** 请求合并时记下的子仓库改动：整体替换（同时清掉上次的放行理由）；null 清除 */
      subRepoChanges?: SubRepoChange[] | null
      subRepoWaiver?: string
      /** 关联的讨论（D-95 B，TK-468）：整体替换；空数组清除；不传不变 */
      discussions?: string[]
      /** 把还没开工的普通任务改成这个父任务的子任务 */
      parentId?: string
      /** 尝试性标记；还没开工的普通任务传了就变成父任务。改回普通（true → false）只有用户可以 */
      tentative?: boolean
      /** 资源声明（TK-492）：整体替换；空数组 / null 清除（= 默认共享）；不传不变 */
      resources?: TaskResourceClaim[] | null
      /** 解除挂起回 todo 时刷新释放时间（TK-492：资源恢复后优先派回原负责人，等待期从此刻算起） */
      refreshAffinity?: boolean
    }
  ): Promise<Task> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readTask(id)
      const from = doc.status
      if (patch.status !== undefined && patch.status !== from) {
        assertTransition(doc, patch.status)
        if (doc.main) {
          if (patch.status === 'review' && !readyToVerify(id, await this.listTasks())) throw new Error(`父任务 ${id} 还有没完成的子任务，不能请求合并`)
          if (patch.status === 'merged' && needsConfirm(doc)) throw new Error(`${id} 是尝试性的父任务，要等用户在确认讨论里选「合回」，不能直接合回主工作分支`)
          if (patch.status === 'done') throw new Error(`${id} 是父任务：验收通过后用 merge_request 合回主工作分支，不能直接标为已完成`)
        }
        if (patch.status === 'blocked') {
          // 挂起（TK-159）：保留分支与指定执行者、清空负责人；条件至少一项（前置任务 / 讨论 / 原因）
          const wf = await this.normalizeWaitFor(patch.waitFor)
          const deps = patch.dependsOn !== undefined ? validateDependsOn(id, patch.dependsOn, await this.listTasks(), doc.parentId) : (doc.dependsOn ?? [])
          assertBlockedCondition(id, deps, wf)
          if (wf.discussions?.length || wf.resources?.length || wf.reason || wf.note) doc.blockedOn = wf
          else delete doc.blockedOn
          unassign(doc, new Date())
        } else if (from === 'blocked') {
          if (patch.status === 'todo' && doc.blockedOn?.note) doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(new Date())} · ${actor}：挂起时的说明：${doc.blockedOn.note}\n`
          delete doc.blockedOn // 解除挂起 / 取消：清除等待条件
        }
        if (patch.status === 'todo' && from !== 'blocked') {
          // 释放（暂停）：必须附原因；保留 branch 与指定执行者，清空负责人（TK-88）。
          const reason = requireReleaseReason(id, patch.note)
          const nb = parseNotBefore(patch.notBefore) // 空字符串 = 不设
          doc.pausedReason = reason
          if (nb) doc.notBefore = nb
          else delete doc.notBefore
          unassign(doc, new Date())
        }
        doc.status = patch.status
        if (patch.status === 'review') doc.reviewed = true
        if (patch.status === 'merged') {
          delete doc.rejectionCount
          doc.mergedAt = new Date().toISOString()
        }
        if ((patch.status === 'merged' || patch.status === 'done') && doc.doneDuringPhase === undefined) {
          // 记下完成时的 active 阶段（只用于阶段小结统计）
          const active = activePhase(await this.listPhases())
          if (active) doc.doneDuringPhase = active.id
        }
      }
      if (patch.waitFor !== undefined && !(patch.status === 'blocked' && from !== 'blocked')) {
        if (doc.status !== 'blocked') throw new Error(`任务 ${id} 当前是 ${doc.status}，waitFor 只能在挂起（status=blocked）时设置`)
        const wf = await this.normalizeWaitFor(patch.waitFor)
        assertBlockedCondition(id, doc.dependsOn ?? [], wf)
        if (wf.discussions?.length || wf.resources?.length || wf.reason || wf.note) doc.blockedOn = wf
        else delete doc.blockedOn
      }
      // 单独修改 / 清除 notBefore（TK-104）：只在任务处于 todo 时允许；空字符串清除；非 todo 明确报错，不静默忽略。
      // 与"释放"同时传的 notBefore 已在上面处理（status 发生了 → todo 的迁移）。
      const releasing = patch.status === 'todo' && from !== 'todo' && from !== 'blocked'
      const fromNotBefore = doc.notBefore
      if (patch.notBefore !== undefined && !releasing) {
        if (doc.status !== 'todo') throw new Error(`任务 ${id} 当前是 ${doc.status}，只有 todo 状态的任务可以单独修改 notBefore（进行中的任务请用 status=todo 释放并附 notBefore）`)
        const nb = parseNotBefore(patch.notBefore)
        if (nb) doc.notBefore = nb
        else delete doc.notBefore
      }
      if (patch.conflicts !== undefined) doc.conflicts = patch.conflicts
      if (patch.lastRejection !== undefined) {
        doc.lastRejection = patch.lastRejection
        doc.rejectionCount = (doc.rejectionCount ?? 0) + 1
      }
      if (patch.reviewNote !== undefined) doc.reviewNote = patch.reviewNote
      if (patch.mergeCommit !== undefined) {
        doc.mergeCommit = patch.mergeCommit
        delete doc.mergeUnknown
      }
      if (patch.subRepoChanges !== undefined) {
        if (patch.subRepoChanges) doc.subRepoChanges = patch.subRepoChanges
        else delete doc.subRepoChanges
        delete doc.subRepoWaiver
      }
      if (patch.subRepoWaiver !== undefined) doc.subRepoWaiver = patch.subRepoWaiver
      const now = new Date()
      const trace: string[] = []
      const fromPriority = doc.priority
      if (patch.priority !== undefined && patch.priority !== fromPriority) {
        doc.priority = patch.priority
        trace.push(`优先级 ${fromPriority} → ${patch.priority}`)
      }
      const fromTitle = doc.title
      const nextTitle = patch.title?.trim()
      if (patch.title !== undefined && nextTitle === '') throw new Error('标题不能为空')
      if (nextTitle !== undefined && nextTitle !== fromTitle) {
        doc.title = nextTitle
        trace.push(`标题「${fromTitle}」→「${nextTitle}」`)
      }
      if (patch.level !== undefined) {
        if (!isTaskLevel(patch.level)) throw new Error('level 必须是 1–5 的整数（1 最难）')
        if (patch.level !== levelOf(doc)) trace.push(`级别 ${levelOf(doc)} → ${patch.level}`)
        doc.level = patch.level
      }
      if (doc.notBefore !== fromNotBefore && !releasing) {
        trace.push(`notBefore ${fromNotBefore ?? '无'} → ${doc.notBefore ?? '无'}`)
      }
      if (patch.schedule !== undefined) {
        const fromSchedule = doc.schedule
        const next = patch.schedule === null ? undefined : normalizeSchedule(patch.schedule)
        if (JSON.stringify(next) !== JSON.stringify(fromSchedule)) {
          if (next) doc.schedule = next
          else delete doc.schedule
          const show = (s: TaskSchedule | undefined): string => (s ? `${formatWindow(s)}${s.tz ? `（${s.tz}）` : ''}` : '无')
          trace.push(`每天时段 ${show(fromSchedule)} → ${show(next)}${fromSchedule?.skipUntil ? '（取消本次跳过）' : ''}`)
        }
      }
      if (patch.skipScheduleUntil !== undefined && doc.schedule) doc.schedule = { ...doc.schedule, skipUntil: patch.skipScheduleUntil }
      if (patch.resources !== undefined) {
        const show = (c: TaskResourceClaim[] | undefined): string => (c && c.length > 0 ? c.map((x) => `${x.resource}:${x.mode === 'exclusive' ? '独占' : '共享'}`).join(', ') : '默认（共享）')
        const next = normalizeClaims(patch.resources ?? [])
        if (JSON.stringify(next) !== JSON.stringify(doc.resources ?? [])) {
          trace.push(`资源声明 ${show(doc.resources)} → ${show(next)}`)
          if (next.length > 0) doc.resources = next
          else delete doc.resources
        }
      }
      if (patch.refreshAffinity && doc.status === 'todo' && doc.lastAssignee) doc.unassignedAt = new Date().toISOString()
      if (patch.tentative !== undefined) {
        const line = await this.applyTentative(doc, patch.tentative, actor)
        if (line) trace.push(line)
      }
      let addedTo: string | undefined
      if (patch.parentId !== undefined && patch.parentId.trim() !== doc.parentId) {
        addedTo = await this.applyParent(doc, patch.parentId.trim(), patch.dependsOn)
        trace.push(`改成 ${addedTo} 的子任务`)
      }
      if (patch.dependsOn !== undefined) {
        const fromDeps = doc.dependsOn ?? []
        const next = validateDependsOn(id, patch.dependsOn, await this.listTasks(), doc.parentId)
        if (JSON.stringify(next) !== JSON.stringify(fromDeps)) {
          if (next.length > 0) doc.dependsOn = next
          else delete doc.dependsOn
          trace.push(`依赖 ${fromDeps.join(', ') || '无'} → ${next.join(', ') || '无'}`)
        }
      }
      const fromDiscussions = doc.discussions ?? []
      if (patch.discussions !== undefined) {
        const next = await this.validateDiscussions(patch.discussions)
        if (JSON.stringify(next) !== JSON.stringify(fromDiscussions)) {
          if (next.length > 0) doc.discussions = next
          else delete doc.discussions
          trace.push(`关联讨论 ${fromDiscussions.join(', ') || '无'} → ${next.join(', ') || '无'}`)
        }
      }
      if (patch.phase !== undefined) {
        const next = patch.phase.trim() === '' ? undefined : await this.assertPhaseExists(patch.phase.trim())
        if (next !== doc.phase) {
          trace.push(`阶段 ${doc.phase ?? '无（随时）'} → ${next ?? '无（随时）'}`)
          delete doc.phaseReleased
          if (next) doc.phase = next
          else delete doc.phase
        }
      }
      if (patch.note !== undefined) trace.push(patch.note.trim())
      const paused = from === 'blocked' && doc.status === 'todo' ? stillPaused(doc, now) : ''
      if (paused) trace.push(paused.slice(1))
      // 派单后负责人的第一次动作（更新 / 备注）也视为已开始执行（D-32）
      if (doc.dispatchedAt && !doc.confirmedAt && doc.assignee === actor && doc.status === 'in_progress') doc.confirmedAt = now.toISOString()
      for (const line of trace) {
        doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · ${actor}：${line}\n`
      }
      doc.updatedAt = now.toISOString()
      const parts: string[] = []
      if (doc.status !== from) parts.push(`状态 ${from} → ${doc.status}${doc.status === 'blocked' ? `（挂起：${waitingText(doc)}）` : ''}${doc.status === 'todo' && from !== 'blocked' ? `（释放：${doc.pausedReason ?? ''}${doc.notBefore ? `；${doc.notBefore} 之前不派` : ''}）` : ''}`)
      if (doc.priority !== fromPriority) parts.push(`优先级 ${fromPriority} → ${doc.priority}`)
      if (doc.notBefore !== fromNotBefore && !releasing) parts.push(doc.notBefore ? `notBefore → ${doc.notBefore}` : '清除 notBefore')
      if (doc.title !== fromTitle) parts.push('修改标题')
      if (patch.level !== undefined) parts.push('修改级别')
      if (patch.dependsOn !== undefined && trace.some((l) => l.startsWith('依赖 '))) parts.push('修改依赖')
      if (patch.note !== undefined) parts.push('追加进展')
      if (patch.conflicts !== undefined) parts.push('更新冲突文件')
      if (JSON.stringify(doc.discussions ?? []) !== JSON.stringify(fromDiscussions)) parts.push('修改关联讨论')
      if (patch.tentative !== undefined) parts.push(`${doc.main?.tentative ? '尝试性' : '普通'}父任务`)
      if (addedTo !== undefined) parts.push(`改成 ${addedTo} 的子任务`)
      await this.saveTask(path, doc, [{
        actor,
        kind: 'task_updated',
        ref: id,
        text: `更新任务 ${id}：${parts.join('，') || '无变化'}`,
        ...(doc.status !== from ? { action: { type: 'task_status', from, to: doc.status } as const } : {})
      }])
      if (addedTo !== undefined) await this.subtaskAdded(addedTo, id, actor)
      return doc
    })
  }

  /** 改尝试性标记，或把还没开工的普通任务变成父任务；返回进展说明，没有变化返回 undefined。须在锁内调用。 */
  private async applyTentative(doc: Task, tentative: boolean, actor: string): Promise<string | undefined> {
    if (doc.main) {
      if (doc.main.tentative === tentative) return undefined
      if (!tentative && actor !== USER_AUTHOR) throw new Error(`${doc.id} 是尝试性的父任务，只有用户可以改回普通`)
      const step = mainStepOf(doc, await this.listTasks())
      if (step === 'landing' || step === 'merged' || step === 'cancelled') throw new Error(`父任务 ${doc.id} ${step === 'landing' ? '正在合回主工作分支' : '已收尾'}，不能再改尝试性标记`)
      doc.main.tentative = tentative
      return tentative ? '改为尝试性：合回主工作分支前要由用户确认' : '改为普通：验收通过后自动合回主工作分支'
    }
    this.assertMainTasksAllowed()
    if (doc.parentId !== undefined) throw new Error(`${doc.id} 是 ${doc.parentId} 的子任务，尝试性标记只用于父任务`)
    if (!isUntouched(doc)) throw new Error(`${doc.id} 已经开工，不能再改成父任务`)
    doc.main = { tentative }
    return `改为${tentative ? '尝试性' : ''}父任务`
  }

  /** 把还没开工的普通任务改成子任务；返回父任务号。须在锁内调用。 */
  private async applyParent(doc: Task, parentId: string, dependsOn: readonly string[] | undefined): Promise<string> {
    this.assertMainTasksAllowed()
    if (parentId === '' || doc.parentId !== undefined) throw new Error(`${doc.id} ${doc.parentId === undefined ? '不是子任务' : `已经是 ${doc.parentId} 的子任务，不能改到别处`}`)
    if (doc.main) throw new Error(`${doc.id} 是父任务，不能再做别人的子任务（只有一层）`)
    if (!isUntouched(doc)) throw new Error(`${doc.id} 已经开工，不能再改成子任务`)
    const all = await this.listTasks()
    assertAcceptsSubtask(parentId, all)
    const outside = all.filter((t) => t.dependsOn?.includes(doc.id) && t.parentId !== parentId)
    if (outside.length > 0) throw new Error(`${outside.map((t) => t.id).join('、')} 依赖 ${doc.id}，外面的任务不能依赖子任务：先把它们的依赖改成父任务 ${parentId}`)
    validateDependsOn(doc.id, dependsOn ?? doc.dependsOn ?? [], all, parentId)
    doc.parentId = parentId
    return parentId
  }

  /**
   * 追加一条留言（TK-130）：提交合并（review）及之后的状态拒绝，被打回（rejected）重新开放。
   * replyTo 必须是已有的用户留言序号（回复即视为该条已处理）；只给了 inputSeq、且它就是这里的一条用户留言时，等同于回复那条。
   * 写 task_commented 事件（界面据此刷新）；input = 用户在主入口发的，这条留言同时就是主入口的那条输入。返回的 seq 是它的编号。
   */
  async addComment(id: string, author: string, body: string, opts: { replyTo?: number; inputSeq?: number; delivery?: string; ack?: boolean; input?: MainInput } = {}): Promise<{ task: Task; comment: TaskComment; seq: number }> {
    const text = body.trim()
    if (!text) throw new Error('留言不能为空')
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.readTask(id)
      if (!canComment(doc.status)) throw new Error(commentClosedReason(id, doc.status))
      const list = doc.comments ?? []
      const own = opts.inputSeq === undefined ? undefined : this.events.timeline()?.objectsOf(opts.inputSeq).find((o) => o.object === id)?.no
      const replyTo = opts.replyTo ?? (list.find((c) => c.n === own)?.author === USER_AUTHOR ? own : undefined)
      if (replyTo !== undefined) {
        const target = list.find((c) => c.n === replyTo)
        if (!target) throw new Error(`任务 ${id} 没有留言 #${replyTo}`)
        if (target.author !== USER_AUTHOR) throw new Error(`留言 #${replyTo} 不是用户留言，replyTo 只能指向用户留言`)
      }
      const now = new Date()
      const comment: TaskComment = {
        n: Math.max(0, ...list.map((c) => c.n)) + 1,
        at: formatMinute(now),
        author,
        body: text,
        ...(replyTo !== undefined ? { replyTo } : {}),
        ...(opts.delivery ? { delivery: opts.delivery } : {}),
        ...(opts.ack ? { ack: true } : {})
      }
      doc.comments = [...list, comment]
      doc.updatedAt = now.toISOString()
      const saved = await this.saveTask(path, doc, [opts.input ? { ...inputEvent(id, opts.input), entryNo: comment.n } : {
        actor: author,
        kind: 'task_commented',
        ref: id,
        action: { type: 'task_comment', no: comment.n, ...(replyTo !== undefined ? { replyTo } : {}) },
        ...(opts.inputSeq !== undefined ? { inputSeq: opts.inputSeq } : {}),
        ...(opts.ack ? { ack: true } : {}),
        text: `${author === USER_AUTHOR ? '用户' : author} 在 ${id} 留言 #${comment.n}${replyTo !== undefined ? `（回复 #${replyTo}）` : ''}`
      }], comment.n)
      return { task: doc, comment, seq: (saved[0] as FlagshipEvent).seq }
    })
  }

  /** 更新某条用户留言的投递状态文案（只改元数据，不写事件）。 */
  async setCommentDelivery(id: string, n: number, delivery: string): Promise<void> {
    await withLock(this.lockFile, async () => {
      const { path, doc } = await this.readTask(id)
      const c = doc.comments?.find((x) => x.n === n)
      if (!c || c.delivery === delivery) return
      c.delivery = delivery
      await this.saveTask(path, doc)
    })
  }

  /** 认领时：把"待认领后送达"的留言标为已随认领送达。 */
  async markCommentsDelivered(id: string, to: string): Promise<void> {
    await withLock(this.lockFile, async () => {
      const { path, doc } = await this.readTask(id)
      let changed = false
      for (const c of doc.comments ?? []) {
        if (c.author === USER_AUTHOR && c.delivery === DELIVERY_PENDING) {
          c.delivery = `已随认领送达 ${to}`
          changed = true
        }
      }
      if (changed) await this.saveTask(path, doc)
    })
  }

  /** 回填合并信息（存量 merged 任务）：只改元数据，不写进展与事件。 */
  async recordMergeInfo(id: string, info: { mergeCommit?: string; mergeUnknown?: boolean }): Promise<void> {
    await withLock(this.lockFile, async () => {
      const { path, doc } = await this.readTask(id)
      if (doc.status !== 'merged') return
      if (info.mergeCommit !== undefined) {
        doc.mergeCommit = info.mergeCommit
        delete doc.mergeUnknown
      } else if (info.mergeUnknown) doc.mergeUnknown = true
      await this.saveTask(path, doc)
    })
  }

  /**
   * merged → released（app 内部）：一次加锁迁移多个任务，只写一条合并的发布事件（按 TK-45 规则折叠显示）。
   * 返回实际迁移的任务号；已不是 merged 的任务跳过。
   */
  async markReleased(ids: string[], actor: string, releaseBranch: string, shortSha: string): Promise<string[]> {
    return withLock(this.lockFile, async () => {
      const done: string[] = []
      const now = new Date()
      for (const id of ids) {
        const { path, doc } = await this.readTask(id)
        if (doc.status !== 'merged') continue
        doc.status = 'released'
        doc.releasedAt = now.toISOString()
        delete doc.mergeUnknown
        doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · ${actor}：已发布到 ${releaseBranch}（${shortSha}）\n`
        doc.updatedAt = now.toISOString()
        await this.saveTask(path, doc)
        done.push(id)
      }
      if (done.length > 0) {
        await this.events.append({ actor, kind: 'release', text: `${done.length} 个任务已发布到 ${releaseBranch}（${shortSha}）：${done.join('、')}` })
      }
      return done
    })
  }

  /** 阶段必须存在；返回规范化的编号。 */
  private async assertPhaseExists(id: string): Promise<string> {
    if (!/^P-\d+$/.test(id)) throw new Error(`阶段编号格式应为 P-n：${id}`)
    await this.readPhase(id)
    return id
  }

  /** 校验并规范化关联讨论（TK-468）：格式 D-n、必须存在、去重。 */
  private async validateDiscussions(raw: readonly string[]): Promise<string[]> {
    if (raw.every((r) => r.trim() === '')) return []
    return normalizeDiscussionIds(raw, new Set((await this.listDiscussions()).map((d) => d.id)))
  }

  /** 规范化 waitFor：去重、校验讨论存在；reason、note 去首尾空白。 */
  private async normalizeWaitFor(wf: { discussions?: string[]; resources?: string[]; reason?: string; note?: string } | undefined): Promise<{ discussions?: string[]; resources?: string[]; reason?: string; note?: string }> {
    const discussions = [...new Set((wf?.discussions ?? []).map((d) => d.trim()).filter(Boolean))]
    if (discussions.length > 0) {
      const known = new Set((await this.listDiscussions()).map((d) => d.id))
      for (const d of discussions) if (!known.has(d)) throw new Error(`关联的讨论 ${d} 不存在`)
    }
    const resources = [...new Set((wf?.resources ?? []).map((r) => r.trim()).filter(Boolean))]
    for (const r of resources) if (!/^(XR|MX|CD)-\d+$/.test(r)) throw new Error(`waitFor.resources 应为独占申请编号 XR-n、互斥资源编号 MX-n 或条件资源编号 CD-n：${r}`)
    const reason = wf?.reason?.trim()
    const note = wf?.note?.trim()
    return { ...(note ? { note } : {}), ...(discussions.length > 0 ? { discussions } : {}), ...(resources.length > 0 ? { resources } : {}), ...(reason ? { reason } : {}) }
  }

  /** 任务 / 讨论变更后统一对账；返回最新的任务（对账可能刚刚把它挂起或解除）。 */
  private async afterChange(t: Task): Promise<Task> {
    const changed = await this.reconcileBlocked()
    return changed.includes(t.id) ? this.getTask(t.id) : t
  }

  /** 记下已请 Architect 核对过挂起原因；不改 updatedAt，「多久没变化」照旧从上次改动算。 */
  async markReasonChecked(id: string, at: string, noted?: string): Promise<void> {
    await withLock(this.lockFile, async () => {
      const { path, doc } = await this.readTask(id)
      if (doc.status !== 'blocked' || !doc.blockedOn) return
      doc.blockedOn = { ...doc.blockedOn, checkedAt: at, ...(noted ? { noted: [...new Set([...(doc.blockedOn.noted ?? []), noted])] } : {}) }
      await this.saveTask(path, doc, [])
    })
  }

  /**
   * 自动挂起与解除（TK-159）：todo 且依赖未完成 → blocked；blocked 且依赖已合并 / 完成、关联讨论已定论 → todo。
   * 在任务 / 讨论变更的钩子里调用，app 启动时再全量检查一次。返回状态发生变化的任务号。
   */
  async reconcileBlocked(actor = 'flagship'): Promise<string[]> {
    return withLock(this.lockFile, async () => {
      const mains = await this.reconcileMains(actor)
      const tasks = await this.listTasks()
      if (!tasks.some((t) => t.status === 'blocked' || (t.status === 'todo' && t.dependsOn?.length))) return mains
      const needDiscussions = tasks.some((t) => t.status === 'blocked' && t.blockedOn?.discussions?.length)
      const actions = planBlockedReconcile(tasks, needDiscussions ? await this.listDiscussions() : [])
      const changed = mains
      for (const a of actions) {
        const { path, doc } = await this.readTask(a.id)
        const now = new Date()
        if (a.to === 'note') {
          doc.blockedOn = { ...doc.blockedOn, noted: [...new Set([...(doc.blockedOn?.noted ?? []), ...(a.noted ?? [])])] }
        } else {
          doc.status = a.to
          if (a.to === 'todo') delete doc.blockedOn
        }
        doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · ${actor}：${a.note}${a.to === 'todo' ? stillPaused(doc, now) : ''}\n`
        doc.updatedAt = now.toISOString()
        await this.saveTask(path, doc, [{ actor, kind: 'task_updated', ref: a.id, text: a.to === 'note' ? `任务 ${a.id} 挂起条件部分满足（${a.note}）` : `更新任务 ${a.id}：状态 ${a.to === 'blocked' ? 'todo → blocked' : 'blocked → todo'}（${a.note}）`, ...(a.to === 'note' ? {} : { action: { type: 'task_status', from: a.to === 'blocked' ? 'todo' : 'blocked', to: a.to } as const }) }])
        if (a.to !== 'note') changed.push(a.id)
      }
      return changed
    })
  }

  /** 父任务与子任务之间跟着变的状态；返回改动的任务号。须在锁内调用。 */
  private async reconcileMains(actor: string): Promise<string[]> {
    const actions = planMainReconcile(await this.listTasks())
    for (const a of actions) {
      const { path, doc } = await this.readTask(a.id)
      const now = new Date()
      const from = doc.status
      const owner = from === 'in_progress' || from === 'rejected' || from === 'review' ? doc.assignee : undefined
      if (a.to === 'todo') {
        unassign(doc, now)
        if (doc.main) delete doc.main.confirmed
      }
      const said = a.to === 'todo' ? noteSuffix(doc) : ''
      delete doc.blockedOn
      doc.status = a.to
      doc.body = `${doc.body.trimEnd()}\n\n- ${formatMinute(now)} · ${actor}：${a.note}${said}\n`
      doc.updatedAt = now.toISOString()
      await this.saveTask(path, doc, [{ actor, kind: 'task_updated', ref: a.id, text: `更新任务 ${a.id}：状态 ${from} → ${a.to}（${a.note}）`, action: { type: 'task_status', from, to: a.to } }])
      if (owner !== undefined) this.onTaskWithdrawn?.(a.id, owner, a.note)
    }
    return actions.map((a) => a.id)
  }

  async getTask(id: string): Promise<Task> {
    return (await this.readTask(id)).doc
  }

  // ---------- StoragePort（D-108 M0）：按 id 新建或整体覆盖，不做业务校验；加看板锁，不要在已持锁的方法里调用 ----------

  /** 已有文件就覆盖原文件，没有就按 `<id>-<slug>.md` 新建（与 create* 的命名一致）。 */
  private async pathFor(dir: string, prefix: 'D' | 'TK' | 'P', id: string, title: string): Promise<string> {
    return (await this.findFile(dir, prefix, id)) ?? join(dir, `${id}-${slugify(title)}.md`)
  }

  async putDiscussion(d: Discussion): Promise<void> {
    await mkdir(this.discussionsDir, { recursive: true })
    await withLock(this.lockFile, async () => {
      this.events.timeline()?.dropRecords(d.id)
      await this.saveDiscussion(await this.pathFor(this.discussionsDir, 'D', d.id, d.title), d)
    })
  }

  async putTask(t: Task): Promise<void> {
    await mkdir(this.tasksDir, { recursive: true })
    await withLock(this.lockFile, async () => {
      this.events.timeline()?.dropRecords(t.id)
      await this.saveTask(await this.pathFor(this.tasksDir, 'TK', t.id, t.title), t)
    })
  }

  async putPhase(p: Phase): Promise<void> {
    await mkdir(this.phasesDir, { recursive: true })
    await withLock(this.lockFile, async () => this.savePhase(await this.pathFor(this.phasesDir, 'P', p.id, p.title), p))
  }

  async appendEvent(e: NewEvent): Promise<void> {
    await this.events.append(e)
  }

  async listTasks(status?: TaskStatus): Promise<Task[]> {
    const files = await this.listFiles(this.tasksDir, 'TK')
    const all = (
      await Promise.all(
        files.map(async (f) => {
          try {
            const { meta, body } = parseDoc<TaskMeta & LegacyDispatchMeta>(await readFile(join(this.tasksDir, f), 'utf8'))
            // 半截文件（外部写入恰好被读到 truncate 后的中间态）：缺关键字段就跳过，绝不按默认状态建任务——否则会被派单引擎立刻派掉（TK-54）
            if (typeof meta.id !== 'string' || meta.id === '' || typeof meta.title !== 'string') return undefined
            return toTask(meta, body)
          } catch {
            return undefined // YAML 损坏同理：这次列表先不显示，等写入方写完整后自然出现
          }
        })
      )
    ).filter((t) => t !== undefined)
    const comments = this.events.timeline()?.taskComments()
    return all
      .filter((t) => status === undefined || t.status === status)
      .map((t) => this.withComments(t, comments?.get(t.id)))
      .sort((a, b) => Number(a.id.slice(3)) - Number(b.id.slice(3)))
  }
}
