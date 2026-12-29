import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join, resolve, sep } from 'node:path'
import { attachmentMarkdown, ALLOWED_IMAGE_MIME, extOfMime, MAX_ATTACHMENTS_PER_MESSAGE, mimeOfPath, validateAttachment } from '../../shared/attachments'
import type { OpenProjects } from '../../shared/ipc'
import type { Attachment, ConfigTarget, FlagshipEvent, ReplyTo } from '../../shared/types'
import { canComment } from '@flagship/board-core'
import { commentClosedReason } from '../../shared/comments'
import { repoFileMessagePrefix } from '../../shared/discussionRepo'
import { fileMessagePrefix, fileRefTitle, isBindableFile, previewKindByExt } from '../../shared/fileRefs'
import { previewProjectFile } from '../files/projectFiles'
import { resolveProjectFile } from '../files/projectFiles'
import { subRepoOf } from '../files/subRepos'
import { isIgnoredFile } from '../files/fileTreeFs'
import { IGNORED_NO_DISCUSSION, SUB_REPO_NO_DISCUSSION } from '../../shared/fileRefs'
import { phaseMessagePrefix, objectKindOf, ROADMAP_REF, roadmapMessagePrefix, type MentionObjectKind } from '../../shared/mentionObject'
import { parseMentionTargets, type MentionTargets } from '../../shared/mentions'
import { isReplyable, mergeReplyMentions, replyRecipient, replyToOf, withReplyPrefix } from '../../shared/reply'
import { canMoveInput, inputMovedNotice, movedInputs } from '../../shared/moveInput'
import { buildRouting, directRoutes, findTriageUnforwarded, findUndelivered, UNDELIVERED_MS } from '../../shared/routing'
import { UNDELIVERED_CHECK_MS, USER, APP_EVENT_ACTOR, errMsg } from './constants'
import { attachmentSection } from '../../shared/attachments'
import { APP_ACTOR } from '../../shared/actors'
import { JEV_KEY_NAME } from '../../shared/jev'
import { DEFAULT_JEV_CONFIDENCE, DEFAULT_TRIAGE_ROUTER, JEV_ROUTE_TIMEOUT_MS } from '../../shared/triageRouter'
import { appendJevUsage, triageUsageFile } from '../cost/jevUsage'
import { createJevClient, explicitKind, JEV_MODEL, type JevFetch } from '../project/jevRouter'
import { buildAgentEntries } from '../project/agents'
import { cleanControl } from '../project/triageBridge'
import { routeWithJev } from '../project/jevTriage'
import { projectFileRoot } from './integration'
import { directMessage, inputKey, inputSeqOfKey, targetMarkOf } from '../project/directInput'
import { activeSessionNames, switchedOnText, switchOn } from '../../shared/roleSwitches'

/** 限额休眠 triage 时，只重新入队这段时间内发出的未转发输入（更早的由「未送达」告警与手动重发处理）。 */
export const REQUEUE_WINDOW_MS = 30 * 60_000
import type { NewItem } from '../store/timeline/timelineDb'
import type { ProjectContext, WindowId } from './types'
import type { AppController } from '../appController'

/** UserInputService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
/**
 * 追问直达的收件人（D-96 M4）：带引用、被回复消息的发送者是本项目里 triage 以外的会话，
 * 且输入没有别的 @ 指名、Monitor / scheduler 配置对象或 skill（`/名字`）时返回它；否则 undefined（照常分诊）。
 */
export function replyDirectRecipient(
  ctx: Pick<ProjectContext, 'sessionNames' | 'triageName'>,
  text: string,
  o: { replyTo?: ReplyTo; mentions: readonly string[]; configTargets: readonly ConfigTarget[] }
): string | undefined {
  if (!o.replyTo || o.configTargets.length > 0 || text.trimStart().startsWith('/')) return undefined
  const to = replyRecipient(o.replyTo.actor, ctx.sessionNames)
  if (to === undefined || to === ctx.triageName) return undefined
  return o.mentions.length === 1 && o.mentions[0] === to ? to : undefined
}

export type UserInputServiceHost = Pick<AppController, 'bindings' | 'contexts' | 'deps' | 'hibernate' | 'injectorFor' | 'quota' | 'requireBound' | 'wakeSession' | 'replyDiscussion' | 'addTaskComment' | 'settingsOps'>

/** 用户输入：发送 / 移动与转发 / 图片附件 / 丢失检测与重发（TK-31 / TK-57 / TK-136） */
export class UserInputService {
  private checkingUndelivered = false
  undeliveredTimer: ReturnType<typeof setInterval> | undefined

  private readonly h: UserInputServiceHost
  /** 各项目最近一次 Jev 路由的 promise（串行，保持输入顺序） */
  private readonly jevChain = new Map<string, Promise<void>>()
  /** 各项目 triage 连续 idle 的起点（TK-518 兜底转发的宽限期据此计算；非 idle 时清除） */
  private readonly triageIdleSince = new Map<string, number>()

  constructor(h: UserInputServiceHost) {
    this.h = h
  }

  /**
   * 用户在主入口发消息。replyToSeq（TK-147）：回复主入口里的某条消息——app 生成引用快照（原文前 200 字）写进 user_input.replyTo，
   * 原消息发送者是本项目会话时把它并入 mentions（等同于 @ 它，triage 原样转发），来自 app / 用户自己的照常交 triage 分诊；
   * 转发给 triage 的文本带 `[回复 #seq …]` 引用前缀。
   */
  async sendUserInput(windowId: WindowId, text: string, attachments: Attachment[] = [], replyToSeq?: number): Promise<void> {
    await this.sendUserInputTo(this.h.requireBound(windowId), text, attachments, replyToSeq)
  }

