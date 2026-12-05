import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  answeredForms,
  appendForm,
  assembleAnswer,
  entryFormKey,
  hasOther,
  initialAnswers,
  isFormComplete,
  otherIndex,
  parseAnswer,
  parseForm,
  QUESTION_FORM_KEY,
  setOtherText,
  stripForm,
  togglePick,
  validateQuestions,
  type FormQuestion
} from '../../src/shared/discussionForm'
import { parseDiscussionBody } from '../../src/shared/discussionLog'
import { renderReplyBody, splitQuestionBody } from '../../src/main/mcp/question'
import { FormFields } from '../../src/renderer/components/DiscussionForm'

const QS: FormQuestion[] = [
  { id: 'q1', prompt: '用哪个方案？', type: 'single', options: ['A', 'B', 'C'], recommended: [1] },
  { id: 'q2', prompt: '启用哪些功能？', type: 'multi', options: ['x', 'y', 'z'], recommended: [0, 2] },
  { id: 'q3', prompt: '还有补充吗？', type: 'text' }
]

describe('validateQuestions', () => {
  it('规范化合法题目；非法给出明确原因', () => {
    expect(validateQuestions(QS)).toEqual(QS)
    expect(() => validateQuestions([])).toThrow('非空数组')
    expect(() => validateQuestions([{ id: 'a', prompt: 'p', type: 'single', options: ['only'] }])).toThrow('至少需要 2 个选项')
    expect(() => validateQuestions([{ id: 'a', prompt: 'p', type: 'single', options: ['x', 'y'], recommended: [5] }])).toThrow('recommended')
    expect(() => validateQuestions([{ id: 'a', prompt: 'p', type: 'single', options: ['x', 'y'], recommended: [0, 1] }])).toThrow('至多一项')
    expect(() => validateQuestions([{ id: 'a', prompt: 'p', type: 'text' }, { id: 'a', prompt: 'p', type: 'text' }])).toThrow('重复')
    expect(() => validateQuestions([{ id: 'a', prompt: 'p', type: 'radio' }])).toThrow('type')
  })
})

describe('表单正文的生成与解析', () => {
  it('可读 markdown + 隐藏数据，往返一致；旧文本不受影响', () => {
    const body = appendForm('请选择', QS)
    expect(body).toContain('1. 用哪个方案？')
    expect(body).toContain('（可多选）')
    expect(body).toContain('2. B（建议）')
    expect(body).toContain('<!-- flagship-form ')
    expect(parseForm(body)).toEqual(QS)
    expect(parseForm('普通文本')).toBeNull()
    expect(stripForm(body)).toBe('请选择')
  })
  it('选项含 -- 不会提前结束注释', () => {
    const qs = validateQuestions([{ id: 'a', prompt: 'p --> x', type: 'single', options: ['--', '-->'] }])
    expect(parseForm(appendForm('', qs))).toEqual(qs)
  })
  it('损坏的表单数据按普通文本处理', () => {
    expect(parseForm('<!-- flagship-form {"questions": 1} -->')).toBeNull()
    expect(parseForm('<!-- flagship-form {oops} -->')).toBeNull()
  })
})

describe('MCP 正文拆分（D-73）', () => {
  it('questions → 主题不含表单，表单单独成提问评论；旧 options(≥2) → 一道单选；不足 2 项保持旧写法', () => {
    const withQs = splitQuestionBody('问题', undefined, QS)
    expect(withQs.topic).toBe('问题')
    expect(parseForm(withQs.topic)).toBeNull()
    expect(parseForm(withQs.questionEntry ?? '')).toEqual(QS)
    const fromOptions = splitQuestionBody('问题', ['甲', '乙'])
    expect(fromOptions.topic).toBe('问题')
    expect(parseForm(fromOptions.questionEntry ?? '')).toEqual([{ id: 'q1', prompt: '请选择', type: 'single', options: ['甲', '乙'] }])
    expect(splitQuestionBody('问题', ['唯一']).topic).toContain('请回复选项编号')
    expect(splitQuestionBody('问题', ['唯一']).questionEntry).toBeUndefined()
    expect(splitQuestionBody('问题')).toEqual({ topic: '问题' })
    expect(renderReplyBody('追问')).toBe('追问')
    expect(parseForm(renderReplyBody('追问', QS))).toEqual(QS)
    expect(() => renderReplyBody('追问', [{ id: 'a', prompt: 'p', type: 'single' }])).toThrow()
  })
})

