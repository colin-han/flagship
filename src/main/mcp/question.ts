import { appendForm, questionsFromOptions, validateQuestions, type FormQuestion } from '../../shared/discussionForm'

/**
 * 提问讨论的正文（TK-223）：问题描述 + 结构化表单（可读 markdown + 隐藏表单数据，界面渲染成可点选的表单）。
 * - questions：结构化题目（single / multi / text）；
 * - options：旧参数，≥2 项时内部转成一道单选题；不足 2 项时仍按旧写法只列编号。
 */
export function renderQuestionBody(body: string, options?: readonly string[], questions?: unknown): string {
  return withQuestions(body, questions, options)
}

/** discussion_reply 追问用：把 questions 表单附到回复正文后面；没有 questions 原样返回。 */
export function renderReplyBody(body: string, questions?: unknown): string {
  return questions === undefined ? body : appendForm(body, validateQuestions(questions))
}

function withQuestions(body: string, questions: unknown, options?: readonly string[]): string {
  const head = body.trimEnd()
  if (questions !== undefined) return appendForm(head, validateQuestions(questions))
  const opts = (options ?? []).map((o) => o.trim()).filter((o) => o !== '')
  if (opts.length === 0) return head
  if (opts.length >= 2) {
    const qs: FormQuestion[] = questionsFromOptions('请选择', opts)
    return appendForm(head, qs)
  }
  const list = opts.map((o, i) => `${i + 1}. ${o}`).join('\n')
  return `${head}\n\n## 选项\n\n${list}\n\n请回复选项编号（如"选 1"），或直接自由回答。`
}