  /** 同 {@link sendUserInput}，按项目上下文发送；返回写入的 user_input 事件 seq。 */
  async sendUserInputTo(ctx: ProjectContext, text: string, attachments: Attachment[] = [], replyToSeq?: number): Promise<number> {
    const checked = this.checkAttachments(ctx, attachments)
    let replyTo: ReplyTo | undefined
    if (replyToSeq !== undefined) {
      const original = (await ctx.events.list()).find((e) => e.seq === replyToSeq)
      if (!original || !isReplyable(original)) throw new Error(`消息 #${replyToSeq} 不存在或不能回复`)
      replyTo = replyToOf(original)
    }
    // @ 解析（含 Monitor / scheduler 交 architect，TK-149）；回复对象并入收件人（去重，回复对象在前，TK-147）
    const targets = await this.mentionTargetsOf(ctx, text)
    const configTargets = targets.configTargets
    const mentions = mergeReplyMentions(replyTo ? replyRecipient(replyTo.actor, activeSessionNames(ctx.cfg, ctx.sessionNames)) : undefined, targets.recipients)
    this.h.hibernate.noteUserMessage(ctx.cfg.slug) // 发消息重置项目空闲计时（TK-353）
    const event = await ctx.events.append({
      actor: USER,
      kind: 'user_input',
      text,
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(configTargets.length > 0 ? { configTargets } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(checked.length > 0 ? { attachments: checked } : {})
    }, { objects: await this.configObjects(ctx, configTargets, 'mention') })
    for (const m of mentions) this.h.wakeSession(ctx, m) // @ 的收件人先唤醒，triage 转发时已就绪
    this.deliverInput(ctx, text, event.seq, { replyTo, mentions, attachments: checked, configTargets })
    return event.seq
  }

  /**
   * 把一条主入口用户输入交出去（TK-467）：默认写进 triage 会话由它分诊（Haiku 模式，原路径不变）；
   * 全局设置选了 Jev 且有 key，并且输入不带明确标记（@ 会话 / Monitor / scheduler、回复、skill 等）时，先问 Jev 选收件人——
   * 置信度够就由 app 直接投递并记 routed 事件，不够 / 出错 / 超时回落给 triage。同一项目的 Jev 路由串行，保持输入顺序。
   */
  private deliverInput(ctx: ProjectContext, text: string, seq: number, o: { replyTo?: ReplyTo; mentions: readonly string[]; attachments: readonly Attachment[]; configTargets: readonly ConfigTarget[] }): void {
    if (this.isDirect(ctx)) return this.handOver(ctx, text, seq, o)
    // Jev 选收件人期间开关可能打开，所以到这一步才决定走哪条路
    const viaTriage = (): void => this.handOver(ctx, text, seq, o)
    // 追问直达（D-96 M4）：回复 agent 的消息且没有别的 @ / 配置对象 / skill 时，直接投递给被回复消息的发送者，Haiku / Jev 两种模式都不再分诊
    const direct = replyDirectRecipient(ctx, text, o)
    if (direct !== undefined) return void this.deliverDirect(ctx, direct, text, seq, o.attachments, o.replyTo, '回复直达')
    const settings = this.h.deps.settings
    const key = this.h.settingsOps.readSecrets()[JEV_KEY_NAME]
    if ((settings.triageRouter ?? DEFAULT_TRIAGE_ROUTER) !== 'jev' || !key) return viaTriage()
    if (explicitKind({ text, mentions: [...o.mentions], configTargets: [...o.configTargets], ...(o.replyTo ? { replyTo: { seq: o.replyTo.seq } } : {}) })) return viaTriage()
    const prev = this.jevChain.get(ctx.cfg.slug) ?? Promise.resolve()
    const next = prev.then(() => this.routeViaJev(ctx, text, seq, o.attachments, key, viaTriage)).catch((e: unknown) => {
      console.error('[Jev 路由] 处理失败，回落 triage：', errMsg(e))
      viaTriage()
    })
    this.jevChain.set(ctx.cfg.slug, next)
  }

  /** 本项目是否打开了「消息直达 Architect」（TK-555）。 */
  private isDirect(ctx: ProjectContext): boolean {
    return switchOn(ctx.cfg, 'directToArchitect')
  }

  /**
   * 把一条已记账的用户输入交出去：默认写进 triage 会话由它转发；打开「消息直达 Architect」后由 app 直接送达——
   * 有 @ / 回复对象时逐个送给它们，没有就送给 architect；收件人忙碌时也立即写出，没送达的落盘（TK-555）。
   */
  private handOver(ctx: ProjectContext, text: string, seq: number, o: { replyTo?: ReplyTo; mentions: readonly string[]; attachments?: readonly Attachment[]; configTargets?: readonly ConfigTarget[] }): void {
    if (!this.isDirect(ctx)) return ctx.bridge.userInput(withReplyPrefix(text, o.replyTo), seq, o.mentions, o.attachments, o.configTargets)
    const names = activeSessionNames(ctx.cfg, ctx.sessionNames)
    const live = new Set(Object.values(names))
    const wanted = o.mentions.filter((m) => live.has(m))
    const to = wanted.length > 0 ? wanted : names['architect'] === undefined ? [] : [names['architect']]
    const message = directMessage(seq, text, o)
    for (const name of to) {
      this.h.wakeSession(ctx, name)
      this.h.injectorFor(ctx, name).enqueueOnce(inputKey(seq), message, { immediate: true })
    }
  }

  /** 还没写给收件人的用户输入（直接送达的队列）：编号 → 仍在等的收件人。 */
  private queuedDirect(ctx: ProjectContext): Map<number, string[]> {
    const out = new Map<number, string[]>()
    for (const [name, inj] of ctx.injectors) {
      for (const key of inj.keys({ immediateOnly: true })) {
        const seq = inputSeqOfKey(key)
        if (seq !== undefined) out.set(seq, [...(out.get(seq) ?? []), name])
      }
    }
    return out
  }

  /** 没有任何处理记录、也不在直接送达队列里的输入（直接投递到讨论 / 任务的不经转发，不算）。 */
  private async unhandledInputs(ctx: ProjectContext, match: (e: FlagshipEvent) => boolean): Promise<FlagshipEvent[]> {
    const events = await ctx.events.list()
    const handled = new Set(events.filter((e) => e.inputSeq !== undefined && !['input_resent', 'error'].includes(e.kind)).map((e) => e.inputSeq))
    const queued = this.queuedDirect(ctx)
    return events.filter((e) => e.kind === 'user_input' && !(e.targetRef !== undefined && e.mentions === undefined) && !handled.has(e.seq) && directRoutes(e).length === 0 && !queued.has(e.seq) && match(e))
  }

  /** 停用 triage 的收尾（TK-555）：还没写给它的输入由 app 直接送达；返回它手上是否已经没有未转发的输入。 */
  async drainTriage(ctx: ProjectContext): Promise<boolean> {
    const waiting = new Map(ctx.bridge.takeQueuedInputs().map((q) => [q.seq, q.text]))
    if (waiting.size > 0) {
      const events = await ctx.events.list()
      const { routes } = buildRouting(events)
      for (const e of events) {
        const queued = waiting.get(e.seq)
        if (e.kind === 'user_input' && queued !== undefined && !routes.has(e.seq)) await this.reinject(ctx, e, targetMarkOf(queued, e.text))
      }
    }
    return (await this.unhandledInputs(ctx, (e) => ctx.bridge.writtenAt(e.seq) !== undefined)).length === 0
  }

  /**
   * triage 已停止：打开开关之前发的、它收到了却没转发的输入由 app 直接送达。
   * 「是否写给过 triage」只在内存里，收尾中途重启过 app 就不知道了，所以按时间线判断：近 30 分钟内、没有任何处理记录的都算。
   */
  async takeOverTriage(ctx: ProjectContext, now: number = Date.now()): Promise<void> {
    await this.drainTriage(ctx)
    const events = await ctx.events.list()
    const on = events.findLast((e) => e.kind === 'session_status' && e.text.startsWith(switchedOnText('directToArchitect')))?.seq ?? 0
    const unhandled = await this.unhandledInputs(ctx, (e) => e.seq < on && now - Date.parse(e.ts) < REQUEUE_WINDOW_MS)
    for (const e of unhandled) await this.reinject(ctx, e)
  }

  /** app 直接把输入投递给某会话（不经 triage）：唤醒、排队注入，并记一条 routed 事件（时间线上显示「→ 收件人」）。 */
  private deliverDirect(ctx: ProjectContext, name: string, text: string, seq: number, attachments: readonly Attachment[], replyTo: ReplyTo | undefined, summary: string): Promise<void> {
    this.h.wakeSession(ctx, name)
    this.h.injectorFor(ctx, name).enqueueOnce(`input:${seq}`, `[input #${seq}]\n${withReplyPrefix(`用户消息：${cleanControl(text)}${attachmentSection(attachments)}`, replyTo)}`)
    return ctx.events.append({ actor: APP_ACTOR, kind: 'routed', text: `→ ${name}: ${summary}`, inputSeq: seq }).then(() => undefined, (e: unknown) => console.error('[直达投递] 写入 routed 事件失败：', errMsg(e)))
  }

  private async routeViaJev(ctx: ProjectContext, text: string, seq: number, attachments: readonly Attachment[], key: string, viaTriage: () => void): Promise<void> {
    const note = (reason: string): void => {
      viaTriage()
      ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text: `Jev 路由回落 triage（输入 #${seq}）：${reason}` }).catch((e: unknown) => console.error('[Jev 路由] 写入回落事件失败：', errMsg(e)))
    }
    const roster = buildAgentEntries(ctx.cfg, ctx.sessionNames, [], [])
      .filter((e) => e.role === 'architect' || e.role === 'task-manager')
      .map((e) => ({ name: e.name, duty: e.duty }))
    if (roster.length === 0) return note('没有可选的收件人会话')
    const events = await ctx.events.list()
    const routes = buildRouting(events).routes
    const recent = events
      .filter((e) => e.kind === 'user_input' && e.seq < seq)
      .slice(-3)
      .map((e) => ({ text: e.text, recipients: (routes.get(e.seq) ?? []).map((r) => r.target).filter((t) => t !== '') }))
    const board = (await ctx.board.listTasks()).filter((t) => !['merged', 'released', 'done', 'cancelled'].includes(t.status)).map((t) => ({ id: t.id, title: t.title }))
    const fetchFn: JevFetch = this.h.deps.jevFetch ?? ((url, init) => fetch(url, init))
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
    const settings = this.h.deps.settings
    const outcome = await routeWithJev(
      {
        router: createJevClient({ fetch: fetchFn, apiKey: () => key, sleep, maxRetries: 0 }),
        threshold: settings.jevConfidence ?? DEFAULT_JEV_CONFIDENCE,
        timeoutMs: JEV_ROUTE_TIMEOUT_MS,
        onUsage: (u, o) =>
          appendJevUsage(triageUsageFile(this.h.deps.paths.projectDir(ctx.cfg.slug)), {
            t: new Date().toISOString(),
            slug: ctx.cfg.slug,
            purpose: 'triage',
            model: JEV_MODEL,
            inputTokens: u.inputTokens,
            costUsd: u.costUsd ?? 0,
            result: o.kind,
            ...(o.kind === 'fallback' ? { reason: o.reason } : {}),
            inputSeq: seq
          }),
        schedule: this.h.deps.jevSchedule ?? ((fn, ms) => {
          const t = setTimeout(fn, ms)
          return () => clearTimeout(t)
        })
      },
      { text },
      { roster, recent, board }
    )
    if (outcome.kind === 'fallback') return note(outcome.reason)
    if (this.isDirect(ctx)) return viaTriage() // 选择期间打开了「消息直达 Architect」：改走直接送达
    const name = outcome.recipient
    this.h.wakeSession(ctx, name)
    this.h.injectorFor(ctx, name).enqueueOnce(`input:${seq}`, `[input #${seq}]\n用户消息：${cleanControl(text)}${attachmentSection(attachments)}`)
    await ctx.events.append({ actor: APP_ACTOR, kind: 'routed', text: `→ ${name}: 由 Jev 路由，confidence ${outcome.confidence.toFixed(2)}`, inputSeq: seq })
  }

  /**
   * 主入口 @ 讨论 / 任务 / 阶段后发送（TK-230）：一条消息只对应一个对象，不经 triage 分诊（目标对象就在本项目）。
   * - 讨论：以用户身份回复（与详情面板同一路径：needs-user → answered、triage 转给订阅者）；
   * - 任务：留言（任务已提交合并 / 收尾后留言关闭，拒绝）；
   * - 阶段：消息交 architect（首行 `[关于阶段 P-n]`，经 triage 原样转发，与 @ monitor / scheduler 同机制）。
   * - 计划任务 / Monitor：交 architect 调整它（TK-560）。
   * viaMention = 在输入框里用 @ 选中的；点「回复」、在详情里发的不传，正文里不出现 @（TK-561）。
   * 主入口时间线记一条 user_input（带 targetRef），界面显示目标角标；发到讨论、任务的，它同时就是那里的回复或留言，只存一份（TK-560）。图片以「附件：」小节附在正文后（路径供 agent 读取）。
   */
  async sendToObject(windowId: WindowId, kind: MentionObjectKind | ConfigTarget['kind'], id: string, text: string, attachments: Attachment[] = [], viaMention = false): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    const checked = this.checkAttachments(ctx, attachments)
    const ref = id.toUpperCase()
    if (kind === 'monitor' || kind === 'scheduler') return this.sendToConfig(ctx, kind, ref, text, checked)
    if (objectKindOf(ref) !== kind) throw new Error(`编号 ${id} 与类型 ${kind} 不符`)
    const body = text + attachmentMarkdown(checked)
    const via = viaMention ? { viaMention: true as const } : {}
    if (kind === 'discussion') {
      await ctx.board.getDiscussion(ref)
      await this.h.replyDiscussion(windowId, ref, body, undefined, { text, attachments: checked, ...via })
    } else if (kind === 'task') {
      const task = await ctx.board.getTask(ref)
      if (!canComment(task.status)) throw new Error(commentClosedReason(ref, task.status))
      await this.h.addTaskComment(windowId, ref, body, { text, attachments: checked, ...via })
    } else {
      await ctx.board.getPhase(ref)
      const architect = ctx.sessionNames['architect']
      if (architect === undefined) throw new Error('项目里没有 architect 会话，无法转交阶段消息')
      this.h.hibernate.noteUserMessage(ctx.cfg.slug)
      const event = await ctx.events.append({ actor: USER, kind: 'user_input', text, targetRef: ref, ...via, mentions: [architect], ...(checked.length > 0 ? { attachments: checked } : {}) })
      this.h.wakeSession(ctx, architect)
      this.handOver(ctx, `${phaseMessagePrefix(ref)}\n${text}`, event.seq, { mentions: [architect], attachments: checked })
    }
  }

  /**
   * Roadmap 面板输入框发送（TK-233）：阶段 P-n（面板里选中了阶段）走 sendToObject 的阶段分支；
   * 没选阶段（针对整个路线图）时消息交 architect，首行 `[关于 Roadmap]`，时间线角标「→ Roadmap」。
   */
  async sendToRoadmap(windowId: WindowId, phase: string | undefined, text: string, attachments: Attachment[] = []): Promise<void> {
    if (phase !== undefined) return this.sendToObject(windowId, 'phase', phase, text, attachments)
    const ctx = this.h.requireBound(windowId)
    const checked = this.checkAttachments(ctx, attachments)
    const architect = ctx.sessionNames['architect']
    if (architect === undefined) throw new Error('项目里没有 architect 会话，无法转交 Roadmap 消息')
    this.h.hibernate.noteUserMessage(ctx.cfg.slug)
    const event = await ctx.events.append({ actor: USER, kind: 'user_input', text, targetRef: ROADMAP_REF, mentions: [architect], ...(checked.length > 0 ? { attachments: checked } : {}) })
    this.h.wakeSession(ctx, architect)
    this.handOver(ctx, `${roadmapMessagePrefix()}\n${text}`, event.seq, { mentions: [architect], attachments: checked })
  }

  /**
   * 主入口 @ 文件后发送（D-74 §4）：由 app 直接处理，不经 triage 分诊。每个文件各处理一次，评论内容相同：
   * - 文件已绑定讨论 D-n：用户的话作为回复追加（已定论的重新打开），按「用户回复了 D-n」通知订阅者；
   * - 文件没有绑定讨论（或还不存在）：新建绑定该文件的讨论，用户的话是第一条评论，订阅者为 architect，并把消息交给 architect。
   * 主入口时间线每个文件记一条 user_input（targetRef = 讨论号）。返回涉及的讨论号。
   */
  async sendToFiles(windowId: WindowId, paths: string[], text: string, attachments: Attachment[] = []): Promise<string[]> {
    const ctx = this.h.requireBound(windowId)
    const checked = this.checkAttachments(ctx, attachments)
    const unique = [...new Set(paths.map((p) => p.trim()).filter(Boolean))]
    if (unique.length === 0) throw new Error('没有指定文件')
    const architect = ctx.sessionNames['architect']
    if (architect === undefined) throw new Error('项目里没有 architect 会话，无法处理文档讨论')
    const body = text + attachmentMarkdown(checked)
    const ids: string[] = []
    for (const path of unique) {
      const r = await ctx.repoDocs.openForFile(path, body, architect, { text, attachments: checked, mentions: [architect] })
      const d = r.discussion
      ids.push(d.id)
      if (!r.created) {
        await this.h.replyDiscussion(windowId, d.id, body, undefined, { text, attachments: checked })
        continue
      }
      this.h.hibernate.noteUserMessage(ctx.cfg.slug)
      this.h.wakeSession(ctx, architect)
      const note = r.bindError
        ? `（已新建讨论 ${d.id}，但绑定文件失败：${r.bindError}。请处理后用 discussion_bind 绑定）`
        : r.fileExists
          ? `（已新建讨论 ${d.id} 并绑定该文件，主题就是文件内容；用户的话是第一条评论，请 discussion_get 后处理）`
          : r.uncommitted
            ? `（已新建讨论 ${d.id} 并绑定该路径；文件在集成目录里但还没提交到 ${ctx.cfg.mainBranch}，主题暂时为空：请直接读取该文件处理，提交后用 discussion_update_topic(discardDraft=true) 让主题回到文件；用户的话是第一条评论）`
            : `（文件还不存在：已新建讨论 ${d.id} 并绑定该路径，主题为空，请起草；用户的话是第一条评论）`
      this.handOver(ctx, `${repoFileMessagePrefix(d.id, d.repoPath ?? path)}${note}\n${text}`, r.seq, { mentions: [architect], attachments: checked })
    }
    return ids
  }

  /**
   * 文件预览下的输入（TK-488 / 本机看板 D-7）：
   * - md / html 与其余文本文件 → 走 @ 文件的现有路径（已绑定讨论则追加回复；否则新建并绑定该文件的讨论）；
   * - 图片（不能绑定）→ 新建普通讨论：主题引用文件路径（带行号），用户的话是第一条留言，订阅者为 architect，并把消息交给 architect；
   * - 含不可见字符的文件、超过 1MB 的文本文件不能转为讨论：直接拒绝（界面隐藏输入框是后续任务，这里从主进程挡住）。
   * 返回讨论号。
   */
  async sendToFilePreview(windowId: WindowId, path: string, line: number | undefined, text: string, attachments: Attachment[] = []): Promise<string> {
    const ctx = this.h.requireBound(windowId)
    // 文件在集成目录（检出主工作分支的目录，本机看板 TK-47）里，不在仓库目录 repoPath；集成目录还没创建时直接说明原因
    const root = await projectFileRoot(ctx)
    const file = await resolveProjectFile(root, path)
    if (!file) throw new Error(`文件不存在或不在项目目录内：${path}`)
    if ((await subRepoOf(root, file.path)) !== undefined) throw new Error(SUB_REPO_NO_DISCUSSION)
    if (await isIgnoredFile(root, file.path)) throw new Error(IGNORED_NO_DISCUSSION)
    const image = previewKindByExt(file.path) === 'image'
    if (!image) {
      const preview = await previewProjectFile(root, file.path, { lastCommit: async () => undefined })
      if (preview?.kind === 'binary' || preview?.kind === 'toolarge') throw new Error(`该文件不能转为讨论：${preview.reason ?? '文件不能预览'}`)
    }
    if (isBindableFile(file.path)) return ((await this.sendToFiles(windowId, [file.path], text, attachments))[0]) as string
    const checked = this.checkAttachments(ctx, attachments)
    const architect = ctx.sessionNames['architect']
    if (architect === undefined) throw new Error('项目里没有 architect 会话，无法处理文件讨论')
    const ref = fileRefTitle(line === undefined ? { path: file.path } : { path: file.path, line })
    const firstLine = text.split('\n')[0]?.trim() ?? ''
    const title = firstLine !== '' && firstLine.length <= 40 ? firstLine : `关于 ${file.path.split('/').pop()}`
    const body = text + attachmentMarkdown(checked)
    let seq = 0
    const d = await ctx.board.createDiscussion({
      title,
      body: `用户在预览文件 \`${ref}\`（项目集成目录）时发起的讨论。该文件是图片，不能绑定到讨论，需要时请直接读取集成目录里的文件。`,
      needsUser: false,
      createdBy: USER,
      subscribers: [architect],
      entries: [{ at: new Date().toISOString(), author: USER, body }],
      input: { text, attachments: checked, mentions: [architect] },
      onSaved: (n) => (seq = n)
    })
    this.h.hibernate.noteUserMessage(ctx.cfg.slug)
    this.h.wakeSession(ctx, architect)
    this.handOver(ctx, `${fileMessagePrefix(d.id, ref)}\n${text}`, seq, { mentions: [architect], attachments: checked })
    return d.id
  }

  /** 计划任务、Monitor 的名字 → 时间线里的对象编号。 */
  private async configObjects(ctx: ProjectContext, targets: readonly ConfigTarget[], role: 'mention' | 'posted'): Promise<NonNullable<NewItem['objects']>> {
    if (targets.length === 0) return []
    const [monitors, schedulers] = await Promise.all([ctx.monitors.list(), ctx.schedulers.list()])
    return targets.flatMap((t) => {
      const n = t.kind === 'monitor' ? monitors.find((m) => m.name === t.name)?.config.monitorId : undefined
      const object = t.kind === 'monitor' ? (n === undefined ? undefined : `M-${n}`) : schedulers.find((s) => s.name === t.name)?.id
      return object === undefined ? [] : [{ object, role }]
    })
  }

  /** 在计划任务或 Monitor 的详情里发消息：属于它，由 architect 处理，与主入口 @ 它一样。 */
  private async sendToConfig(ctx: ProjectContext, kind: ConfigTarget['kind'], ref: string, text: string, attachments: Attachment[]): Promise<void> {
    const name = kind === 'monitor' ? (await ctx.monitors.list()).find((m) => `M-${m.config.monitorId}` === ref)?.name : (await ctx.schedulers.list()).find((s) => s.id === ref)?.name
    if (name === undefined) throw new Error(`${ref} 不存在或已归档`)
    const architect = ctx.sessionNames['architect']
    if (architect === undefined) throw new Error(`项目里没有 architect 会话，无法处理发给 ${ref} 的消息`)
    const configTargets: ConfigTarget[] = [{ kind, name }]
    this.h.hibernate.noteUserMessage(ctx.cfg.slug)
    const event = await ctx.events.append({ actor: USER, kind: 'user_input', text, mentions: [architect], configTargets, ...(attachments.length > 0 ? { attachments } : {}) }, { objects: [{ object: ref, role: 'posted' }] })
    this.h.wakeSession(ctx, architect)
    this.handOver(ctx, text, event.seq, { mentions: [architect], attachments, configTargets })
  }

  /** 解析 @：会话收件人 + 被 @ 的 Monitor / scheduler（后者改交 architect，TK-149）。 */
  private async mentionTargetsOf(ctx: ProjectContext, text: string): Promise<MentionTargets> {
    const [monitors, schedulers] = await Promise.all([ctx.monitors.list(), ctx.schedulers.list()])
    return parseMentionTargets(text, activeSessionNames(ctx.cfg, ctx.sessionNames), { monitors: monitors.map((w) => w.name), schedulers: schedulers.map((s) => s.name), architect: ctx.sessionNames['architect'], sessions: ctx.cfg.sessions, monitorRefs: new Map(monitors.flatMap((w) => (w.config.monitorId === undefined ? [] : [[w.config.monitorId, w.name] as const]))), schedulerRefs: new Map(schedulers.map((s) => [Number(s.id.slice(2)), s.name] as const)) })
  }

  /** 当前窗口的项目及"其他已打开项目"（绑定了窗口的）；「移到其他项目…」菜单据此列出目标。 */
  listOpenProjects(windowId: WindowId): OpenProjects {
    const ctx = this.h.requireBound(windowId)
    const openSlugs = new Set(this.h.bindings.values())
    const others = [...this.h.contexts.values()].filter((c) => c.activated && !c.cfg.archived && c !== ctx && openSlugs.has(c.cfg.slug)).map((c) => ({ slug: c.cfg.slug, name: c.cfg.name }))
    return { current: { slug: ctx.cfg.slug, name: ctx.cfg.name }, others }
  }

  /** 其他已打开项目（绑定了窗口的）的概况：名称、slug、目标摘要。 */
  peersOf(ctx: ProjectContext): Array<{ slug: string; name: string; goal: string }> {
    const openSlugs = new Set(this.h.bindings.values())
    return [...this.h.contexts.values()]
      .filter((c) => c.activated && !c.cfg.archived && c !== ctx && openSlugs.has(c.cfg.slug))
      .map((c) => ({ slug: c.cfg.slug, name: c.cfg.name, goal: c.cfg.goal.replace(/\s+/g, ' ').trim().slice(0, 300) }))
  }

  /**
   * 把一条用户输入改发到另一个已打开项目的主入口：在目标项目写 user_input 事件并交给它的 triage，
   * 并聚焦目标窗口。原项目不留 user_input。图片附件复制到目标项目的附件目录。
   * 通用的跨项目通道：TK-137（移到其他项目）复用。
   */
  async forwardUserInput(windowId: WindowId, targetSlug: string, text: string, attachments: Attachment[] = [], movedFrom?: string, replyTo?: ReplyTo): Promise<void> {
    const from = this.h.requireBound(windowId)
    if (targetSlug === from.cfg.slug) throw new Error('目标项目就是当前项目')
    const targetWindow = [...this.h.bindings].find(([, s]) => s === targetSlug)?.[0]
    const target = this.h.contexts.get(targetSlug)
    if (targetWindow === undefined || !target?.activated) throw new Error(`项目 ${targetSlug} 当前没有打开，无法改发`)
    const copied = await this.copyAttachments(target, this.checkAttachments(from, attachments))
    const { recipients: mentions, configTargets } = await this.mentionTargetsOf(target, text)
    this.h.hibernate.noteUserMessage(target.cfg.slug)
    const event = await target.events.append({
      actor: USER,
      kind: 'user_input',
      text,
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(configTargets.length > 0 ? { configTargets } : {}),
      ...(movedFrom !== undefined ? { movedFrom } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(copied.length > 0 ? { attachments: copied } : {})
    }, { objects: await this.configObjects(target, configTargets, 'mention') })
    this.handOver(target, text, event.seq, { ...(replyTo ? { replyTo } : {}), mentions, attachments: copied, configTargets })
    this.h.deps.host.focus(targetWindow)
  }

  /** 用户把归错组的消息移出会话（TK-609）：之后 agent 再标记也不生效。 */
  async detachFollowUp(windowId: WindowId, inputSeq: number): Promise<void> {
    this.h.requireBound(windowId).events.setFollowUp(inputSeq, 'remove')
  }

  /**
   * 把已发出的用户消息移到另一个已打开项目（TK-137，消息发错项目后的补救）：
   * 原文经 forwardUserInput 送到目标项目（标注"从 <原项目> 移来"）；原项目记 input_moved 事件（气泡灰显、不能重发）；
   * triage 已转发过它的话，向每个原收件人注入作废通知（休眠的不唤醒，下次醒来时一并投递）。
   */
  async moveUserInput(windowId: WindowId, inputSeq: number, targetSlug: string): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    const events = await ctx.events.list()
    const check = canMoveInput(events, inputSeq, Date.now())
    if (!check.ok) throw new Error(check.reason)
    const input = events.find((e) => e.seq === inputSeq)
    if (!input) throw new Error(`找不到用户输入 #${inputSeq}`)
    const target = this.h.contexts.get(targetSlug)
    // 先改发（目标没打开会抛错，此时原项目不留任何标记）
    await this.forwardUserInput(windowId, targetSlug, input.text, input.attachments ?? [], ctx.cfg.name, input.replyTo)
    const targetName = target?.cfg.name ?? targetSlug
    await ctx.events.append({ actor: USER, kind: 'input_moved', inputSeq, movedTo: targetName, text: `用户输入 #${inputSeq} 已移到 ${targetName}` })
    // 还没写给收件人的那几份直接撤回（TK-555）
    for (const inj of ctx.injectors.values()) if (inj.keys({ immediateOnly: true }).includes(inputKey(inputSeq))) inj.cancel(inputKey(inputSeq))
    const known = new Set(Object.values(ctx.sessionNames))
    for (const r of buildRouting(events).routes.get(inputSeq) ?? []) {
      const name = known.has(r.target) ? r.target : ctx.sessionNames[r.target]
      if (!name) continue
      this.h.injectorFor(ctx, name).enqueueOnce(`input-moved:${inputSeq}:${name}`, inputMovedNotice(inputSeq, targetName), { wake: false })
    }
  }

  /** 把附件文件复制进目标项目的附件目录（编号与类型不变，路径换成目标项目内的新文件）。 */
  private async copyAttachments(to: ProjectContext, list: Attachment[]): Promise<Attachment[]> {
    if (list.length === 0) return []
    const dir = this.attachmentsDir(to)
    await mkdir(dir, { recursive: true })
    const out: Attachment[] = []
    for (const a of list) {
      const data = await readFile(a.path)
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
      const path = join(dir, `${stamp}-${randomBytes(3).toString('hex')}.${extOfMime(a.mime) ?? 'png'}`)
      await writeFile(path, data, { flag: 'wx' })
      out.push({ n: a.n, path, mime: a.mime })
    }
    return out
  }

  private attachmentsDir(ctx: ProjectContext): string {
    return join(ctx.dir, 'attachments')
  }

  /** 路径必须落在本项目的 attachments 目录内（防止 renderer 让 main 读 / 引用任意文件）。 */
  private insideAttachments(ctx: ProjectContext, path: string): boolean {
    const dir = resolve(this.attachmentsDir(ctx))
    const p = resolve(path)
    return p.startsWith(`${dir}${sep}`)
  }

  private checkAttachments(ctx: ProjectContext, attachments: Attachment[]): Attachment[] {
    if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new Error(`一条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 张图片`)
    const seen = new Set<number>()
    for (const a of attachments) {
      if (!Number.isInteger(a.n) || a.n < 1 || seen.has(a.n)) throw new Error(`附件编号不合法：${String(a.n)}`)
      seen.add(a.n)
      if (!ALLOWED_IMAGE_MIME.includes(a.mime)) throw new Error(`不支持的图片类型：${a.mime}`)
      if (!this.insideAttachments(ctx, a.path)) throw new Error(`附件路径不在本项目的附件目录内：${a.path}`)
    }
    return attachments.map((a) => ({ n: a.n, path: resolve(a.path), mime: a.mime }))
  }

  /** 保存粘贴的图片到 `<项目目录>/attachments/<时间>-<短 id>.<扩展名>`，返回绝对路径。校验类型与大小。 */
  async saveAttachment(windowId: WindowId, data: Uint8Array, mime: string): Promise<{ path: string; mime: string }> {
    const ctx = this.h.requireBound(windowId)
    const problem = validateAttachment(mime, data.byteLength)
    if (problem) throw new Error(problem)
    const dir = this.attachmentsDir(ctx)
    await mkdir(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
    const path = join(dir, `${stamp}-${randomBytes(3).toString('hex')}.${extOfMime(mime) ?? 'png'}`)
    await writeFile(path, data, { flag: 'wx' })
    return { path, mime }
  }

  /** 读取附件为 data URL（时间线缩略图 / 放大预览用）；只允许读本项目附件目录内的图片。 */
  async readAttachment(windowId: WindowId, path: string): Promise<string> {
    const ctx = this.h.requireBound(windowId)
    // 正文里的相对引用 attachments/<文件名>（agent 附图，TK-225）解析到本项目附件目录；其余必须是目录内的绝对路径
    const abs = /^attachments\/[^/\\]+$/.test(path) ? join(this.attachmentsDir(ctx), path.slice('attachments/'.length)) : path
    const mime = mimeOfPath(abs)
    if (!mime || !this.insideAttachments(ctx, abs)) throw new Error('只能读取本项目附件目录内的图片')
    const buf = await readFile(resolve(abs))
    return `data:${mime};base64,${buf.toString('base64')}`
  }

  /** 开始定期检查"用户输入长时间没被转发"。 */
  startUndeliveredChecks(): void {
    this.undeliveredTimer ??= setInterval(() => void this.checkUndelivered(), UNDELIVERED_CHECK_MS)
  }

  /**
   * 正在使用的项目里，user_input 超过 2 分钟没有关联的 routed（原始发送或重发之后）时，
   * 写一条带 inputSeq 的 error 事件：界面据此把消息气泡标为"未送达"。每次发送只告警一次。
   */
  async checkUndelivered(now: number = Date.now()): Promise<void> {
    if (this.checkingUndelivered) return
    this.checkingUndelivered = true
    try {
      for (const ctx of this.h.contexts.values()) {
        if (!ctx.activated) continue
        try {
          const direct = this.isDirect(ctx)
          const queued = ctx.bridge.queuedSeqs()
          const queuedTo = this.queuedDirect(ctx)
          let events = await ctx.events.list()
          if (await this.fallbackToArchitect(ctx, events, now)) events = await ctx.events.list()
          for (const e of findUndelivered(events, now)) {
            // 仍在 triage 的待投递队列里（限额 / 休眠 / 离线期间，TK-296），或刚写给 triage 还没来得及转发：不算未送达
            if (queued.has(e.seq)) continue
            const writtenAt = ctx.bridge.writtenAt(e.seq)
            if (writtenAt !== undefined && now - writtenAt < UNDELIVERED_MS) continue
            // 直接送达（TK-555）：收件人账号限额中的等额度恢复后自动补送，不算未送达
            const waiting = queuedTo.get(e.seq) ?? []
            const roleOf = (name: string): string => Object.entries(ctx.sessionNames).find(([, n]) => n === name)?.[0] ?? name
            if (waiting.length > 0 && waiting.every((n) => this.h.quota.limitOf(ctx, roleOf(n)))) continue
            // 用户输入没人转发需要用户亲自点「重新发送」，且没有任务 / 讨论在处理 → 保持 error（本机看板 TK-27）；
            // 同一输入的重复检查经 issueKey 合并为 notice，不再标红
            await ctx.issues.report({
              text: direct
                ? `用户输入 #${e.seq} 超过 ${UNDELIVERED_MS / 60_000} 分钟没有送达${waiting.length > 0 ? ` ${waiting.join('、')}（会话还没准备好，准备好后会自动送达）` : ''}，可在消息气泡上点"重新发送"`
                : `用户输入 #${e.seq} 超过 ${UNDELIVERED_MS / 60_000} 分钟没有被转发（triage 可能没有处理），可在消息气泡上点"重新发送"`,
              issueKey: `undelivered:${ctx.cfg.slug}:${e.seq}`,
              level: 'error',
              inputSeq: e.seq
            })
          }
        } catch (e) {
          console.error(`[投递] 检查项目 ${ctx.cfg.slug} 的未送达输入失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingUndelivered = false
    }
  }

  /**
   * triage 回合结束仍没转发的输入，由 app 兜底转给 architect（TK-518）。
   * triage 有时直接在自己的终端里作答、不转发（用户看不到终端）。判定见 {@link findTriageUnforwarded}：triage 连续 idle 满宽限期、
   * 输入写给它也已满宽限期，仍没有任何处理记录。每条输入最多兜底一次；没有 architect、或投递出错时不兜底，输入留给「未送达」告警。
   * 返回是否有输入被兜底（调用方据此重读事件）。
   */
  private async fallbackToArchitect(ctx: ProjectContext, events: readonly FlagshipEvent[], now: number): Promise<boolean> {
    if (this.isDirect(ctx)) return false // 由停用 triage 的收尾流程接手（TK-555）
    const status = ctx.sessions.list().find((r) => r.name === ctx.triageName)?.status
    if (status !== 'idle') this.triageIdleSince.delete(ctx.cfg.slug)
    else if (!this.triageIdleSince.has(ctx.cfg.slug)) this.triageIdleSince.set(ctx.cfg.slug, now)
    const architect = ctx.sessionNames['architect']
    const idleSince = this.triageIdleSince.get(ctx.cfg.slug)
    if (architect === undefined || idleSince === undefined) return false
    const queued = ctx.bridge.queuedSeqs()
    let any = false
    for (const e of findTriageUnforwarded(events, { now, idleSince, writtenAt: (seq) => (queued.has(seq) ? undefined : ctx.bridge.writtenAt(seq)) })) {
      try {
        await this.deliverDirect(ctx, architect, e.text, e.seq, e.attachments ?? [], e.replyTo, 'triage 未转发，app 兜底转交')
        await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text: `triage 未转发输入 #${e.seq}，app 已兜底转给 architect（${architect}）`, inputSeq: e.seq })
        any = true
      } catch (err) {
        console.error(`[投递] 项目 ${ctx.cfg.slug} 兜底转发输入 #${e.seq} 失败：`, errMsg(err))
      }
    }
    return any
  }

  /** 重新发送一条没有被转发的用户输入：沿用原编号再次注入 triage；已有转发记录的不允许重发。 */
  async resendInput(windowId: WindowId, inputSeq: number): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    const events = await ctx.events.list()
    const input = events.find((e) => e.seq === inputSeq && e.kind === 'user_input')
    if (!input) throw new Error(`找不到用户输入 #${inputSeq}`)
    if (buildRouting(events).routes.has(inputSeq)) throw new Error(`用户输入 #${inputSeq} 已被转发，不能重发`)
    if (movedInputs(events).has(inputSeq)) throw new Error(`用户输入 #${inputSeq} 已移到其他项目，不能重发`)
    this.h.hibernate.noteUserMessage(ctx.cfg.slug)
    await ctx.events.append({ actor: USER, kind: 'input_resent', inputSeq, text: `重新发送用户输入 #${inputSeq}` })
    await this.reinject(ctx, input)
  }

  /** 补回发送时加的对象标记（阶段 / Roadmap / 文档；事件里只存了 targetRef 与原文）。 */
  private async withTargetPrefix(ctx: ProjectContext, input: FlagshipEvent): Promise<string> {
    const ref = input.targetRef
    if (ref === undefined) return input.text
    if (ref === ROADMAP_REF) return `${roadmapMessagePrefix()}\n${input.text}`
    if (objectKindOf(ref) === 'phase') return `${phaseMessagePrefix(ref)}\n${input.text}`
    if (objectKindOf(ref) !== 'discussion') return input.text
    const d = await ctx.board.getDiscussion(ref).catch(() => undefined)
    return `${d?.repoPath === undefined ? `[关于讨论 ${ref}]` : repoFileMessagePrefix(ref, d.repoPath)}\n${input.text}`
  }

  /** 沿用发送时保存的收件人与调整对象（含回复并入的收件人）；旧事件没有 mentions 时重新解析。同编号已在队列里则不重复入队。 */
  private async reinject(ctx: ProjectContext, input: FlagshipEvent, mark?: string): Promise<void> {
    const parsed = input.mentions === undefined ? await this.mentionTargetsOf(ctx, input.text) : undefined
    // 已在直接送达的队列里（会话还没准备好）：只补一次唤醒与写出，不重复入队
    const waiting = this.queuedDirect(ctx).get(input.seq)
    if (waiting) {
      for (const name of waiting) {
        this.h.wakeSession(ctx, name)
        ctx.injectors.get(name)?.flush()
      }
      return
    }
    this.handOver(ctx, mark !== undefined ? `${mark}\n${input.text}` : this.isDirect(ctx) ? await this.withTargetPrefix(ctx, input) : input.text, input.seq, {
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      mentions: input.mentions ?? parsed?.recipients ?? [],
      ...(input.attachments ? { attachments: input.attachments } : {}),
      configTargets: input.configTargets ?? parsed?.configTargets ?? []
    })
  }

  /**
   * triage 因账号限额被休眠时调用（TK-296）：最近 {@link REQUEUE_WINDOW_MS} 内发出、至今没有转发记录的用户输入，
   * 要么刚写进 triage 终端就撞上限额、被它「吃掉」没处理，要么还在处理中被强制休眠——都重新放回待投递队列，额度重置唤醒 triage 后按原顺序补送。
   * 不写 input_resent 事件（用户没有操作）；已在队列里的（同编号）不重复入队。返回重新入队的条数。
   */
  async requeueUnrouted(ctx: ProjectContext, now: number = Date.now()): Promise<number> {
    if (this.isDirect(ctx)) return 0 // triage 已停用，它没转发的由收尾流程接手（TK-555）
    const events = await ctx.events.list()
    const { routes } = buildRouting(events)
    const moved = movedInputs(events)
    const lastResent = new Map<number, number>()
    for (const e of events) if (e.kind === 'input_resent' && e.inputSeq !== undefined) lastResent.set(e.inputSeq, Date.parse(e.ts))
    const queued = ctx.bridge.queuedSeqs()
    let n = 0
    for (const e of events) {
      if (e.kind !== 'user_input' || routes.has(e.seq) || moved.has(e.seq) || queued.has(e.seq)) continue
      if (e.targetRef !== undefined && e.mentions === undefined) continue // 直接投递到讨论 / 任务的消息不经 triage
      const sentAt = Math.max(Date.parse(e.ts), lastResent.get(e.seq) ?? 0)
      if (Number.isNaN(sentAt) || now - sentAt > REQUEUE_WINDOW_MS) continue
      await this.reinject(ctx, e)
      n++
    }
    if (n > 0) console.log(`[限额] triage 休眠：${n} 条已发出但未转发的用户输入重新入队，额度恢复后补送`)
    return n
  }
}