describe('作答', () => {
  it('建议项预选；必答没答完不能提交；single 替换、multi 增减', () => {
    const a = initialAnswers(QS)
    expect(a.q1?.picked).toEqual([1])
    expect(a.q2?.picked).toEqual([0, 2])
    expect(isFormComplete(QS, a)).toBe(false) // q3 文本题还没答
    const done = { ...a, q3: { picked: [], text: '没有' } }
    expect(isFormComplete(QS, done)).toBe(true)
    expect(isFormComplete(QS, { ...done, q2: { picked: [], text: '' } })).toBe(false)
    expect(isFormComplete(QS, { ...done, q2: { picked: [], text: '都不要' } })).toBe(true) // “其他”也算答了
    const q1 = QS[0] as FormQuestion
    const q2 = QS[1] as FormQuestion
    expect(togglePick(q1, { picked: [1], text: '' }, 2).picked).toEqual([2])
    expect(togglePick(q2, { picked: [0, 2], text: '' }, 1).picked).toEqual([0, 1, 2])
    expect(togglePick(q2, { picked: [0, 2], text: '' }, 0).picked).toEqual([2])
  })

  it('组装成普通回复（逐行 + 补充 + answer 注释），能解析回所选内容', () => {
    const answers = { q1: { picked: [1], text: '' }, q2: { picked: [0, 2], text: '另外 w' }, q3: { picked: [], text: '没有' } }
    const text = assembleAnswer(QUESTION_FORM_KEY, QS, answers, '尽快')
    expect(text).toContain('1. 用哪个方案？：选 B（B）')
    expect(text).toContain('2. 启用哪些功能？：选 A（x）、C（z）；其他：另外 w')
    expect(text).toContain('3. 还有补充吗？：没有')
    expect(text).toContain('补充：尽快')
    expect(parseAnswer(text)).toEqual({ form: QUESTION_FORM_KEY, answers })
    expect(stripForm(text)).not.toContain('flagship-form')
    expect(parseAnswer('随便回复')).toBeNull()
  })

  it('「其他」虚拟选项：输入自动选中（single 替换 / multi 追加），清空不取消；点选择框切换', () => {
    const q1 = QS[0] as FormQuestion // single，options 3 个 → otherIndex 3
    const q2 = QS[1] as FormQuestion // multi
    expect(otherIndex(q1)).toBe(3)
    expect(hasOther(q1, { picked: [1], text: '' })).toBe(false)
    // single：输入文字自动选中「其他」，替换之前所选（含建议预选）
    let a = setOtherText(q1, { picked: [1], text: '' }, '自定义')
    expect(a).toEqual({ picked: [3], text: '自定义' })
    // 再选普通选项 → 「其他」被替换；再点「其他」选择框 → 回到选中，文字保留
    a = togglePick(q1, a, 0)
    expect(a).toEqual({ picked: [0], text: '自定义' })
    a = togglePick(q1, a, otherIndex(q1))
    expect(a).toEqual({ picked: [3], text: '自定义' })
    // multi：输入文字追加勾选并保持排序；已选中时继续输入不重复；清空不取消选中
    const m1 = setOtherText(q2, { picked: [0, 2], text: '' }, '另外')
    expect(m1).toEqual({ picked: [0, 2, 3], text: '另外' })
    expect(setOtherText(q2, m1, '另外再改').picked).toEqual([0, 2, 3])
    expect(setOtherText(q2, m1, '').picked).toEqual([0, 2, 3])
    // multi 点「其他」选择框可取消勾选；只选「其他」没输入文字也算已答（不强制非空）
    expect(togglePick(q2, m1, otherIndex(q2)).picked).toEqual([0, 2])
    expect(isFormComplete(QS, { q1: { picked: [3], text: '' }, q2: { picked: [0], text: '' }, q3: { picked: [], text: '没有' } })).toBe(true)
  })

  it('答复组装兼容两种「其他」表达：选中其它（可无文字）；手机端旧式仅填文字', () => {
    // 新桌面端交互：选中「其他」+ 文字
    const picked = { q1: { picked: [3], text: '自定义' }, q2: { picked: [0, 2, 3], text: '另外 w' }, q3: { picked: [], text: '没有' } }
    const text = assembleAnswer(QUESTION_FORM_KEY, QS, picked, '')
    expect(text).toContain('1. 用哪个方案？：其他：自定义')
    expect(text).toContain('2. 启用哪些功能？：选 A（x）、C（z）；其他：另外 w')
    // 选中「其他」但没输入文字：只写「其他」
    expect(assembleAnswer(QUESTION_FORM_KEY, QS, { ...picked, q1: { picked: [3], text: '' } }, '')).toContain('1. 用哪个方案？：其他')
    // 手机端旧式：picked 无虚拟下标、仅文字非空，组装不变
    const legacy = { q1: { picked: [1], text: '' }, q2: { picked: [0, 2], text: '另外 w' }, q3: { picked: [], text: '没有' } }
    const legacyText = assembleAnswer(QUESTION_FORM_KEY, QS, legacy, '')
    expect(legacyText).toContain('1. 用哪个方案？：选 B（B）')
    expect(legacyText).toContain('2. 启用哪些功能？：选 A（x）、C（z）；其他：另外 w')
  })

  it('answeredForms：只认用户的答复，按表单位置归集', () => {
    const body = `${appendForm('问题', QS)}\n\n## 讨论记录\n\n### 2026-11-20 10:00 · flagship-architect\n\n${appendForm('追问', QS)}\n\n### 2026-11-20 10:05 · user\n\n${assembleAnswer(entryFormKey(0), QS, initialAnswers(QS), '')}\n`
    const parsed = parseDiscussionBody(body)
    expect(parsed).not.toBeNull()
    const answered = answeredForms(parsed?.entries ?? [])
    expect([...answered.keys()]).toEqual(['entry-0'])
    expect(parseForm(parsed?.question ?? '')).toEqual(QS) // 问题陈述里的表单仍未作答
    expect(parseForm(parsed?.entries[0]?.body ?? '')).toEqual(QS)
  })
})

