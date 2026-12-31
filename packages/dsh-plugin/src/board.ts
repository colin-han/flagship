import {
  assembleAnswer,
  assertCanSettle,
  assertCloseReason,
  CONCLUSION_HEADING,
  DISCUSSION_LOG_HEADING,
  discussionEntry,
  markdownConclusion,
  parseDiscussionBody,
  questionComments,
  questionEditedText,
  quickUpgradeNote,
  renderFormBlock,
  replyStatus,
  splitDiscussionBody,
  USER_AUTHOR,
  withPendingQuestions,
  type DiscussionStatus,
  type FormAnswers,
  type FormQuestion
} from '@flagship/board-core'
import type { KeyedMutex } from './mutex'
import type { DomainStorage } from './storage'
import type { PluginDiscussion } from './types'

// 一个 workspace 的话题操作（D-108 M1）：语义与 Flagship 的 BoardStore 一致，规则全部来自 board-core；
// 去掉了 Flagship 专属的部分（绑定仓库文件、html 正文、inputSeq、附图、关联任务的同步）。

export interface CreateInput {
  title: string
  body: string
  needsUser: boolean
  createdBy: string
  /** 结构化选择题：另起一条「提问评论」，不放进正文 */
  questions?: FormQuestion[]
  quick?: boolean
}

export interface ReplyResult {
  discussion: PluginDiscussion
  /** 本条回复在讨论记录里的下标（表单 key = entry-<index>） */
  entryIndex: number
  statusChanged: boolean
}

const idNumber = (id: string): number => Number(id.slice(id.lastIndexOf('-') + 1))

export class WorkspaceBoard {
  constructor(
    private readonly storage: DomainStorage,
    private readonly mutex: KeyedMutex,
    private readonly now: () => Date = () => new Date()
  ) {}

  get workspaceId(): string {
    return this.storage.workspaceId
  }

  private locked<R>(fn: () => Promise<R>): Promise<R> {
    return this.mutex.run(this.storage.workspaceId, fn)
  }

  async list(status?: DiscussionStatus): Promise<PluginDiscussion[]> {
    const all = await this.storage.listDiscussions()
    return all.filter((d) => status === undefined || d.status === status).map((d) => withPendingQuestions(d))
  }

  async get(id: string): Promise<PluginDiscussion> {
    return withPendingQuestions(await this.storage.getDiscussion(id))
  }

  async exists(id: string): Promise<boolean> {
    return this.storage.getDiscussion(id).then(
      () => true,
      () => false
    )
  }

  private async save(d: PluginDiscussion): Promise<void> {
    // pendingQuestions 是读取时计算的值，不落盘
    const rest = { ...d }
    delete rest.pendingQuestions
    await this.storage.putDiscussion(rest)
  }

  async create(input: CreateInput): Promise<PluginDiscussion> {
    if (input.title.trim() === '') throw new Error('title 不能为空')
    return this.locked(async () => {
      const all = await this.storage.listDiscussions()
      const n = all.reduce((m, d) => Math.max(m, idNumber(d.id)), 0) + 1
      const id = `D-${n}`
      const now = this.now()
      const question = input.questions && input.questions.length > 0 ? `\n${discussionEntry(now, input.createdBy, renderFormBlock(input.questions))}` : ''
      const d: PluginDiscussion = {
        id,
        title: input.title.trim(),
        status: input.needsUser || question !== '' ? 'needs-user' : 'discussing',
        createdBy: input.createdBy,
        subscribers: input.createdBy === USER_AUTHOR ? [] : [input.createdBy],
        linkedDocs: [],
        ...(input.quick ? { quick: true } : {}),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        body: `${input.body.trimEnd()}\n\n${DISCUSSION_LOG_HEADING}\n${question}`
      }
      await this.save(d)
      await this.storage.appendEvent({ actor: input.createdBy, kind: 'discussion_created', ref: id, text: `创建话题：${d.title}` })
      return withPendingQuestions(d)
    })
  }

  /**
   * 回复话题，可同时改状态（与 Flagship 的 discussion_reply 一致）：
   * - closed 必须写原因；settled 前正文末尾要有非空的 `## 结论` 段（已是 settled 的不再检查）；
   * - quick 话题里 agent 再次提问、用户在表单外追加文字时自动升级为普通「讨论」；
   * - 没有显式状态时按 board-core 的 replyStatus 推断。
   */
  async reply(id: string, author: string, body: string, status?: DiscussionStatus, opts: { answerIfNeedsUser?: boolean } = {}): Promise<ReplyResult> {
    if (status === 'closed') assertCloseReason(body)
    if (body.trim() === '') throw new Error('回复内容不能为空')
    return this.locked(async () => {
      const doc = await this.storage.getDiscussion(id)
      if (status === 'settled') assertCanSettle(doc, markdownConclusion(doc))
      const now = this.now()
      const upgradeNote = quickUpgradeNote(doc, author, body)
      if (upgradeNote) delete doc.quick
      doc.body = `${doc.body.trimEnd()}\n\n${discussionEntry(now, author, body)}`
      const next = replyStatus(doc, author, body, status, opts)
      const statusChanged = next !== undefined && next !== doc.status
      if (next !== undefined) doc.status = next
      doc.updatedAt = now.toISOString()
      await this.save(doc)
      await this.storage.appendEvent({ actor: author, kind: 'discussion_replied', ref: id, text: `回复话题 ${id}` })
      if (upgradeNote) await this.storage.appendEvent({ actor: author, kind: 'discussion_replied', ref: id, text: `话题 ${id}${upgradeNote}` })
      if (statusChanged) await this.storage.appendEvent({ actor: author, kind: 'discussion_status', ref: id, text: `话题 ${id} 状态变为 ${doc.status}` })
      const entries = parseDiscussionBody(doc.body)?.entries ?? []
      return { discussion: withPendingQuestions(doc), entryIndex: entries.length - 1, statusChanged }
    })
  }

