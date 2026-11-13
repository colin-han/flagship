/** 提问讨论的正文：问题描述 + 编号选项（可选）+ 建议的答复格式。 */
export function renderQuestionBody(body: string, options?: readonly string[]): string {
  const opts = (options ?? []).map((o) => o.trim()).filter((o) => o !== '')
  const head = body.trimEnd()
  if (opts.length === 0) return head
  const list = opts.map((o, i) => `${i + 1}. ${o}`).join('\n')
  return `${head}\n\n## 选项\n\n${list}\n\n请回复选项编号（如"选 1"），或直接自由回答。`
}
