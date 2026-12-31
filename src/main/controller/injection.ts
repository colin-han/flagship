
import { isDownStatus } from '../../shared/sessionState'
import type { Discussion, SessionRuntime } from '../../shared/types'
import { PENDING_MAX_AGE_MS } from '../project/pendingInjections'
import { replayDecision, taskIdOfNoticeKey } from '../project/noticeReplay'
import { BRIDGE_KEY_PREFIX } from '../project/triageBridge'
import { assignedMessage } from '../project/dispatch'
import { discussionNeedsUserStaleMessage, dispatchAnsweredReminder, dispatchDiscussionReplied } from '../project/discussionNotice'
import { SessionInjector } from '../project/taskReview'
import { inputKey, inputSeqOfKey, transcriptHasInput } from '../project/directInput'
import { reportIdOfKey, reportKey, transcriptHasReport } from '../research/report'
import { activeSessionNames, retiredRoles } from '../../shared/roleSwitches'
import { directRouteText, directSummary, parseRoute } from '../../shared/routing'
import { createTranscriptTailReader } from '../session/contextUsage'
import { APP_ACTOR } from '../../shared/actors'
import { WAKE_WAIT_MS, errMsg } from './constants'
import { quotaWaitText } from '../../shared/quota'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'
import { DELIVERY_RULES, type MessageKind } from '../project/delivery'

/** InjectionService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type InjectionServiceHost = Pick<AppController, 'deps' | 'ptyHub' | 'quota' | 'terminals'>

/** 重启后核对「是否已经写进会话」时读会话记录末尾这么多 */
const TRANSCRIPT_CHECK_BYTES = 4 * 1024 * 1024

/** 向会话注入 app 事件：注入队列、待投递落盘、唤醒休眠会话 */
export class InjectionService {
  private readonly h: InjectionServiceHost
  /** 某条注入成功写出后回调（slug 为所属项目；跨项目沟通据此确认接收，TK-361） */
  onDelivered?: (slug: string, key: string, session: string) => void

  constructor(h: InjectionServiceHost) {
    this.h = h
  }

  /** 某会话的注入队列（按需创建）：app 事件只在会话空闲时写出，忙碌时排队；用户消息（immediate）忙碌时也写出。 */
  injectorFor(ctx: ProjectContext, sessionName: string): SessionInjector {
    let inj = ctx.injectors.get(sessionName)
    if (!inj) {
      inj = new SessionInjector({
        write: (n, text) => this.h.ptyHub.write(n, text),
        sessionName,
        getStatus: () => ctx.sessions.list().find((r) => r.name === sessionName)?.status,
        // 与 triage 相同（I1）：attach 未进入 bracketed paste 前注入会丢失回车，就绪后 'attached' 再 flush。
        // 项目刚激活、上次没送到的调研报告还没放回来时先不写：它们要排在用户的新消息前面
        isReady: () => !ctx.reportsPending && this.h.terminals.readyOrAttach(sessionName),
        onError: (e) => console.error(`[注入] 向 ${sessionName} 注入事件失败（已保留在队列中，稍后重试）：`, errMsg(e)),
        wake: () => this.wakeSession(ctx, sessionName),
        onQueued: (key) => ctx.links.queued(sessionName, key),
        onDelivered: (key, info) => {
          const seq = info.immediate ? inputSeqOfKey(key) : undefined
          const recorded = ctx.links.delivered(sessionName, key, seq === undefined ? undefined : directSummary(info.busy, info.why))
          this.noteReport(ctx, key)
          this.onDelivered?.(ctx.cfg.slug, key, sessionName)
          return seq === undefined || recorded ? undefined : this.noteDirect(ctx, sessionName, seq, info.busy, info.why)
        },
        onParkedDelivered: (key) => this.noteReport(ctx, key),
        persist: {
          add: (e) => void ctx.pending.add({ session: sessionName, ...e }),
          remove: (key) => void ctx.pending.remove(sessionName, key)
        }
      })
      ctx.injectors.set(sessionName, inj)
    }
    return inj
  }

