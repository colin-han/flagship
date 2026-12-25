/**
 * 讨论里的选择题表单（TK-223）：结构化题目 ↔ 讨论正文 markdown 的纯函数。
 *
 * 一条带表单的正文 = 前文 + 可读 markdown（题干 + 编号选项，agent 用 discussion_get 读到的仍是人话）+ 隐藏注释 `<!-- flagship-form {JSON} -->`。
 * 界面靠隐藏注释渲染表单；提交时组装成普通回复，末尾附 `<!-- flagship-form-answer {JSON} -->`，其中 form 指向表单所在条目。
 */

export type FormQuestionType = 'single' | 'multi' | 'text'

export interface FormQuestion {
  id: string
  prompt: string
  type: FormQuestionType
  options?: string[]
  /** 建议答案的下标 */
  recommended?: number[]
  /** 是否附“其他”自由输入，默认 true（text 题忽略） */
  allowOther?: boolean
  /** 选填：没作答也能提交（默认 false = 必答；旧表单没有该字段，按必答处理） */
  optional?: boolean
}

/** 用户对一道题的作答。 */
export interface FormAnswer {
  /** 选中的选项下标（single 至多一个） */
  picked: number[]
  /** “其他”自由输入 / text 题的文本 */
  text: string
}
export type FormAnswers = Record<string, FormAnswer>

const READABLE_START = '<!-- flagship-form-readable -->'
const READABLE_END = '<!-- /flagship-form-readable -->'
const FORM_RE = /<!--\s*flagship-form\s+(\{[\s\S]*?\})\s*-->/
const ANSWER_RE = /<!--\s*flagship-form-answer\s+(\{[\s\S]*?\})\s*-->/

/** 表单所在位置的标识：问题陈述为 `question`，讨论记录第 i 条为 `entry-<i>`。 */
export const QUESTION_FORM_KEY = 'question'
export const entryFormKey = (index: number): string => `entry-${index}`

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** 校验并规范化题目；不合法抛出带原因的错误（MCP 工具用它给 agent 明确报错）。 */
export function validateQuestions(input: unknown): FormQuestion[] {
  if (!Array.isArray(input) || input.length === 0) throw new Error('questions 必须是非空数组')
  const seen = new Set<string>()
  return input.map((raw, i): FormQuestion => {
    if (!isRecord(raw)) throw new Error(`questions[${i}] 必须是对象`)
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : ''
    const type = raw.type
    if (id === '') throw new Error(`questions[${i}].id 不能为空`)
    if (seen.has(id)) throw new Error(`题号重复：${id}`)
    seen.add(id)
    if (prompt === '') throw new Error(`题 ${id} 的 prompt 不能为空`)
    if (type !== 'single' && type !== 'multi' && type !== 'text') throw new Error(`题 ${id} 的 type 必须是 single / multi / text`)
    const q: FormQuestion = { id, prompt, type }
    if (raw.optional === true) q.optional = true
    if (type !== 'text') {
      const options = Array.isArray(raw.options) ? raw.options.map((o) => (typeof o === 'string' ? o.trim() : '')).filter((o) => o !== '') : []
      if (options.length < 2) throw new Error(`题 ${id}（${type}）至少需要 2 个选项`)
      q.options = options
      if (raw.recommended !== undefined) {
        if (!Array.isArray(raw.recommended) || raw.recommended.some((n) => !Number.isInteger(n) || (n as number) < 0 || (n as number) >= options.length)) throw new Error(`题 ${id} 的 recommended 必须是有效的选项下标`)
        const rec = [...new Set(raw.recommended as number[])]
        if (type === 'single' && rec.length > 1) throw new Error(`单选题 ${id} 的 recommended 至多一项`)
        if (rec.length > 0) q.recommended = rec
      }
      if (raw.allowOther === false) q.allowOther = false
    }
    return q
  })
}

/** 隐藏注释里的 JSON 不能出现 `--`（会提前结束注释）：转义成 -。 */
const escapeComment = (json: string): string => json.replace(/-/g, '\\u002d')

