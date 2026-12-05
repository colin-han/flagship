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

  it('多条并存：用户回答了先发的，其后的用户回复也让后发的算已答复（replied）；各自独立判定', () => {
    const body = disc(
      '主题',
      entry('10:00', 'architect', renderFormBlock(Q1)),
      entry('10:02', 'architect', renderFormBlock(Q2)),
      entry('10:05', 'user', answerOf(entryFormKey(0), Q1, 'x')) // 只答了第一条
    )
    const cs = questionComments(body)
    expect(cs.map((c) => [c.key, c.resolution])).toEqual([
      [entryFormKey(0), 'answered'],
      [entryFormKey(1), 'replied'] // 其后的用户回复回答的是别的表单：算已回复
    ])
    expect(pendingQuestionComments(cs)).toBe(0)
    expect(pendingQuestionCount(cs)).toBe(0)
    const both = disc(body.split(`\n\n${DISCUSSION_LOG_HEADING}`)[0] as string, entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:02', 'architect', renderFormBlock(Q2)), entry('10:05', 'user', answerOf(entryFormKey(1), Q2)), entry('10:06', 'user', answerOf(entryFormKey(0), Q1, 'x')))
    expect(pendingQuestionComments(questionComments(both))).toBe(0)
  })

  it('答复必须在提问之后：提问之前的用户答复不算', () => {
    const early = disc('主题', entry('09:00', 'user', answerOf(entryFormKey(1), Q1, 'x')), entry('10:00', 'architect', renderFormBlock(Q1)))
    // 答复指向 entry-1，但它在提问之前（下标 0 < 1）→ 不算
    expect(questionComments(early)[0]?.answered).toBe(false)
  })

  it('提问后用户文字回复 → 不再待回答（replied），没有表单答案', () => {
    const body = disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:06', 'user', '我觉得可以'))
    const [c] = questionComments(body)
    expect(c).toMatchObject({ answered: true, resolution: 'replied' })
    expect(c?.answers).toBeUndefined()
    expect(c?.summary).toBeUndefined()
    expect(pendingQuestionCount(questionComments(body))).toBe(0)
  })

  it('提问后用户回答的是别的表单 → 也是 replied', () => {
    const body = disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:05', 'user', answerOf('entry-9', Q1, 'x')))
    expect(questionComments(body)[0]).toMatchObject({ answered: true, resolution: 'replied' })
  })

  it('提问后 agent 又发新提问 → 旧提问 superseded、新提问待回答', () => {
    const body = disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:02', 'architect', renderFormBlock(Q2)))
    const cs = questionComments(body)
    expect(cs.map((c) => [c.key, c.answered, c.resolution])).toEqual([
      [entryFormKey(0), true, 'superseded'],
      [entryFormKey(1), false, undefined]
    ])
    expect(pendingQuestionComments(cs)).toBe(1)
    expect(pendingQuestionCount(cs)).toBe(1) // 只数新提问的 1 题
  })

  it('提问后只有 agent 普通留言 → 仍待回答', () => {
    const body = disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:01', 'architect', '补一句说明'), entry('10:02', 'worker-1', '另一个 agent 的留言'))
    expect(questionComments(body)[0]).toMatchObject({ answered: false })
    expect(questionComments(body)[0]?.resolution).toBeUndefined()
    expect(pendingQuestionCount(questionComments(body))).toBe(3)
  })

  it('提问后用户填了表单 → answered 带摘要；同时有用户文字回复和新提问时表单答复优先（answered > replied > superseded）', () => {
    const body = disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:02', 'architect', renderFormBlock(Q2)), entry('10:03', 'user', '先说一句'), entry('10:05', 'user', answerOf(entryFormKey(0), Q1, 'x')))
    const [a, b] = questionComments(body)
    expect(a).toMatchObject({ resolution: 'answered', summary: 'q1 A · q2 A、B · q3 文字' })
    expect(b?.resolution).toBe('replied') // 文字回复优先于被取代的判定（b 之后只有用户回复）
    const mixed = disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:01', 'user', '文字回复'), entry('10:02', 'architect', renderFormBlock(Q2)))
    expect(questionComments(mixed)[0]?.resolution).toBe('replied') // 文字回复优先于被取代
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
    expect(questionComments(body).map((c) => [c.key, c.resolution])).toEqual([
      [QUESTION_FORM_KEY, 'answered'],
      [entryFormKey(0), 'replied'] // 其后的用户回复回答的是主题里的表单：算已回复
    ])
    // 新提问评论发在主题表单之后、用户还没回复：主题表单被取代，新提问待回答
    const asked = disc(appendForm('旧问题', Q1), entry('10:00', 'architect', renderFormBlock(Q2)))
    expect(questionComments(asked).map((c) => [c.key, c.resolution])).toEqual([
      [QUESTION_FORM_KEY, 'superseded'],
      [entryFormKey(0), undefined]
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
    expect(out).toContain('### 2026-12-03 10:02 · architect\n\n> 【提问评论 · 用户已文字回复，未填表单（请阅读其后的用户回复）】')
    expect(annotateQuestionComments('普通')).toBe('普通')
  })

  it('四种状态各有标注：已回答、用户已文字回复、已被后续提问取代、未回答', () => {
    const out = annotateQuestionComments(
      disc(
        '主题',
        entry('10:00', 'architect', renderFormBlock(Q1)), // 被 10:02 的新提问取代
        entry('10:02', 'architect', renderFormBlock(Q2)), // 之后有用户文字回复
        entry('10:03', 'user', '我直接说吧'),
        entry('10:05', 'architect', renderFormBlock(Q1)), // 未回答
        entry('10:06', 'architect', '补充说明')
      )
    )
    // 10:00 之后有用户文字回复（10:03），文字回复优先于被取代
    expect(out).toContain('### 2026-12-03 10:00 · architect\n\n> 【提问评论 · 用户已文字回复，未填表单')
    expect(out).toContain('### 2026-12-03 10:02 · architect\n\n> 【提问评论 · 用户已文字回复，未填表单')
    expect(out).toContain('### 2026-12-03 10:05 · architect\n\n> 【提问评论 · 未回答（3 题）】')
    const sup = annotateQuestionComments(disc('主题', entry('10:00', 'architect', renderFormBlock(Q1)), entry('10:02', 'architect', renderFormBlock(Q2))))
    expect(sup).toContain('### 2026-12-03 10:00 · architect\n\n> 【提问评论 · 已被后续提问取代】')
    expect(sup).toContain('### 2026-12-03 10:02 · architect\n\n> 【提问评论 · 未回答（1 题）】')
  })

  it('旧式主题表单在 ## 讨论记录 前标注', () => {
    const out = annotateQuestionComments(disc(appendForm('旧问题', Q1)))
    expect(out).toContain(`> 【主题中的提问 · 未回答（3 题）】\n\n${DISCUSSION_LOG_HEADING}`)
  })
})
