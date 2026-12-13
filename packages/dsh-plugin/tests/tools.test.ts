import { describe, expect, it } from 'vitest'
import { parseCreateArgs, parseIdArgs, parseListArgs, parseReplyArgs, parseUpdateTopicArgs } from '../src/params'
import { BOARD_TOOLS, type ToolCall } from '../src/tools'
import { makeBoards } from './helpers'

const tool = (name: string) => {
  const t = BOARD_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(name)
  return t
}

function caller(session = 'session-aaaa1111') {
  const { boardFor } = makeBoards()
  const touched: string[] = []
  const call: ToolCall = { board: boardFor('ws'), session, touch: async (id) => void touched.push(id) }
  return { call, touched, board: call.board }
}

const Q = [{ id: 'q1', prompt: '选哪个？', type: 'single', options: ['A', 'B'] }]

describe('工具参数校验', () => {
  it('discussion_create：必填项、needsUser、题目规则', () => {
    expect(() => parseCreateArgs({ body: 'x', needsUser: true })).toThrow('缺少参数 title')
    expect(() => parseCreateArgs({ title: '  ', body: 'x', needsUser: true })).toThrow('title 不能为空')
    expect(() => parseCreateArgs({ title: 't', body: 'x' })).toThrow('缺少参数 needsUser')
    expect(() => parseCreateArgs({ title: 't', body: 'x', needsUser: 'yes' })).toThrow('needsUser 必须是布尔值')
    expect(() => parseCreateArgs({ title: 't', body: 'x', needsUser: true, questions: [{ id: 'q1', prompt: 'p', type: 'single', options: ['A'] }] })).toThrow('至少需要 2 个选项')
    expect(() => parseCreateArgs({ title: 't', body: 'x', needsUser: true, questions: [] })).toThrow('非空数组')
    expect(parseCreateArgs({ title: ' t ', body: 'x', needsUser: false, quick: true, questions: Q })).toMatchObject({ title: 't', quick: true, questions: [{ id: 'q1', type: 'single' }] })
  })

  it('discussion_reply：编号格式、状态取值、空正文', () => {
    expect(() => parseReplyArgs({ id: '12', body: 'x' })).toThrow('id 必须是 D-<数字>')
    expect(() => parseReplyArgs({ id: 'D-1', body: 'x', status: 'done' })).toThrow('status 只能是')
    expect(() => parseReplyArgs({ id: 'D-1', body: ' ' })).toThrow('body 不能为空')
    expect(parseReplyArgs({ id: 'D-1', body: '', questions: Q })).toMatchObject({ id: 'D-1', questions: [{ id: 'q1' }] })
  })

  it('discussion_update_topic：只支持 md，content / reason 必填', () => {
    expect(() => parseUpdateTopicArgs({ id: 'D-1', content: 'x', reason: 'r', format: 'html' })).toThrow('只支持 md')
    expect(() => parseUpdateTopicArgs({ id: 'D-1', files: [], reason: 'r' })).toThrow('不支持 html')
    expect(() => parseUpdateTopicArgs({ id: 'D-1', content: 'x', reason: ' ' })).toThrow('reason 不能为空')
    expect(() => parseIdArgs({})).toThrow('缺少参数 id')
    expect(parseListArgs(undefined)).toEqual({})
    expect(() => parseListArgs({ status: 'x' })).toThrow('status 只能是')
  })
})

describe('讨论工具（语义与 Flagship 一致）', () => {
  it('带 questions 新建 → needs-user，另起一条提问评论；get 标出未回答', async () => {
    const { call, touched } = caller()
    expect(await tool('discussion_create').run(call, { title: '方案', body: '主题', needsUser: false, questions: Q })).toBe('已创建讨论 D-1（needs-user，讨论）')
    expect(touched).toEqual(['D-1'])
    const text = await tool('discussion_get').run(call, { id: 'D-1' })
    expect(text).toContain('待回答：1 题')
    expect(text).toContain('【提问评论 · 未回答（1 题）】')
    expect(await tool('discussion_list').run(call, {})).toBe('- D-1 [needs-user] [讨论] 方案（待回答 1 题）')
  })

  it('定论前必须有结论段；关闭必须写原因', async () => {
    const { call } = caller()
    await tool('discussion_create').run(call, { title: 't', body: '主题', needsUser: false })
    await expect(tool('discussion_reply').run(call, { id: 'D-1', body: '定了', status: 'settled' })).rejects.toThrow('没有「结论」段')
    await tool('discussion_update_topic').run(call, { id: 'D-1', content: '主题\n\n## 结论\n\n选 A', reason: '写结论' })
    expect(await tool('discussion_reply').run(call, { id: 'D-1', body: '定了', status: 'settled' })).toBe('已回复讨论 D-1（settled）')
    await tool('discussion_create').run(call, { title: 't2', body: '主题', needsUser: false })
    await expect(tool('discussion_reply').run(call, { id: 'D-2', body: ' ', status: 'closed' })).rejects.toThrow()
  })

  it('quick 讨论里 agent 再次提问 → 自动升级为普通讨论', async () => {
    const { call, board } = caller()
    await tool('discussion_create').run(call, { title: 't', body: '主题', needsUser: true, quick: true, questions: Q })
    expect((await board.get('D-1')).quick).toBe(true)
    await tool('discussion_reply').run(call, { id: 'D-1', body: '再问一个', questions: [{ id: 'q2', prompt: '还有？', type: 'text' }] })
    expect((await board.get('D-1')).quick).toBeUndefined()
  })

  it('更新主题：旧版本进历史，追加说明留言；内容相同拒绝', async () => {
    const { call, board } = caller()
    await tool('discussion_create').run(call, { title: 't', body: '主题 v1', needsUser: false })
    await tool('discussion_update_topic').run(call, { id: 'D-1', content: '主题 v2', reason: '补充' })
    const d = await board.get('D-1')
    expect(d.questionVersion).toBe(2)
    expect(d.history?.[0]).toMatchObject({ version: 1, content: '主题 v1', reason: '补充' })
    expect(d.body).toContain('已更新主题（v2）：补充')
    await expect(tool('discussion_update_topic').run(call, { id: 'D-1', content: '主题 v2', reason: 'x' })).rejects.toThrow('没有修改')
  })

  it('订阅：订阅者去重', async () => {
    const { call, board } = caller()
    await tool('discussion_create').run(call, { title: 't', body: '主题', needsUser: false })
    await tool('discussion_subscribe').run({ ...call, session: 'session-bbbb' }, { id: 'D-1' })
    await tool('discussion_subscribe').run({ ...call, session: 'session-bbbb' }, { id: 'D-1' })
    expect((await board.get('D-1')).subscribers).toEqual(['session-aaaa1111', 'session-bbbb'])
  })
})
