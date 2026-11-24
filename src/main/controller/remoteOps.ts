import qrcode from 'qrcode-generator'
import type { Discussion, FlagshipEvent, Task } from '../../shared/types'
import type { RemoteCommand } from '../../shared/remote'
import type { FormAnswers } from '../../shared/discussionForm'
import { assembleAnswer } from '../../shared/discussionForm'
import { findCrossProject } from '../../shared/crossProject'
import { buildMisdirectEvent } from '../../shared/misdirectCheck'
import { workerTier } from '../../shared/dispatchRules'
import { isMonitor, isWorker } from '../../shared/roles'
import { APP_VERSION } from '../../shared/version'
import { IPC_PUSH } from '../../shared/ipc'
import { BoardStore } from '../store/boardStore'
import { EventLog } from '../store/eventLog'
import { SecretStore } from '../session/secretStore'
import { customProfiles } from '../session/modelProvider'
import { pendingForm, type SnapshotProjectInput, type SnapshotSessionInput } from '../remote/remoteSnapshot'
import { RemoteService } from '../remote/remoteService'
import type { FetchFn } from '../remote/relayClient'
import { errMsg, USER } from './constants'
import type { AppController } from '../appController'
import type { ProjectContext } from './types'

/** RemoteOps 依赖的 AppController 成员。 */
export type RemoteOpsHost = Pick<AppController, 'contexts' | 'deps' | 'overview' | 'quota' | 'userInput' | 'workers'>

/** 审计 / 会话操作的执行者名（事件 actor 仍是 user：手机上操作的就是用户本人）。 */
const REMOTE_ACTOR_LABEL = '手机远程'
/** 快照只看最近这么多条事件（Monitor 告警只取近 24 小时） */
const EVENT_TAIL = 2000

/** 二维码：qrcode-generator（MIT、零依赖、纯 JS）在本地生成 SVG，配对链接不经任何外部服务。 */
export function pairingQrSvg(text: string): string {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  return qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true })
}

/**
 * 手机远程的 app 侧胶水（TK-267）：给 {@link RemoteService} 提供快照原料（collect）、指令执行（execute）与审计（audit），
 * 指令全部走与界面相同的路径——讨论答复、主入口输入（含防发错项目检查）、worker 禁用 / 启用、会话重启。
 */
export class RemoteOps {
  readonly service: RemoteService

  constructor(private readonly h: RemoteOpsHost) {
    const secrets = new SecretStore(h.deps.paths.dataDir, h.deps.secretCipher, (m) => console.log(m), 'remote-secrets.json')
    const fetchFn: FetchFn = h.deps.remoteFetch ?? ((url, init) => fetch(url, init))
    this.service = new RemoteService({
      dataDir: h.deps.paths.dataDir,
      secrets,
      fetch: fetchFn,
      collect: () => this.collect(),
      quota: () => h.quota.usage.remote(),
      execute: (cmd) => this.execute(cmd),
      audit: (project, text) => this.audit(project, text),
      qrSvg: pairingQrSvg,
      appVersion: APP_VERSION,
      onState: (state) => h.deps.host.broadcast(IPC_PUSH.remoteState, state)
    })
    h.overview.onChange(() => this.service.markDirty())
  }

  private ctxOf(slug: string): ProjectContext {
    const ctx = this.h.contexts.get(slug)
    if (!ctx || !ctx.activated) throw new Error(`项目 ${slug} 未在电脑上打开，无法执行`)
    return ctx
  }

  /** 快照原料：总览汇总 + 各项目的 needs-user 讨论、会话（档位 / 禁用）、任务级别、近期事件与 Monitor 名。 */
  async collect(): Promise<SnapshotProjectInput[]> {
    const { projects } = await this.h.overview.snapshot()
    const out: SnapshotProjectInput[] = []
    for (const overview of projects) {
      const ctx = this.h.contexts.get(overview.slug)
      try {
        let discussions: Discussion[]
        let tasks: Task[]
        let events: FlagshipEvent[] = []
        let sessions: SnapshotSessionInput[] | undefined
        let monitorSessions: string[] = []
        if (ctx) {
          ;[discussions, tasks] = await Promise.all([ctx.board.listDiscussions('needs-user'), ctx.board.listTasks()])
          events = (await ctx.events.list()).slice(-EVENT_TAIL)
          const runtime = new Map(ctx.sessions.list().map((s) => [s.name, s]))
          sessions = ctx.cfg.sessions.map((s) => {
            const name = ctx.sessionNames[s.role] ?? s.role
            return {
              name,
              role: s.role,
              status: runtime.get(name)?.status ?? 'offline',
              ...(isWorker(s) ? { tier: workerTier(s, customProfiles()[s.modelProvider]?.set) } : {}),
              ...(s.disabled ? { disabled: true } : {})
            }
          })
          monitorSessions = ctx.cfg.sessions.filter((s) => isMonitor(s)).map((s) => ctx.sessionNames[s.role] ?? s.role)
        } else {
          const dir = this.h.deps.paths.projectDir(overview.slug)
          const board = new BoardStore(dir, new EventLog(dir))
          ;[discussions, tasks] = await Promise.all([board.listDiscussions('needs-user'), board.listTasks()])
        }
        const levels = new Map<string, number>()
        for (const t of tasks) if (t.level !== undefined) levels.set(t.id, t.level)
        out.push({ overview, discussions, taskLevels: levels, events, monitorSessions, ...(sessions ? { sessions } : {}) })
      } catch (e) {
        console.error(`[手机远程] 汇总项目 ${overview.slug} 失败：`, errMsg(e))
        out.push({ overview })
      }
    }
    return out
  }

