import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyChatEvent, emptyChat, StreamJsonParser, toolStatus, userInputLine, type ChatEvent, type ChatState } from '../../src/shared/setupChat'

// 合成夹具：按 Claude Code 2.1.x `-p --output-format stream-json --verbose --include-partial-messages` 实测的事件形态编写（TK-478）
const fixture = readFileSync(join(__dirname, 'fixtures', 'setup-stream-turn.jsonl'), 'utf8')

const reduce = (events: ChatEvent[], start: ChatState = emptyChat()): ChatState => events.reduce(applyChatEvent, start)

describe('StreamJsonParser', () => {
  it('一轮完整输出：思考 / 读文件 / 写预览显示为状态，流式文本拼成一个助手气泡，result 结束本轮', () => {
    const p = new StreamJsonParser()
    const events = p.push(fixture)
    expect(p.sessionId).toBe('00000000-0000-4000-8000-000000000001')
    expect(events.filter((e) => e.t === 'status').map((e) => (e.t === 'status' ? e.text : ''))).toEqual(['正在思考…', '正在读取仓库…', '正在读取仓库…', '正在更新预览…', '正在更新预览…'])
    // msg_a2 收到了流式文本，整条文本不重复追加；msg_a3 没有流式文本，用整条兜底
    expect(events.filter((e) => e.t === 'assistantText')).toEqual([{ t: 'assistantText', id: 'msg_a3', text: '已写进右侧预览，请确认主工作分支。' }])
    const state = reduce(events, reduce([{ t: 'user', id: 'u1', text: '开始', hidden: true }]))
    expect(state).toEqual({
      messages: [{ id: 'msg_a1', role: 'assistant', text: '这个仓库是一个演示项目。\n\n已写进右侧预览，请确认主工作分支。' }],
      busy: false,
      status: null,
      error: null
    })
  })

  it('按任意位置切块喂入，结果与整段一致；坏行与非 JSON 行忽略', () => {
    const whole = new StreamJsonParser().push(fixture)
    const p = new StreamJsonParser()
    const chunked: ChatEvent[] = [...p.push('not json\n{"broken":\n')]
    for (let i = 0; i < fixture.length; i += 37) chunked.push(...p.push(fixture.slice(i, i + 37)))
    expect(chunked).toEqual(whole)
  })

  it('本轮失败：result 带错误说明', () => {
    const p = new StreamJsonParser()
    expect(p.line(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '额度用完' }))).toEqual([{ t: 'turnEnd', error: '额度用完' }])
    expect(p.line(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true }))).toEqual([{ t: 'turnEnd', error: '助手这一轮出错了，请重试' }])
  })
})

describe('applyChatEvent', () => {
  it('用户消息开始新一轮；隐藏消息不显示；每轮的助手回复各自成气泡；空的助手气泡在结束时去掉', () => {
    let s = reduce([
      { t: 'user', id: 'u1', text: '你好' },
      { t: 'assistantStart', id: 'm1' },
      { t: 'delta', id: 'm1', text: '你好！' },
      { t: 'turnEnd' },
      { t: 'user', id: 'u2', text: '再见' },
      { t: 'assistantStart', id: 'm2' },
      { t: 'status', text: '正在读取仓库…' }
    ])
    expect(s.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', '你好'],
      ['assistant', '你好！'],
      ['user', '再见'],
      ['assistant', '']
    ])
    expect(s).toMatchObject({ busy: true, status: '正在读取仓库…' })
    s = applyChatEvent(s, { t: 'turnEnd', error: '出错了' })
    expect(s.messages).toHaveLength(3)
    expect(s).toMatchObject({ busy: false, status: null, error: '出错了' })
    // 新一轮清掉旧错误
    expect(applyChatEvent(s, { t: 'user', id: 'u3', text: 'x' }).error).toBeNull()
    expect(applyChatEvent(s, { t: 'user', id: 'u3', text: 'x', hidden: true }).messages).toHaveLength(3)
  })

  it('进程退出：结束处理中并带上原因', () => {
    const s = reduce([{ t: 'user', id: 'u1', text: 'x' }, { t: 'exited', error: '助手进程已退出' }])
    expect(s).toMatchObject({ busy: false, error: '助手进程已退出' })
  })
})

describe('辅助', () => {
  it('工具状态文字与输入行', () => {
    expect(toolStatus('mcp__flagship__setup_create')).toBe('正在创建项目…')
    expect(toolStatus('mcp__flagship__setup_get')).toBe('正在查看预览…')
    expect(toolStatus('Bash')).toBe('正在查看 git 信息…')
    expect(toolStatus('WebFetch')).toBe('正在执行 WebFetch…')
    expect(JSON.parse(userInputLine('你好'))).toEqual({ type: 'user', message: { role: 'user', content: '你好' } })
    expect(userInputLine('a').endsWith('\n')).toBe(true)
  })
})
