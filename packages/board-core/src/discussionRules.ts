import type { Discussion, DiscussionStatus } from './types'
import { USER_AUTHOR } from './comments'
import { hasExtraText, parseForm } from './discussionForm'
import { pendingQuestionCount, questionComments } from './discussionQuestions'
import { QUICK_UPGRADE_AGENT_NOTE, QUICK_UPGRADE_USER_NOTE } from './discussionKind'
import { formatMinute } from './format'
import { CONCLUSION_HEADING, conclusionOfMarkdown } from './discussionLinks'
import { splitDiscussionBody } from './discussionLog'

// 讨论回复的状态规则（D-108 M0，自 Flagship 的 BoardStore 抽出）。

/**
 * 「确认」自动升级（D-98）：quick 讨论里 agent 第二次发带问题的提问评论，或用户在表单答复之外追加了文字 → 返回升级说明（调用方去掉 quick）；
 * 不升级返回 undefined。doc 是追加本条回复之前的讨论。
 */
export function quickUpgradeNote(doc: Pick<Discussion, 'quick' | 'body'>, author: string, body: string): string | undefined {
  if (!doc.quick) return undefined
  if (author !== USER_AUTHOR && parseForm(body) !== null && questionComments(doc.body).length > 0) return QUICK_UPGRADE_AGENT_NOTE
  if (author === USER_AUTHOR && hasExtraText(body)) return QUICK_UPGRADE_USER_NOTE
  return undefined
}

/** 讨论记录里的一条：`### 时间 · 作者` + 正文。 */
export const discussionEntry = (now: Date, author: string, body: string): string => `### ${formatMinute(now)} · ${author}\n\n${body.trimEnd()}\n`

/**
 * 回复后的状态（D-73 §3.3 / D-74 §3.4 / TK-469）；explicit 是调用方显式指定的状态，有则直接用。没有显式状态时：
 * - agent 发了带选择题的留言（提问评论）→ needs-user；
 * - 用户回复、answerIfNeedsUser 且讨论在等回答、追加后已没有未回答的提问评论 → answered；
 * - 用户回复了已定论的绑定文件的讨论 → answered（重新打开）；
 * - 用户回复了已关闭的讨论 → answered（重新打开）。
 * 都不满足返回 undefined（不改状态）。doc 是追加本条回复之后的讨论。
 */
export function replyStatus(
  doc: Pick<Discussion, 'status' | 'body' | 'repoPath'>,
  author: string,
  body: string,
  explicit: DiscussionStatus | undefined,
  opts: { answerIfNeedsUser?: boolean } = {}
): DiscussionStatus | undefined {
  if (explicit !== undefined) return explicit
  if (author !== USER_AUTHOR && parseForm(body) !== null) return 'needs-user'
  if (opts.answerIfNeedsUser && doc.status === 'needs-user' && pendingQuestionCount(questionComments(doc.body)) === 0) return 'answered'
  if (author === USER_AUTHOR && doc.status === 'settled' && doc.repoPath) return 'answered'
  if (author === USER_AUTHOR && doc.status === 'closed') return 'answered'
  return undefined
}

/** 读取讨论时补上计算值：待回答的题数（D-73）。 */
export function withPendingQuestions<D extends Discussion>(d: D): D {
  return { ...d, pendingQuestions: pendingQuestionCount(questionComments(d.body)) }
}

/** 关闭（作废）讨论必须写原因。 */
export function assertCloseReason(body: string): void {
  if (body.trim() === '') throw new Error('关闭讨论必须填写原因（body）')
}

/** md 主题里的结论段（`## 结论` 下的非空文字）；没有返回 undefined。html 主题由宿主读主文件后用 conclusionOfHtml。 */
export const markdownConclusion = (d: Pick<Discussion, 'body'>): string | undefined => conclusionOfMarkdown(splitDiscussionBody(d.body)?.question ?? '')

/**
 * 定论（settled，D-95）前主题末尾必须有非空的结论段；已经是 settled 的再次定论不检查。
 * conclusion 是主题里的结论段（md 用 markdownConclusion，html 由宿主读主文件取）。
 * text 主题（本机看板 D-7 / TK-36）豁免：主题是文件原文，不能往里加结论段——定论那条回复就是结论。
 */
export function assertCanSettle(d: Pick<Discussion, 'id' | 'status' | 'topicFormat'>, conclusion: string | undefined): void {
  if (d.status === 'settled' || conclusion !== undefined || d.topicFormat === 'text') return
  throw new Error(`${d.id} 的主题里没有「结论」段，不能定论：先用 discussion_update_topic 在主题末尾写一段非空的 \`${CONCLUSION_HEADING}\`（html 主题写 <h2>结论</h2>），写明最终决定，再 discussion_reply(status="settled")`)
}
