import { assembleAnswer, otherIndex, renderFormBlock, validateQuestions, type FormAnswers, type FormQuestion } from '@flagship/board-core'
import type { ReplyResult, WorkspaceBoard } from './board'
import type { KvTableLike } from './kv'
import type { DshAnswer, DshQuestion, PluginDiscussion, TrackedQuestion } from './types'

// 接管 ask_user_question（D-108 M1）：host 侧 `user-questions/request` 的 answerer 把提问转成当前 workspace 里的讨论提问评论，
// 用户在讨论 tab 里作答后送回会话——等待窗口内直接 resolve；窗口已过（timed 模式返回 pending）则走迟到回复
// （`ctx.userQuestions.answer`）。用户若在 DSH 原生卡片里直接回答迟到的提问，讨论里同步记一条用户回复。

/** 续在哪个讨论：问题里写了存在且未收尾的 D-n → 它；否则会话最近操作过且未收尾的讨论；都没有 → 新建「确认」类讨论。 */
const OPEN_STATUSES: ReadonlySet<string> = new Set(['needs-user', 'answered', 'discussing'])
const MENTION = /\bD-\d+\b/g

export interface AskRequest {
  sessionId: string
  workspaceId: string
  questions: DshQuestion[]
  /** timed 模式下请求带的 `wait.callId`；legacy 阻塞版没有 */
  callId?: string
  signal?: AbortSignal
}

export interface BridgePorts {
  boardFor(workspaceId: string): WorkspaceBoard
  /** 会话最近操作过的讨论 */
  focusOf(sessionId: string): string | undefined
  setFocus(sessionId: string, discussionId: string): Promise<void>
  /** 被接管的提问，key = callId（legacy 无 callId 时为生成的 key） */
  tracked: KvTableLike<TrackedQuestion>
  /** 迟到回复：送进会话（开一个新回合）；会话不接受返回 false */
  lateAnswer(sessionId: string, callId: string, answer: DshAnswer): Promise<boolean>
  now?: () => Date
}

export type DeliverResult = { delivered: 'in-window' | 'late'; callId: string } | { delivered: 'none' } | { delivered: 'failed'; callId: string; reason: string }

interface Live {
  resolve(a: DshAnswer): void
  answered: boolean
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** DSH 题目 → 讨论表单题目：≥2 个选项为单选 / 多选（选项带说明），否则为文本题。 */
export function toFormQuestions(questions: readonly DshQuestion[]): FormQuestion[] {
  return validateQuestions(
    questions.map((q) => {
      const prompt = q.header ? `【${q.header}】${q.question}` : q.question
      const opts = q.options ?? []
      if (opts.length < 2) return { id: q.id, prompt: opts.length === 1 ? `${prompt}（可选：${opts[0]?.label ?? ''}）` : prompt, type: 'text' }
      return { id: q.id, prompt, type: q.multiSelect ? 'multi' : 'single', options: opts.map((o) => (o.description ? `${o.label}：${o.description}` : o.label)) }
    })
  )
}

/** 讨论表单的作答 → DSH 答案批次（选项下标映射回原 label；“其他”与文本题放进 custom；未答 = selected 为空，即跳过）。 */
export function toDshAnswer(questions: readonly DshQuestion[], form: readonly FormQuestion[], answers: FormAnswers): DshAnswer {
  return {
    answers: questions.map((q) => {
      const fq = form.find((f) => f.id === q.id)
      const a = answers[q.id] ?? { picked: [], text: '' }
      const oi = fq ? otherIndex(fq) : -1
      const selected = fq?.type === 'text' ? [] : a.picked.filter((n) => n !== oi).map((n) => q.options?.[n]?.label).filter((l): l is string => l !== undefined)
      const custom = a.text.trim()
      return { id: q.id, selected, ...(custom !== '' ? { custom } : {}) }
    })
  }
}

/** DSH 答案批次（原生卡片里的作答）→ 讨论表单作答。 */
export function fromDshAnswer(questions: readonly DshQuestion[], answer: DshAnswer): FormAnswers {
  const out: FormAnswers = {}
  for (const q of questions) {
    const a = answer.answers.find((x) => x.id === q.id)
    if (!a) continue
    const labels = (q.options ?? []).map((o) => o.label)
    const picked = a.selected.map((s) => labels.indexOf(s)).filter((i) => i >= 0)
    const unknown = a.selected.filter((s) => !labels.includes(s))
    out[q.id] = { picked: (q.options?.length ?? 0) >= 2 ? picked : [], text: [...unknown, a.custom ?? ''].filter((s) => s.trim() !== '').join('；') }
  }
  return out
}

export class QuestionBridge {
  private readonly live = new Map<string, Live>()
  private seq = 0

  constructor(private readonly ports: BridgePorts) {}

  private now(): Date {
    return this.ports.now?.() ?? new Date()
  }

  private async pickDiscussion(board: WorkspaceBoard, sessionId: string, questions: readonly DshQuestion[]): Promise<PluginDiscussion | undefined> {
    const text = questions.map((q) => `${q.header ?? ''} ${q.question}`).join('\n')
    const ids = [...new Set(text.match(MENTION) ?? [])]
    const focus = this.ports.focusOf(sessionId)
    for (const id of [...ids, ...(focus ? [focus] : [])]) {
      const d = await board.get(id).catch(() => undefined)
      if (d && OPEN_STATUSES.has(d.status)) return d
    }
    return undefined
  }

