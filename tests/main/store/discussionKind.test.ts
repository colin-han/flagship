import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { assembleAnswer, DEFAULT_ARCHIVE_SHOWN, discussionKindOf, hasExtraText, kindsShownBy, type FormQuestion } from '@flagship/board-core'

let dir: string
let events: EventLog
let board: BoardStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kind-'))
  events = new EventLog(dir)
  board = new BoardStore(dir, events)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const Q: FormQuestion[] = [{ id: 'q1', prompt: '继续吗', type: 'single', options: ['是', '否'] }]
const form = '请确认：\n\n<!-- flagship-form {"questions":[{"id":"q1","prompt":"继续吗","type":"single","options":["是","否"]}]} -->'
const formAnswer = (note = ''): string => assembleAnswer('question', Q, { q1: { picked: [0], text: '' } }, note)
const quickAsk = (): Promise<{ id: string }> => board.createDiscussion({ title: '确认', body: '问题', needsUser: true, createdBy: 'architect', quick: true })

describe('类别派生（D-98）', () => {
  it('绑定文件 = 文档（不看 quick）；否则 quick = 确认；其余 = 讨论', () => {
    expect(discussionKindOf({ repoPath: 'docs/a.md', quick: true })).toBe('doc')
    expect(discussionKindOf({ quick: true })).toBe('quick')
    expect(discussionKindOf({})).toBe('discussion')
    expect(discussionKindOf({ quick: false })).toBe('discussion')
    expect(discussionKindOf({ review: true })).toBe('review')
  })
  it('筛选默认 = 文档 + 讨论 + 审查；全部 / 单类按选择', () => {
    expect(kindsShownBy(undefined)).toEqual(DEFAULT_ARCHIVE_SHOWN)
    expect(kindsShownBy('all')).toEqual(['doc', 'discussion', 'review', 'quick'])
    expect(kindsShownBy('quick')).toEqual(['quick'])
  })
  it('createDiscussion 默认 quick 为 false，传 quick 才落盘', async () => {
    const a = await board.createDiscussion({ title: 'a', body: 'b', needsUser: false, createdBy: 'architect' })
    const b = await quickAsk()
    expect((await board.getDiscussion(a.id)).quick).toBeUndefined()
    expect((await board.getDiscussion(b.id)).quick).toBe(true)
  })
})

describe('同一组题目两边都能作答（TK-561）', () => {
  it('先到的算数：第二次提交被拒绝，讨论不变；文字回复照常', async () => {
    const a = await quickAsk()
    await board.replyDiscussion(a.id, 'user', formAnswer())
    const { body } = await board.getDiscussion(a.id)
    await expect(board.replyDiscussion(a.id, 'user', formAnswer())).rejects.toThrow('已经回答过了')
    expect((await board.getDiscussion(a.id)).body).toBe(body)
    await board.replyDiscussion(a.id, 'user', '补充一句')
    expect((await board.getDiscussion(a.id)).body).toContain('补充一句')
  })
})

describe('自动升级（D-98）', () => {
  it('hasExtraText：纯文字 / 带补充算额外文字，纯表单答复不算', () => {
    expect(hasExtraText('好的')).toBe(true)
    expect(hasExtraText(formAnswer())).toBe(false)
    expect(hasExtraText(formAnswer('再补充一点'))).toBe(true)
  })
  it('agent 第一次提问不升级，第二条带问题的提问评论升级并留说明', async () => {
    const d = await quickAsk()
    await board.replyDiscussion(d.id, 'architect', form)
    expect((await board.getDiscussion(d.id)).quick).toBe(true)
    await board.replyDiscussion(d.id, 'architect', form)
    expect((await board.getDiscussion(d.id)).quick).toBeUndefined()
    expect((await events.list()).some((e) => e.ref === d.id && e.kind === 'discussion_replied' && e.text.includes('升级'))).toBe(true)
  })
  it('用户只提交表单答复不升级；带补充文字或纯文字回复升级', async () => {
    const a = await quickAsk()
    await board.replyDiscussion(a.id, 'user', formAnswer())
    expect((await board.getDiscussion(a.id)).quick).toBe(true)
    const more = await quickAsk()
    await board.replyDiscussion(more.id, 'user', formAnswer('顺便说一下'))
    expect((await board.getDiscussion(more.id)).quick).toBeUndefined()
    const b = await quickAsk()
    await board.replyDiscussion(b.id, 'user', '我有别的想法')
    expect((await board.getDiscussion(b.id)).quick).toBeUndefined()
  })
  it('升级只影响 quick 讨论：非 quick 讨论不写说明', async () => {
    const d = await board.createDiscussion({ title: 'x', body: 'b', needsUser: true, createdBy: 'architect' })
    await board.replyDiscussion(d.id, 'user', '文字')
    expect((await events.list()).some((e) => e.text.includes('升级'))).toBe(false)
  })
})
