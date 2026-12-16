import { describe, expect, it } from 'vitest'
import { appendForm, assertCanSettle, assertCloseReason, markdownConclusion, assembleAnswer, discussionEntry, QUESTION_FORM_KEY, quickUpgradeNote, QUICK_UPGRADE_AGENT_NOTE, QUICK_UPGRADE_USER_NOTE, replyStatus, withPendingQuestions, type Discussion, type FormQuestion } from '../src'

const qs: FormQuestion[] = [{ id: 'q1', prompt: '选哪个？', type: 'single', options: ['A', 'B'] }]
const at = '2026-01-01T00:00:00.000Z'
const disc = (over: Partial<Discussion> = {}): Discussion => ({ id: 'D-1', title: 't', status: 'discussing', createdBy: 'architect', subscribers: [], linkedDocs: [], createdAt: at, updatedAt: at, body: '主题\n\n## 讨论记录\n', ...over })
const withQuestion = (d: Discussion): Discussion => ({ ...d, body: `${d.body}\n${discussionEntry(new Date(2026, 0, 1, 9, 30), 'architect', appendForm('请选', qs))}` })

describe('「确认」自动升级（D-98）', () => {
  it('agent 第二次发提问评论 → 升级；第一次不升级', () => {
    const quick = disc({ quick: true })
    expect(quickUpgradeNote(quick, 'architect', appendForm('请选', qs))).toBeUndefined()
    expect(quickUpgradeNote(withQuestion(quick), 'architect', appendForm('再问', qs))).toBe(QUICK_UPGRADE_AGENT_NOTE)
  })

  it('用户在表单答复之外追加文字 → 升级；纯表单答复不升级；非 quick 不升级', () => {
    const quick = withQuestion(disc({ quick: true }))
    expect(quickUpgradeNote(quick, 'user', assembleAnswer(QUESTION_FORM_KEY, qs, { q1: { picked: [0], text: '' } }, ''))).toBeUndefined()
    expect(quickUpgradeNote(quick, 'user', '我还有别的想法')).toBe(QUICK_UPGRADE_USER_NOTE)
    expect(quickUpgradeNote(withQuestion(disc()), 'user', '我还有别的想法')).toBeUndefined()
  })
})

describe('回复后的状态', () => {
  it('显式状态优先；agent 发提问评论 → needs-user', () => {
    expect(replyStatus(disc(), 'architect', appendForm('请选', qs), 'settled')).toBe('settled')
    expect(replyStatus(disc(), 'architect', appendForm('请选', qs), undefined)).toBe('needs-user')
    expect(replyStatus(disc(), 'architect', '普通回复', undefined)).toBeUndefined()
  })

  it('用户答完全部提问 → answered；还有未回答的提问保持', () => {
    const asked = withQuestion(disc({ status: 'needs-user' }))
    const answer = assembleAnswer('entry-0', qs, { q1: { picked: [1], text: '' } }, '')
    const answered = { ...asked, body: `${asked.body}\n${discussionEntry(new Date(), 'user', answer)}` }
    expect(replyStatus(answered, 'user', answer, undefined, { answerIfNeedsUser: true })).toBe('answered')
    expect(replyStatus(asked, 'user', '还没答', undefined, { answerIfNeedsUser: true })).toBeUndefined()
  })

  it('用户回复已定论的文档讨论 / 已关闭的讨论 → 重新打开为 answered', () => {
    expect(replyStatus(disc({ status: 'settled', repoPath: 'docs/a.md' }), 'user', '再改改', undefined)).toBe('answered')
    expect(replyStatus(disc({ status: 'settled' }), 'user', '再改改', undefined)).toBeUndefined()
    expect(replyStatus(disc({ status: 'closed' }), 'user', '还要讨论', undefined)).toBe('answered')
  })

  it('待回答题数、条目格式与关闭原因', () => {
    expect(withPendingQuestions(withQuestion(disc())).pendingQuestions).toBe(1)
    expect(discussionEntry(new Date(2026, 0, 2, 3, 4), 'user', '好的\n\n')).toBe('### 2026-01-02 03:04 · user\n\n好的\n')
    expect(() => assertCloseReason(' ')).toThrow('必须填写原因')
  })
})

describe('定论前的结论段校验（D-95）', () => {
  it('md 主题有非空 ## 结论 段才能定论；已定论的不再检查', () => {
    const none = disc({ body: '主题\n\n## 讨论记录\n' })
    const empty = disc({ body: '主题\n\n## 结论\n\n## 讨论记录\n' })
    const ok = disc({ body: '主题\n\n## 结论\n\n采用方案 A\n\n## 讨论记录\n' })
    expect(markdownConclusion(none)).toBeUndefined()
    expect(markdownConclusion(empty)).toBeUndefined()
    expect(markdownConclusion(ok)).toBe('采用方案 A')
    expect(() => assertCanSettle(none, markdownConclusion(none))).toThrow('D-1 的主题里没有「结论」段，不能定论')
    expect(() => assertCanSettle(ok, markdownConclusion(ok))).not.toThrow()
    expect(() => assertCanSettle({ ...none, status: 'settled' }, undefined)).not.toThrow()
  })

  it('text 主题豁免：主题是文件原文、没有结论段也能定论（定论那条回复就是结论）', () => {
    const text = disc({ body: '【文本主题】文本文件主题 · 3 行\n\n## 讨论记录\n', topicFormat: 'text' })
    expect(markdownConclusion(text)).toBeUndefined()
    expect(() => assertCanSettle(text, undefined)).not.toThrow()
  })
})