  /** answerer：落讨论、登记，然后挂起直到作答或请求被中止。 */
  async ask(req: AskRequest): Promise<DshAnswer> {
    const form = toFormQuestions(req.questions)
    const board = this.ports.boardFor(req.workspaceId)
    const target = await this.pickDiscussion(board, req.sessionId, req.questions)
    let discussionId: string
    let formKey: string
    if (target) {
      const r: ReplyResult = await board.reply(target.id, req.sessionId, `（会话通过 ask_user_question 提问）\n\n${renderFormBlock(form)}`)
      discussionId = target.id
      formKey = `entry-${r.entryIndex}`
    } else {
      const first = req.questions[0]
      const title = clip(first?.header ? `${first.header}：${first.question}` : (first?.question ?? '需要你确认'), 40)
      const d = await board.create({ title, body: '会话通过 ask_user_question 提问，答案会送回会话。', needsUser: true, createdBy: req.sessionId, questions: form, quick: true })
      discussionId = d.id
      formKey = 'entry-0'
    }
    await this.ports.setFocus(req.sessionId, discussionId)
    const key = req.callId ?? `nocall-${this.now().getTime()}-${++this.seq}`
    await this.ports.tracked.put(key, { callId: key, workspaceId: req.workspaceId, sessionId: req.sessionId, discussionId, formKey, questions: req.questions, form, status: 'open', askedAt: this.now().toISOString() })
    return new Promise<DshAnswer>((resolve, reject) => {
      const live: Live = { resolve, answered: false }
      this.live.set(key, live)
      const onAbort = (): void => {
        // 窗口内作答后 signal 在清理时也会中止（TK-504 实测）：已作答的忽略
        if (live.answered) return
        this.live.delete(key)
        const rec = this.ports.tracked.get(key)
        if (rec && rec.status === 'open') void this.ports.tracked.put(key, { ...rec, status: req.callId ? 'continued' : 'dropped' })
        reject(req.signal?.reason ?? new Error('ask_user_question 已中止'))
      }
      if (req.signal?.aborted) onAbort()
      else req.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** 找某个表单对应的被接管提问（还没送回的）。 */
  findTracked(workspaceId: string, discussionId: string, formKey: string): TrackedQuestion | undefined {
    for (const [, r] of this.ports.tracked.entries()) {
      if (r.workspaceId === workspaceId && r.discussionId === discussionId && r.formKey === formKey && (r.status === 'open' || r.status === 'continued')) return r
    }
    return undefined
  }

  /**
   * 用户在讨论 tab 里填了表单：写进讨论；表单属于一次被接管的提问时送回会话。
   * sessionId 由调用方核对过属于该 workspace；与登记的会话不一致时拒绝送回（讨论里的答复照写）。
   */
  async answer(workspaceId: string, discussionId: string, formKey: string, answers: FormAnswers, note: string, sessionId?: string): Promise<{ reply: ReplyResult; result: DeliverResult }> {
    const tracked = this.findTracked(workspaceId, discussionId, formKey)
    if (tracked && sessionId !== undefined && sessionId !== tracked.sessionId) throw new Error(`这条提问来自另一个会话，不能从会话 ${sessionId} 作答`)
    const reply = await this.ports.boardFor(workspaceId).answerForm(discussionId, formKey, answers, note)
    if (!tracked) return { reply, result: { delivered: 'none' } }
    return { reply, result: await this.deliver(tracked, toDshAnswer(tracked.questions, tracked.form, answers)) }
  }

  private async deliver(t: TrackedQuestion, answer: DshAnswer): Promise<DeliverResult> {
    const at = this.now().toISOString()
    const live = this.live.get(t.callId)
    if (live) {
      live.answered = true
      this.live.delete(t.callId)
      await this.ports.tracked.put(t.callId, { ...t, status: 'answered', answeredAt: at })
      live.resolve(answer)
      return { delivered: 'in-window', callId: t.callId }
    }
    if (t.status !== 'continued') return { delivered: 'failed', callId: t.callId, reason: '会话已不在等这条提问（请求已中止，且没有可迟到回复的 callId）' }
    // 先标记已送回：迟到回复会同步发出 user-question-reply 事件，原生作答的同步逻辑据此跳过
    await this.ports.tracked.put(t.callId, { ...t, status: 'answered', answeredAt: at })
    const ok = await this.ports.lateAnswer(t.sessionId, t.callId, answer).catch(() => false)
    if (ok) return { delivered: 'late', callId: t.callId }
    await this.ports.tracked.put(t.callId, { ...t, status: 'continued' })
    return { delivered: 'failed', callId: t.callId, reason: '会话不接受这条迟到回复（可能已被回答或已失效）' }
  }

  /** 会话里出现了 `user-question-reply`（用户在 DSH 原生卡片里答了迟到的提问）：讨论里同步记一条用户回复。 */
  async onNativeReply(callId: string, answer: DshAnswer): Promise<boolean> {
    const t = this.ports.tracked.get(callId)
    if (!t || (t.status !== 'open' && t.status !== 'continued')) return false
    await this.ports.tracked.put(callId, { ...t, status: 'native', answeredAt: this.now().toISOString() })
    const board = this.ports.boardFor(t.workspaceId)
    await board.reply(t.discussionId, 'user', `（在 DSH 的提问卡片里作答，已直接送回会话）\n\n${assembleAnswer(t.formKey, t.form, fromDshAnswer(t.questions, answer), '')}`, undefined, { answerIfNeedsUser: true })
    return true
  }
}