  /** 执行一条已通过白名单 / 防重放的指令；返回给手机的回执文案，失败抛错。 */
  async execute(cmd: RemoteCommand): Promise<string> {
    const ctx = this.ctxOf(cmd.project)
    switch (cmd.type) {
      case 'answer':
        return this.answer(ctx, cmd)
      case 'message':
        return this.message(ctx, cmd.text)
      case 'session':
        return this.session(ctx, cmd.session, cmd.action)
    }
  }

  private async answer(ctx: ProjectContext, cmd: Extract<RemoteCommand, { type: 'answer' }>): Promise<string> {
    const d = await ctx.board.getDiscussion(cmd.discussionId)
    if (d.status === 'settled') throw new Error(`${d.id} 已定论，不能再回复`)
    let body: string
    if (cmd.formKey !== undefined) {
      const form = pendingForm(d.body)
      if (!form || form.formKey !== cmd.formKey) throw new Error(`${d.id} 的表单已作答或已变化，请刷新后重试`)
      const answers: FormAnswers = {}
      for (const q of form.questions) {
        const a = cmd.answers?.[q.id]
        const max = q.options?.length ?? 0
        const picked = (a?.picked ?? []).filter((i) => i >= 0 && i < max)
        answers[q.id] = { picked: q.type === 'single' ? picked.slice(0, 1) : picked, text: a?.text ?? '' }
      }
      body = assembleAnswer(form.formKey, form.questions, answers, cmd.text ?? '')
    } else {
      body = (cmd.text ?? '').trim()
      if (body === '') throw new Error('回复内容为空')
    }
    const saved = await ctx.board.replyDiscussion(d.id, USER, body, undefined, { answerIfNeedsUser: true })
    ctx.bridge.discussionReplied(saved, body)
    return `已回复 ${d.id}`
  }

  private async message(ctx: ProjectContext, text: string): Promise<string> {
    const { current, others } = this.h.userInput.projectTermsFor(ctx)
    const hit = findCrossProject(text, current, others)
    if (hit) {
      // 手机上无法弹确认框：按"取消发送"处理并记录（与电脑端的防发错确认同一事件）
      await ctx.events.append(buildMisdirectEvent(USER, { source: 'app', decision: 'cancel', current: ctx.cfg.slug, hit, text })).catch(() => undefined)
      throw new Error(`消息提到了另一个项目「${hit.name}」（关键词 "${hit.term}"），需要确认，已按取消处理；请在电脑上发送`)
    }
    const seq = await this.h.userInput.sendUserInputTo(ctx, text)
    return `已发到主入口（#${seq}）`
  }

  private async session(ctx: ProjectContext, name: string, action: 'pause' | 'resume' | 'restart'): Promise<string> {
    const cfg = ctx.cfg.sessions.find((s) => (ctx.sessionNames[s.role] ?? s.role) === name)
    if (!cfg) throw new Error(`会话 ${name} 不属于项目 ${ctx.cfg.slug}`)
    if (action === 'restart') {
      const report = await this.h.workers.restartSessionsOf(ctx, { roles: [cfg.role], actor: USER })
      const failed = report.failed.find((f) => f.role === cfg.role)
      if (failed) throw new Error(`重启 ${name} 失败：${failed.error}`)
      if (!report.restarted.includes(cfg.role)) throw new Error(`${name} 未重启（${report.skippedBusy.includes(cfg.role) ? '正忙' : '不在运行列表中'}）`)
      return `已重启 ${name}`
    }
    if (!isWorker(cfg)) throw new Error(`${name} 不是 worker，只支持重启`)
    const { text } = await this.h.workers.setDisabled(ctx, cfg.role, action === 'pause' ? { disabled: true, reason: REMOTE_ACTOR_LABEL } : { disabled: false }, USER)
    return text
  }

  /** 审计事件：项目未打开时跳过（指令本身也会因项目未打开而失败）。 */
  async audit(project: string, text: string): Promise<void> {
    const ctx = this.h.contexts.get(project)
    if (!ctx || !ctx.activated) return
    await ctx.events.append({ actor: USER, kind: 'remote_command', text })
  }
}