  private noteReport(ctx: ProjectContext, key: string): void {
    const id = reportIdOfKey(key)
    if (id !== undefined) void ctx.research.leadDelivered(id).catch((e: unknown) => console.error('[调研] 记录送达失败：', errMsg(e)))
  }

  /** 把调研报告送给 Architect：急的立即写出并叫醒，其余随它的下一条消息送达。落盘与重启补送由调研记录负责。 */
  deliverReport(ctx: ProjectContext, id: string, text: string, urgent: boolean): void {
    const name = ctx.sessionNames['architect']
    if (name === undefined) return
    const inj = this.injectorFor(ctx, name)
    if (!urgent && ctx.cfg.research === true) return inj.park(reportKey(id), text)
    this.deliver(ctx, name, reportKey(id), text, urgent ? 'report-urgent' : 'report')
  }

  async hasReport(ctx: ProjectContext, id: string): Promise<boolean> {
    const rec = await ctx.sessions.transcriptOf(ctx.sessionNames['architect'] ?? '')
    if (!rec) return false
    const tail = await (this.h.deps.readTranscriptTail ?? createTranscriptTailReader())(rec.cwd, rec.sessionId, TRANSCRIPT_CHECK_BYTES)
    return tail !== undefined && transcriptHasReport(tail, id)
  }

  /** 用户消息已直接写给某会话（TK-555），但送达记录没有写成（没有启用数据库等）：记 routed 事件，时间线据此显示「→ 收件人」。 */
  private async noteDirect(ctx: ProjectContext, target: string, seq: number, busy: boolean, why?: string): Promise<void> {
    await ctx.events.append({ actor: APP_ACTOR, kind: 'routed', text: directRouteText(target, busy, why), inputSeq: seq, action: { type: 'route', target, ...(busy ? { busy: true } : {}) } }).catch((e: unknown) => console.error('[直接送达] 写入 routed 事件失败：', errMsg(e)))
  }

  /** 落盘的用户消息其实已经送达：有送达记录，或会话记录里已有这条输入（写出之后、记账之前退出了 app）。 */
  private async alreadyDelivered(ctx: ProjectContext, target: string, seq: number, why?: string): Promise<boolean> {
    if ((await ctx.events.list()).some((e) => e.kind === 'routed' && e.inputSeq === seq && parseRoute(e).target === target)) return true
    if (ctx.events.timeline()?.deliveries(seq).some((d) => d.session === target && d.state === 'delivered')) return true
    const rec = await ctx.sessions.transcriptOf(target)
    if (!rec) return false
    const read = this.h.deps.readTranscriptTail ?? createTranscriptTailReader()
    const tail = await read(rec.cwd, rec.sessionId, TRANSCRIPT_CHECK_BYTES)
    if (tail === undefined || !transcriptHasInput(tail, seq)) return false
    if (!ctx.links.delivered(target, inputKey(seq), directSummary(false, why))) await this.noteDirect(ctx, target, seq, false, why)
    return true
  }