  /** 用户填写提问评论的表单：组装成带 answer 注释的用户回复（answerIfNeedsUser：答完全部提问后变 answered）。 */
  async answerForm(id: string, formKey: string, answers: FormAnswers, note: string): Promise<ReplyResult> {
    const d = await this.storage.getDiscussion(id)
    const form = questionComments(d.body).find((c) => c.key === formKey)
    if (!form) throw new Error(`${id} 里没有表单 ${formKey}`)
    return this.reply(id, USER_AUTHOR, assembleAnswer(formKey, form.questions, answers, note), undefined, { answerIfNeedsUser: true })
  }

  /**
   * 更新 md 正文（`## 讨论记录` 之前的部分）：旧版本存进 history，同一次写入以 author 的名义追加「已更新正文（v<n>）：<reason>」。
   * 已定论的话题也允许更新（用来写最终结论）。
   */
  async updateTopic(id: string, author: string, content: string, reason: string): Promise<PluginDiscussion> {
    if (!reason.trim()) throw new Error('必须附修改原因 reason（说明改了什么、为什么）')
    if (!content.trim()) throw new Error('正文不能为空')
    return this.locked(async () => {
      const doc = await this.storage.getDiscussion(id)
      const parts = splitDiscussionBody(doc.body)
      if (!parts) throw new Error(`话题 ${id} 的正文格式异常（缺少“${DISCUSSION_LOG_HEADING}”标题），不能修改正文`)
      const next = content.replace(/\r\n/g, '\n').trim()
      if (next === parts.question) throw new Error('新的正文与当前内容相同，没有修改')
      if (splitDiscussionBody(`${next}\n\n${parts.log}`)?.question !== next) throw new Error(`正文内容里有单独一行的“${DISCUSSION_LOG_HEADING}”标题或未闭合的代码块，无法作为话题正文`)
      const prev = doc.questionVersion ?? 1
      const version = prev + 1
      const now = this.now()
      doc.history = [...(doc.history ?? []), { version: prev, editedAt: now.toISOString(), editedBy: author, reason: reason.trim(), content: parts.question }]
      doc.body = `${next}\n\n${parts.log.trimEnd()}\n\n${discussionEntry(now, author, questionEditedText(version, reason))}`
      doc.questionVersion = version
      doc.updatedAt = now.toISOString()
      await this.save(doc)
      await this.storage.appendEvent({ actor: author, kind: 'discussion_replied', ref: id, text: `更新话题 ${id} 的正文（v${version}）：${reason.trim()}` })
      return withPendingQuestions(doc)
    })
  }

  /**
   * 用户在 tab 里定论：正文还没有结论段时，先把用户写的结论追加到正文末尾（`## 结论`），再定论。
   * 正文已有结论段时 conclusion 可以为空。text 正文不追加（原文里不能有结论段）：用户写的结论放进定论那条回复。
   */
  async settleByUser(id: string, conclusion: string, note: string): Promise<PluginDiscussion> {
    const d = await this.storage.getDiscussion(id)
    const text = conclusion.trim()
    if (d.topicFormat === 'text') {
      // text 正文是文件原文（Flagship 的文本文件话题，本机看板 D-7），不能往里写结论段：结论就是定论这条回复
      const body = [text, note.trim()].filter(Boolean).join('\n\n') || '定论。'
      return (await this.reply(id, USER_AUTHOR, body, 'settled')).discussion
    }
    if (markdownConclusion(d) === undefined) {
      if (text === '') throw new Error('定论前要写结论：正文里还没有「结论」段')
      const topic = splitDiscussionBody(d.body)?.question ?? ''
      await this.updateTopic(id, USER_AUTHOR, `${topic.trimEnd()}\n\n${CONCLUSION_HEADING}\n\n${text}`, '用户在话题 tab 里写下结论并定论')
    }
    return (await this.reply(id, USER_AUTHOR, note.trim() || '定论。', 'settled')).discussion
  }

  async subscribe(id: string, session: string): Promise<PluginDiscussion> {
    return this.locked(async () => {
      const doc = await this.storage.getDiscussion(id)
      if (!doc.subscribers.includes(session)) {
        doc.subscribers = [...doc.subscribers, session]
        doc.updatedAt = this.now().toISOString()
        await this.save(doc)
      }
      return withPendingQuestions(doc)
    })
  }
}
