import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  answeredForms,
  appendForm,
  assembleAnswer,
  entryFormKey,
  initialAnswers,
  isFormComplete,
  parseAnswer,
  parseForm,
  QUESTION_FORM_KEY,
  stripForm,
  togglePick,
  validateQuestions,
  type FormQuestion
} from '../../src/shared/discussionForm'
import { parseDiscussionBody } from '../../src/shared/discussionLog'
import { renderQuestionBody, renderReplyBody } from '../../src/main/mcp/question'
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

describe('MCP 正文渲染', () => {
  it('questions → 表单；旧 options(≥2) → 一道单选；不足 2 项保持旧写法', () => {
    expect(parseForm(renderQuestionBody('问题', undefined, QS))).toEqual(QS)
    const fromOptions = parseForm(renderQuestionBody('问题', ['甲', '乙']))
    expect(fromOptions).toEqual([{ id: 'q1', prompt: '请选择', type: 'single', options: ['甲', '乙'] }])
    expect(renderQuestionBody('问题', ['唯一'])).toContain('请回复选项编号')
    expect(renderQuestionBody('问题')).toBe('问题')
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
})