  /**
   * 启动 / 项目激活时取回落盘的待投递注入（TK-140）：超过 7 天或收件人已不存在的丢弃（记日志），
   * 其余放回各收件人的内存队列——仍然不唤醒，等它因别的原因醒来再随 flush 投递。
   */
  async restorePendingInjections(ctx: ProjectContext): Promise<void> {
    try {
      const known = new Set(Object.values(ctx.sessionNames))
      const now = Date.now()
      const dropped = await ctx.pending.prune((e) => now - e.createdAt > PENDING_MAX_AGE_MS || !known.has(e.session))
      for (const e of dropped) {
        const why = !known.has(e.session) ? '收件人已不存在' : '已超过 7 天'
        console.error(`[待投递注入] 丢弃发给 ${e.session} 的 ${e.key}：${why}`)
      }
      for (const e of await ctx.pending.load()) {
        // triage 的用户输入 / app 事件（TK-296）进 TriageBridge 的队列，其余进各会话的 SessionInjector
        if (e.session === ctx.triageName && e.key.startsWith(BRIDGE_KEY_PREFIX)) ctx.bridge.restore({ key: e.key, text: e.text })
        else {
          const seq = e.immediate ? inputSeqOfKey(e.key) : undefined
          if (seq !== undefined && (await this.alreadyDelivered(ctx, e.session, seq, e.why))) {
            await ctx.pending.remove(e.session, e.key)
            continue
          }
          // notice 补送前核对：过时的丢弃；仍然成立的，只有项目已启动才唤醒（TK-735）
          const taskId = e.kind === 'notice' ? taskIdOfNoticeKey(e.key) : undefined
          const task = taskId === undefined ? undefined : await ctx.board.getTask(taskId).catch(() => undefined)
          const decision = replayDecision(e, task, ctx.activated)
          if (!decision.keep) {
            await ctx.pending.remove(e.session, e.key)
            console.error(`[待投递注入] 丢弃过时的 ${e.key}（发给 ${e.session}）：${decision.reason}`)
            continue
          }
          const kind = e.kind === 'notice' ? (decision.wake ? 'notice' : 'passive') : e.kind
          this.injectorFor(ctx, e.session).restore({ key: e.key, text: e.text, createdAt: e.createdAt, ...(e.immediate ? { immediate: true } : {}), ...(e.why !== undefined ? { why: e.why } : {}), ...(kind !== undefined ? { kind } : {}) })
        }
      }
    } catch (e) {
      console.error('[待投递注入] 启动加载失败：', errMsg(e))
    }
  }

  /** 任务被派给 worker（TK-156）：休眠则唤醒，并注入「已派给你」通知（醒着时只通知）。 */
  notifyAssigned(ctx: ProjectContext, taskId: string, workerName: string): void {
    // 可以丢：2 分钟内没确认接受，app 会收回改派
    this.deliver(ctx, workerName, `assigned:${taskId}`, assignedMessage(taskId), 'reminder')
  }

  /**
   * app 向会话投递消息的唯一入口：立即写出、唤醒、落盘由消息类别决定（project/delivery.ts）。
   * 返回是否入队（同 key 排队中不重复）。
   */
  deliver(ctx: ProjectContext, sessionName: string, key: string, text: string, kind: MessageKind, opts: { why?: string } = {}): boolean {
    if (DELIVERY_RULES[kind].wake) this.wakeSession(ctx, sessionName)
    return this.injectorFor(ctx, sessionName).enqueueOnce(key, text, kind, opts)
  }

  /** 用户回复了话题（D-84 q1）：直接投递给订阅者会话（没有可用订阅者回退 Architect），不经 triage。返回收件会话名。 */
  notifyDiscussionReplied(ctx: ProjectContext, d: Discussion, body: string, seq: number): string[] {
    // 同时把回复记进关联的未收尾任务并通知负责人（D-95 B，TK-468）；失败只记日志
    ctx.discussionSync?.onUserReply(d, body).catch((e: unknown) => console.error(`[话题同步] ${d.id} 用户回复同步到任务失败：`, errMsg(e)))
    return dispatchDiscussionReplied({ sessionNames: activeSessionNames(ctx.cfg, ctx.sessionNames), deliver: (n, k, t, kind) => this.deliver(ctx, n, k, t, kind) }, d, body, seq)
  }

  /** 话题停在 answered 超时的提醒：同样直接发给订阅者（回退 Architect）。 */
  remindDiscussionAnswered(ctx: ProjectContext, d: Discussion, minutes: number): string[] {
    return dispatchAnsweredReminder({ sessionNames: activeSessionNames(ctx.cfg, ctx.sessionNames), deliver: (n, k, t, kind) => this.deliver(ctx, n, k, t, kind) }, d, minutes)
  }

  /** needs-user 超 7 天的提醒：只发给 Architect（决定催问还是关闭，TK-469）。 */
  remindDiscussionNeedsUser(ctx: ProjectContext, d: Discussion, days: number): void {
    const a = ctx.sessionNames['architect']
    if (a) this.deliver(ctx, a, `discussion-needs-user-stale:${d.id}`, discussionNeedsUserStaleMessage(d, days), 'reminder')
  }