/** 可读 markdown：编号题干 + 编号选项，标注类型与建议。 */
export function renderReadable(questions: readonly FormQuestion[]): string {
  return questions
    .map((q, i) => {
      const kind = q.type === 'multi' ? '（可多选）' : q.type === 'text' ? '（请文字回答）' : ''
      const head = `**${i + 1}. ${q.prompt}**${kind}${q.optional ? '（选填）' : ''}`
      if (q.type === 'text') return head
      const list = (q.options ?? []).map((o, k) => `${k + 1}. ${o}${q.recommended?.includes(k) ? '（建议）' : ''}`).join('\n')
      return `${head}\n\n${list}`
    })
    .join('\n\n')
}

/** 带表单的正文片段（追加在前文后面）：可读部分 + 隐藏表单数据。 */
export function renderFormBlock(questions: readonly FormQuestion[]): string {
  return `${READABLE_START}\n${renderReadable(questions)}\n${READABLE_END}\n<!-- flagship-form ${escapeComment(JSON.stringify({ questions }))} -->`
}

/** 把表单附到前文后面。 */
export function appendForm(body: string, questions: readonly FormQuestion[]): string {
  const head = body.trimEnd()
  return `${head}${head === '' ? '' : '\n\n'}${renderFormBlock(questions)}`
}

/** 从一段正文里取出表单题目；没有或数据损坏返回 null（调用方按普通 markdown 显示）。 */
export function parseForm(text: string): FormQuestion[] | null {
  const m = FORM_RE.exec(text)
  if (!m) return null
  try {
    const data: unknown = JSON.parse(m[1] as string)
    return validateQuestions(isRecord(data) ? data.questions : undefined)
  } catch {
    return null
  }
}

/** 去掉表单的可读部分与隐藏注释（界面用表单取代它们显示）；也去掉答复里的 answer 注释。 */
export function stripForm(text: string): string {
  const i = text.indexOf(READABLE_START)
  const j = text.indexOf(READABLE_END)
  let out = i >= 0 && j > i ? `${text.slice(0, i)}${text.slice(j + READABLE_END.length)}` : text
  out = out.replace(FORM_RE, '').replace(ANSWER_RE, '')
  return out.trim()
}

/** 复制用的正文（TK-569）：保留原文和表单的可读部分（题目、选项、所选答案），只去掉隐藏注释。 */
export function copyableBody(text: string): string {
  return text
    .replace(/^[ \t]*<!--\s*\/?flagship-form-readable\s*-->[ \t]*\n?/gm, '')
    .replace(new RegExp(FORM_RE, 'g'), '')
    .replace(new RegExp(ANSWER_RE, 'g'), '')
    .replace(/^\n+|\s+$/g, '')
}

/** 初始作答状态：建议项预选。 */
export function initialAnswers(questions: readonly FormQuestion[]): FormAnswers {
  return Object.fromEntries(questions.map((q) => [q.id, { picked: [...(q.recommended ?? [])], text: '' }]))
}

/** 一道题是否已答（不看是否选填）。 */
export function isQuestionAnswered(q: FormQuestion, a: FormAnswer | undefined): boolean {
  if (!a) return false
  if (q.type === 'text') return a.text.trim() !== ''
  return a.picked.length > 0 || (q.allowOther !== false && a.text.trim() !== '')
}

/** 全部必答题都答完了才能提交。 */
export const isFormComplete = (questions: readonly FormQuestion[], answers: FormAnswers): boolean => questions.every((q) => q.optional === true || isQuestionAnswered(q, answers[q.id]))

/** 单选 / 多选的选中切换：single 替换，multi 增减。 */
export function togglePick(q: FormQuestion, a: FormAnswer, index: number): FormAnswer {
  if (q.type === 'single') return { ...a, picked: [index] }
  return { ...a, picked: a.picked.includes(index) ? a.picked.filter((n) => n !== index) : [...a.picked, index].sort((x, y) => x - y) }
}

/**
 * 「其他」自由输入的虚拟选项下标 = options.length（超出真实选项，不会与之冲突）。
 * 「其他」行的选中状态就存在 picked 里（TK-279），answer 注释与只读回显无需新字段。
 */
export const otherIndex = (q: FormQuestion): number => q.options?.length ?? 0

/** 「其他」行是否处于选中状态（picked 含虚拟下标）。 */
export const hasOther = (q: FormQuestion, a: FormAnswer): boolean => a.picked.includes(otherIndex(q))

