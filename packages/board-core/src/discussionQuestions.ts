import { otherIndex, parseAnswer, parseForm, QUESTION_FORM_KEY, entryFormKey, type FormAnswers, type FormQuestion } from './discussionForm'
import { DISCUSSION_LOG_HEADING, parseDiscussionBody, type DiscussionEntry } from './discussionLog'

/**
 * 提问评论（D-73，TK-382）：讨论记录里带结构化选择题的留言。一条提问评论满足任一条件就不再是「待回答」（TK-407）：
 * 1. 其后有用户回复带了这张表单的结构化答案 → answered（带答案摘要）；
 * 2. 其后有任意用户回复（文字回复，或回答的是别的表单）→ replied；
 * 3. 其后有 agent 发的新提问评论 → superseded。
 * agent 发的普通留言（不带表单）不取消待回答。同时满足多条时按 1 > 2 > 3 取值。
 * 旧讨论的问题陈述里内嵌的表单（key = `question`）同样适用，保持可答。
 */

/** 提问评论不再待回答的原因。 */
export type QuestionResolution = 'answered' | 'replied' | 'superseded'

export interface QuestionComment {
  /** 表单标识：旧式主题内嵌表单为 `question`，讨论记录第 i 条为 `entry-<i>` */
  key: string
  /** 所在记录条目的下标；主题内嵌表单为 -1 */
  index: number
  questions: FormQuestion[]
  /** 不再待回答（resolution 非空）；语义是「不再待回答」而不只是「填了表单」，兼容现有调用方 */
  answered: boolean
  /** 不再待回答的原因；待回答时为 undefined。replied / superseded 时没有表单答案 */
  resolution?: QuestionResolution
  /** 已回答时的作答内容（最后一次） */
  answers?: FormAnswers
  /** 已回答时的答案摘要，如 `q1 A · q2 D · q3 其他` */
  summary?: string
}

/** 一道题的答案简写：选项字母（多选用顿号）、其他、文本题为「文字」。 */
function shortAnswer(q: FormQuestion, a: FormAnswers[string] | undefined): string {
  if (!a) return '未答'
  if (q.type === 'text') return a.text.trim() !== '' ? '文字' : '未答'
  const oi = otherIndex(q)
  const parts = a.picked.filter((n) => n !== oi).map((n) => String.fromCharCode(65 + n))
  if (a.picked.includes(oi) || (q.allowOther !== false && a.text.trim() !== '' && !a.picked.includes(oi))) parts.push('其他')
  return parts.length > 0 ? parts.join('、') : '未答'
}

/** 答案摘要：`q1 A · q2 B、C · q3 其他`。 */
export function answerSummary(questions: readonly FormQuestion[], answers: FormAnswers): string {
  return questions.map((q) => `${q.id} ${shortAnswer(q, answers[q.id])}`).join(' · ')
}

/** 讨论里全部提问评论（含旧式主题内嵌表单），按出现顺序；解析不了的正文返回空数组。 */
export function questionComments(body: string): QuestionComment[] {
  const parsed = parseDiscussionBody(body)
  if (!parsed) return []
  return questionCommentsOf(parsed.question, parsed.entries)
}

export function questionCommentsOf(topic: string, entries: readonly DiscussionEntry[]): QuestionComment[] {
  const out: QuestionComment[] = []
  const resolve = (key: string, index: number, questions: FormQuestion[]): QuestionComment => {
    // 只看这条之后的记录（主题内嵌表单 index = -1，即全部记录）；同一表单取最后一次作答
    let answers: FormAnswers | undefined
    let userReplied = false
    let superseded = false
    for (let j = index + 1; j < entries.length; j++) {
      const e = entries[j] as DiscussionEntry
      if (e.author === 'user') {
        userReplied = true
        const a = parseAnswer(e.body)
        if (a?.form === key) answers = a.answers
      } else if (parseForm(e.body)) {
        superseded = true
      }
    }
    const resolution: QuestionResolution | undefined = answers !== undefined ? 'answered' : userReplied ? 'replied' : superseded ? 'superseded' : undefined
    return { key, index, questions, answered: resolution !== undefined, ...(resolution ? { resolution } : {}), ...(answers ? { answers, summary: answerSummary(questions, answers) } : {}) }
  }
  const topicForm = parseForm(topic)
  if (topicForm) out.push(resolve(QUESTION_FORM_KEY, -1, topicForm))
  entries.forEach((e, i) => {
    if (e.author === 'user') return
    const qs = parseForm(e.body)
    if (qs) out.push(resolve(entryFormKey(i), i, qs))
  })
  return out
}

/** 待回答的提问评论条数。 */
export const pendingQuestionComments = (comments: readonly QuestionComment[]): number => comments.filter((c) => !c.answered).length

/** 待回答的题数（未回答的提问评论里的题目总数）。 */
export const pendingQuestionCount = (comments: readonly QuestionComment[]): number => comments.filter((c) => !c.answered).reduce((n, c) => n + c.questions.length, 0)

const ENTRY_HEAD = /^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · (\S.*?)\s*$/
const FENCE = /^\s*(```|~~~)/

const annotationOf = (c: QuestionComment): string => {
  if (c.resolution === 'answered') return `> 【提问评论 · 已回答 ${c.questions.length} 题：${c.summary ?? ''}】`
  if (c.resolution === 'replied') return '> 【提问评论 · 用户已文字回复，未填表单（请阅读其后的用户回复）】'
  if (c.resolution === 'superseded') return '> 【提问评论 · 已被后续提问取代】'
  return `> 【提问评论 · 未回答（${c.questions.length} 题）】`
}

/**
 * 给 agent 读的讨论正文（discussion_get）：在每条提问评论的条目头后面插一行「已回答 / 用户已文字回复 / 已被后续提问取代 / 未回答」标注（已回答带答案摘要）；
 * 旧式主题内嵌表单在 `## 讨论记录` 之前插一行。存储的正文不变。
 */
export function annotateQuestionComments(body: string): string {
  const comments = questionComments(body)
  if (comments.length === 0) return body
  const byIndex = new Map(comments.filter((c) => c.index >= 0).map((c) => [c.index, c]))
  const legacy = comments.find((c) => c.index < 0)
  const lines = body.split('\n')
  const out: string[] = []
  let inFence = false
  let inLog = false
  let entry = -1
  for (const line of lines) {
    if (FENCE.test(line)) inFence = !inFence
    if (!inFence && !inLog && line.trimEnd() === DISCUSSION_LOG_HEADING) {
      inLog = true
      if (legacy) out.push(annotationOf(legacy).replace('提问评论', '主题中的提问'), '')
    }
    out.push(line)
    if (inLog && !inFence && ENTRY_HEAD.test(line)) {
      entry += 1
      const c = byIndex.get(entry)
      if (c) out.push('', annotationOf(c))
    }
  }
  return out.join('\n')
}