  /**
   * 唤醒休眠会话（TK-125）；意外离线（非手动停止、非需要登录）的会话立即自动拉起（TK-193，不等退避）；
   * 其他状态为 no-op。失败只记日志（会话会变 failed，由 watchdog 告警）。返回是否触发了唤醒 / 拉起。
   */
  wakeSession(ctx: ProjectContext, sessionName: string): boolean {
    const rt = ctx.sessions.list().find((r) => r.name === sessionName)
    if (!rt || retiredRoles(ctx.cfg).has(rt.role)) return false // 被项目开关停用的角色不唤醒（TK-555）
    // token 限额（TK-224）：所属账号限额期间任何自动唤醒路径都跳过（派单、@、留言、批次…），消息留在队列里，重置后由限额引擎唤醒并补送
    if (this.h.quota.limitOf(ctx, rt.role)) {
      // 记下这次被跳过的唤醒（TK-275）：休眠的会话不在限额的 sessions 里，不登记重置后就没人唤醒它（reviewer 一直休眠、review 任务卡住）
      if (rt.status === 'dormant') this.h.quota.deferWake(ctx, rt.role)
      return false
    }
    if (rt.status === 'dormant') {
      ctx.sessions.wake(rt.role).catch((e: unknown) => console.error(`[唤醒] 唤醒 ${sessionName} 失败：`, errMsg(e)))
      return true
    }
    const cand = { name: rt.name, role: rt.role, status: rt.status, authRequired: rt.authRequired, busy: ctx.sessions.hasPendingOp(rt.role) }
    if (rt.status === 'offline' && !cand.busy && ctx.recover.recoverable(cand)) {
      ctx.recover.recoverNow(cand).catch((e: unknown) => console.error(`[自动拉起] 拉起 ${sessionName} 失败：`, errMsg(e)))
      return true
    }
    return false
  }

  /** session_wake（TK-133）：唤醒休眠会话并等到 idle（最多 WAKE_WAIT_MS）；其他状态直接报告。 */
  async wakeAndWait(ctx: ProjectContext, roles: string[], waitMs: number = WAKE_WAIT_MS): Promise<string> {
    const stateOf = (role: string): SessionRuntime | undefined => ctx.sessions.list().find((r) => r.role === role)
    const woken = new Set<string>()
    for (const role of roles) {
      const rt = stateOf(role)
      if (rt && this.wakeSession(ctx, rt.name)) woken.add(role)
    }
    const deadline = Date.now() + waitMs
    const lines: string[] = []
    for (const role of roles) {
      const limit = ctx.sessions.list().some((r) => r.role === role) ? this.h.quota.limitOf(ctx, role) : undefined
      if (limit) {
        lines.push(`${stateOf(role)?.name ?? role}：所属账号限额中（${quotaWaitText(limit, Date.now()).replace('限额中，', '')}），重置前不会唤醒；到点自动唤醒并补送积压消息`)
        continue
      }
      let rt = stateOf(role)
      while (rt && (rt.status === 'dormant' || rt.status === 'starting' || (woken.has(role) && rt.status === 'offline')) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500))
        rt = stateOf(role)
      }
      const pending = rt?.status === 'dormant' || rt?.status === 'starting' || (rt?.status === 'offline' && woken.has(role))
      const dead = rt !== undefined && isDownStatus(rt.status)
      lines.push(rt ? `${rt.name}：${pending ? `仍在唤醒中（${rt.status}），稍后再发消息` : dead ? `未能启动（${rt.status}${rt.status === 'offline' ? '，手动停止或需要登录的会话不会自动拉起' : ''}）` : `已就绪（${rt.status}）`}` : `${role}：不存在`)
    }
    return lines.join('\n')
  }

  flushInjectors(ctx: ProjectContext): void {
    for (const inj of ctx.injectors.values()) inj.flush()
  }
}
