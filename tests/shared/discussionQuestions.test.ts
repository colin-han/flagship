import { describe, expect, it } from 'vitest'
import { appendForm, assembleAnswer, entryFormKey, initialAnswers, QUESTION_FORM_KEY, renderFormBlock, type FormQuestion } from '../../src/shared/discussionForm'
import { DISCUSSION_LOG_HEADING } from '../../src/shared/discussionLog'
import { annotateQuestionComments, answerSummary, pendingQuestionComments, pendingQuestionCount, questionComments } from '../../src/shared/discussionQuestions'

const Q1: FormQuestion[] = [
  { id: 'q1', prompt: '方案？', type: 'single', options: ['甲', '乙', '丙'], recommended: [0] },
  { id: 'q2', prompt: '功能？', type: 'multi', options: ['x', 'y'], recommended: [0, 1] },
  { id: 'q3', prompt: '补充？', type: 'text' }
]
const Q2: FormQuestion[] = [{ id: 'a', prompt: '再问一个', type: 'single', options: ['是', '否'] }]

const entry = (at: string, author: string, body: string): string => `### 2026-12-03 ${at} · ${author}\n\n${body}\n`
const disc = (topic: string, ...entries: string[]): string => `${topic}\n\n${DISCUSSION_LOG_HEADING}\n\n${entries.join('\n')}`
const answerOf = (key: string, qs: FormQuestion[], text = ''): string => {
  const a = initialAnswers(qs)
  if (text) a['q3'] = { picked: [], text }
  return assembleAnswer(key, qs, a, '')
}

describe('提问评论的回答状态（D-73）', () => {
  it('一条提问评论：没有回复 → 未回答；之后有指向它的用户答复 → 已回答并带答案摘要', () => {
    const asked = disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)))
    const [c] = questionComments(asked)
    expect(c).toMatchObject({ key: entryFormKey(0), index: 0, answered: false })
    expect(c?.questions).toEqual(Q1)

    const answered = disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:05', 'user', answerOf(entryFormKey(0), Q1, '随便')))
    const [d] = questionComments(answered)
    expect(d?.answered).toBe(true)
    expect(d?.summary).toBe('q1 A · q2 A、B · q3 文字')
  })

  it('多条并存、部分回答：后发的不会让先发的失效；各自独立判定', () => {
    const body = disc(
      '主题',
      entry('10:00', 'architect', renderFormBlock(Q1)),
      entry('10:02', 'architect', renderFormBlock(Q2)),
      entry('10:05', 'user', answerOf(entryFormKey(0), Q1, 'x')) // 只答了第一条
    )
    const cs = questionComments(body)
    expect(cs.map((c) => [c.key, c.answered])).toEqual([
      [entryFormKey(0), true],
      [entryFormKey(1), false]
    ])
    expect(pendingQuestionComments(cs)).toBe(1)
    expect(pendingQuestionCount(cs)).toBe(1)
    const both = disc(body.split(`\n\n${DISCUSSION_LOG_HEADING}`)[0] as string, entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:02', 'architect', renderFormBlock(Q2)), entry('10:05', 'user', answerOf(entryFormKey(1), Q2)), entry('10:06', 'user', answerOf(entryFormKey(0), Q1, 'x')))
    expect(pendingQuestionComments(questionComments(both))).toBe(0)
  })

  it('答复必须在提问之后；指向别的表单的答复不算；普通用户回复不算', () => {
    const early = disc('主题', entry('09:00', 'user', answerOf(entryFormKey(1), Q1, 'x')), entry('10:00', 'architect', renderFormBlock(Q1)))
    // 答复指向 entry-1，但它在提问之前（下标 0 < 1）→ 不算
    expect(questionComments(early)[0]?.answered).toBe(false)
    const other = disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:05', 'user', answerOf('entry-9', Q1, 'x')), entry('10:06', 'user', '我觉得可以'))
    expect(questionComments(other)[0]?.answered).toBe(false)
  })

  it('agent 伪造的答复不算：只认用户的答复', () => {
    const body = disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:01', 'worker-1', answerOf(entryFormKey(0), Q1, 'x')))
    expect(questionComments(body)[0]?.answered).toBe(false)
  })

  it('旧讨论：主题里内嵌表单仍可作答，按 question 键判定', () => {
    const topic = appendForm('旧问题', Q1)
    const open = disc(topic)
    expect(questionComments(open)).toMatchObject([{ key: QUESTION_FORM_KEY, index: -1, answered: false }])
    const done = disc(topic, entry('10:00', 'user', answerOf(QUESTION_FORM_KEY, Q1, 'x')))
    expect(questionComments(done)[0]?.answered).toBe(true)
    expect(pendingQuestionCount(questionComments(done))).toBe(0)
    expect(pendingQuestionCount(questionComments(open))).toBe(3)
  })

  it('旧主题表单 + 新提问评论并存', () => {
    const body = disc(appendForm('旧问题', Q1), entry('10:00', 'architect', renderFormBlock(Q2)), entry('10:05', 'user', answerOf(QUESTION_FORM_KEY, Q1, 'x')))
    expect(questionComments(body).map((c) => [c.key, c.answered])).toEqual([
      [QUESTION_FORM_KEY, true],
      [entryFormKey(0), false]
    ])
  })

  it('没有表单 / 格式异常的正文：没有提问评论', () => {
    expect(questionComments(disc('普通主题', entry('10:00', 'architect', '普通回复')))).toEqual([])
    expect(questionComments('没有讨论记录标题')).toEqual([])
  })

  it('代码块里的 ### 不会错位条目下标', () => {
    const body = disc('主题', entry('10:00', 'architect', '```\n### 2026-12-03 10:01 · x\n```'), entry('10:02', 'architect', renderFormBlock(Q2)))
    expect(questionComments(body)[0]?.key).toBe(entryFormKey(1))
  })
})

describe('答案摘要与 discussion_get 标注', () => {
  it('摘要：选项字母、多选用顿号、其他、文字', () => {
    expect(answerSummary(Q1, { q1: { picked: [3], text: '别的' }, q2: { picked: [0], text: '' }, q3: { picked: [], text: '' } })).toBe('q1 其他 · q2 A · q3 未答')
  })

  it('每条提问评论的条目头后插入已回答 / 未回答标注；存储正文不变；没有提问评论原样返回', () => {
    const body = disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:02', 'architect', renderFormBlock(Q2)), entry('10:05', 'user', answerOf(entryFormKey(0), Q1, 'x')))
    const out = annotateQuestionComments(body)
    expect(out).toContain('### 2026-12-03 10:00 · architect\n\n> 【提问评论 · 已回答 3 题：q1 A · q2 A、B · q3 文字】')
    expect(out).toContain('### 2026-12-03 10:02 · architect\n\n> 【提问评论 · 未回答（1 题）】')
    expect(annotateQuestionComments('普通')).toBe('普通')
  })

  it('旧式主题表单在 ## 讨论记录 前标注', () => {
    const out = annotateQuestionComments(disc(appendForm('旧问题', Q1)))
    expect(out).toContain(`> 【主题中的提问 · 未回答（3 题）】\n\n${DISCUSSION_LOG_HEADING}`)
  })
})