describe('FormFields 渲染', () => {
  const html = (readOnly: boolean, answers = initialAnswers(QS)): string => renderToStaticMarkup(createElement(FormFields, { questions: QS, answers, readOnly }))
  it('单选 radio、多选 checkbox、文本 textarea；建议标注并预选', () => {
    const h = html(false)
    expect(h).toContain('type="radio"')
    expect(h).toContain('type="checkbox"')
    expect(h).toContain('<textarea')
    expect(h).toContain('建议')
    expect((h.match(/checked=""/g) ?? []).length).toBe(3) // q1 的 B、q2 的 x / z
    expect(h).toContain('data-missing') // q3 未答
    expect(h).toContain('其他（自由输入）')
  })
  it('已作答只读：fieldset disabled，回显所选，不标缺项', () => {
    const answers = { q1: { picked: [2], text: '' }, q2: { picked: [1], text: '' }, q3: { picked: [], text: '没有' } }
    const h = html(true, answers)
    expect((h.match(/<fieldset[^>]*disabled/g) ?? []).length).toBe(3)
    expect((h.match(/checked=""/g) ?? []).length).toBe(2)
    expect(h).not.toContain('data-missing')
    expect(h).not.toContain('其他（自由输入）') // 没填“其他”就不显示输入框
  })
  it('「其他」是带选择框的一行选项：单选 radio / 多选 checkbox，编辑态默认未选中', () => {
    const h = html(false)
    expect((h.match(/type="radio"/g) ?? []).length).toBe(4) // q1 的 3 个选项 + 「其他」
    expect((h.match(/type="checkbox"/g) ?? []).length).toBe(4) // q2 的 3 个选项 + 「其他」
    expect((h.match(/checked=""/g) ?? []).length).toBe(3) // 「其他」行未选中
    expect(h).toContain('dform-other-row')
  })
  it('已作答含「其他」：选择框回显选中；旧式仅文字的答复也回显选中', () => {
    const withOther = { q1: { picked: [3], text: '自定义' }, q2: { picked: [0, 2, 3], text: '' }, q3: { picked: [], text: '没有' } }
    const h = html(true, withOther)
    expect(h).toContain('其他（自由输入）')
    expect((h.match(/checked=""/g) ?? []).length).toBe(4) // q1 的「其他」、q2 的 A / C / 「其他」
    // 手机端旧式答复：picked 无虚拟下标、text 非空 → 「其他」行也显示为选中
    const legacy = { q1: { picked: [2], text: '' }, q2: { picked: [1], text: '旧答复' }, q3: { picked: [], text: '没有' } }
    expect(html(true, legacy)).toContain('其他（自由输入）')
  })
})

describe('选填题（TK-404）', () => {
  const OQS: FormQuestion[] = [
    { id: 'q1', prompt: '选哪个', type: 'single', options: ['甲', '乙'] },
    { id: 'q2', prompt: '补充', type: 'text', optional: true },
    { id: 'q3', prompt: '再选', type: 'multi', options: ['丙', '丁'], optional: true }
  ]
  it('validateQuestions 接受 optional；缺省 / false 都是必答', () => {
    expect(validateQuestions(OQS).map((q) => q.optional)).toEqual([undefined, true, true])
    expect(validateQuestions([{ id: 'a', prompt: 'x', type: 'text', optional: false }])[0]?.optional).toBeUndefined()
  })
  it('isFormComplete：只剩选填题未答为 true；必答未答为 false', () => {
    const a = initialAnswers(OQS)
    expect(isFormComplete(OQS, a)).toBe(false)
    expect(isFormComplete(OQS, { ...a, q1: { picked: [0], text: '' } })).toBe(true)
  })
  it('assembleAnswer：未答的选填题写「（未作答）」，题号不变；答了的照常', () => {
    const a = { ...initialAnswers(OQS), q1: { picked: [1], text: '' } }
    const out = assembleAnswer(QUESTION_FORM_KEY, OQS, a, '')
    expect(out).toContain('1. 选哪个：选 B（乙）')
    expect(out).toContain('2. 补充：（未作答）')
    expect(out).toContain('3. 再选：（未作答）')
    expect(assembleAnswer(QUESTION_FORM_KEY, OQS, { ...a, q2: { picked: [], text: '有' } }, '')).toContain('2. 补充：有')
  })
  it('可读 markdown 标注（选填）；渲染表单时选填题不标 data-missing', () => {
    expect(appendForm('x', OQS)).toContain('**2. 补充**（请文字回答）（选填）')
    const html = renderToStaticMarkup(createElement(FormFields, { questions: OQS, answers: initialAnswers(OQS), readOnly: false }))
    expect(html).toContain('（选填）')
    expect(html.match(/data-missing/g)?.length).toBe(1)
  })
})
