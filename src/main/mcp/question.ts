import { questionsFromOptions, renderFormBlock, validateQuestions, type FormQuestion } from '../../shared/discussionForm'

/**
 * 提问讨论的拆分（D-73，TK-382）：主题（topic）只放问题描述，结构化表单拆成「提问评论」另起一条留言。
 * - questions：结构化题目（single / multi / text）；
 * - options：旧参数，≥2 项时内部转成一道单选题；不足 2 项时仍按旧写法在主题里只列编号。
 * 主题里不再出现表单；`questionEntry` 是提问评论的正文（可读 markdown + 隐藏表单数据），没有选择题时为 undefined。
 */
export function splitQuestionBody(body: string, options?: readonly string[], questions?: unknown): { topic: string; questionEntry?: string } {
  const head = body.trimEnd()
  if (questions !== undefined) return { topic: head, questionEntry: renderFormBlock(validateQuestions(questions)) }
  const opts = (options ?? []).map((o) => o.trim()).filter((o) => o !== '')
  if (opts.length === 0) return { topic: head }
  if (opts.length >= 2) {
    const qs: FormQuestion[] = questionsFromOptions('请选择', opts)
    return { topic: head, questionEntry: renderFormBlock(qs) }
  }
  const list = opts.map((o, i) => `${i + 1}. ${o}`).join('\n')
  return { topic: `${head}\n\n## 选项\n\n${list}\n\n请回复选项编号（如"选 1"），或直接自由回答。` }
}

/** discussion_reply 追问用：把 questions 表单附到回复正文后面（回复本身就是一条提问评论）；没有 questions 原样返回。 */
export function renderReplyBody(body: string, questions?: unknown): string {
  if (questions === undefined) return body
  const head = body.trimEnd()
  return `${head}${head === '' ? '' : '\n\n'}${renderFormBlock(validateQuestions(questions))}`
}