/**
 * 「其他」输入框的文字变化：输入即自动选中「其他」行（single 替换掉之前所选，multi 追加勾选），
 * 清空文字不取消选中（选中与否由选择框控制）。
 */
export function setOtherText(q: FormQuestion, a: FormAnswer, text: string): FormAnswer {
  const i = otherIndex(q)
  if (q.type === 'single') return { picked: [i], text }
  return hasOther(q, a) ? { ...a, text } : { ...a, picked: [...a.picked, i].sort((x, y) => x - y), text }
}

/** 一道题的答复文字：`选 B`、`选 A、C`、`选 A；其他：xxx`、文本题直接是文本。 */
function answerText(q: FormQuestion, a: FormAnswer): string {
  if (q.type === 'text') return a.text.trim()
  const t = a.text.trim()
  const oi = otherIndex(q)
  const letters = a.picked.filter((n) => n !== oi).map((n) => `${String.fromCharCode(65 + n)}（${q.options?.[n] ?? ''}）`)
  // 「其他」两种表达：选中其它行（可无文字，TK-279），或手机端旧式仅文字非空（picked 无虚拟下标）
  const other = q.allowOther === false ? '' : t !== '' ? `其他：${t}` : hasOther(q, a) ? '其他' : ''
  const chosen = letters.length > 0 ? `选 ${letters.join('、')}` : ''
  return [chosen, other].filter((s) => s !== '').join('；')
}

/**
 * 组装答复（普通讨论回复）：每题一行，末尾可附补充，最后是 answer 注释（含所选下标，供只读回显）。
 * formKey = 表单所在位置（QUESTION_FORM_KEY / entryFormKey(i)）。
 */
export function assembleAnswer(formKey: string, questions: readonly FormQuestion[], answers: FormAnswers, note: string): string {
  const lines = questions.map((q, i) => {
    const a = answers[q.id] ?? { picked: [], text: '' }
    // 没作答的选填题写成「（未作答）」，题号对应关系不变
    return `${i + 1}. ${q.prompt}：${q.optional && !isQuestionAnswered(q, a) ? '（未作答）' : answerText(q, a)}`
  })
  const extra = note.trim() !== '' ? `\n\n补充：${note.trim()}` : ''
  const data = escapeComment(JSON.stringify({ form: formKey, answers }))
  return `${lines.join('\n')}${extra}\n\n<!-- flagship-form-answer ${data} -->`
}

/** 回复里的 answer 数据（指向哪个表单、所选内容）；不是表单答复或数据损坏返回 null。 */
export function parseAnswer(text: string): { form: string; answers: FormAnswers } | null {
  const m = ANSWER_RE.exec(text)
  if (!m) return null
  try {
    const d: unknown = JSON.parse(m[1] as string)
    if (!isRecord(d) || typeof d.form !== 'string' || !isRecord(d.answers)) return null
    const answers: FormAnswers = {}
    for (const [id, v] of Object.entries(d.answers)) {
      if (!isRecord(v)) continue
      answers[id] = { picked: Array.isArray(v.picked) ? v.picked.filter((n): n is number => Number.isInteger(n)) : [], text: typeof v.text === 'string' ? v.text : '' }
    }
    return { form: d.form, answers }
  } catch {
    return null
  }
}

/** 用户回复里有没有表单答复之外的文字（D-98）：纯文字回复，或答复后附了「补充：…」。 */
export function hasExtraText(body: string): boolean {
  if (parseAnswer(body) === null) return body.trim() !== ''
  return /\n\n补充：/.test(body)
}

/** 已被作答的表单位置 → 作答内容（取每个表单的最后一次答复）。entries 是讨论记录（作者 + 正文）。 */
export function answeredForms(entries: ReadonlyArray<{ author: string; body: string }>): Map<string, FormAnswers> {
  const out = new Map<string, FormAnswers>()
  for (const e of entries) {
    if (e.author !== 'user') continue
    const a = parseAnswer(e.body)
    if (a) out.set(a.form, a.answers)
  }
  return out
}

/** question_to_user 旧的 options 参数 → 一道单选题。 */
export function questionsFromOptions(prompt: string, options: readonly string[]): FormQuestion[] {
  return validateQuestions([{ id: 'q1', prompt, type: 'single', options: [...options] }])
}
