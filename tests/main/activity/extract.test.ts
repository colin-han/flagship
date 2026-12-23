import { describe, expect, it } from 'vitest'
import { extractActivity, redact } from '../../../src/main/activity/extract'
import { cleanSummary, parseSummaryOutput, summaryArgs, summaryInput } from '../../../src/main/activity/summarizer'

const line = (o: unknown): string => JSON.stringify(o)
const assistant = (content: unknown[], over: Record<string, unknown> = {}): string => line({ type: 'assistant', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', message: { model: 'claude-x', content }, ...over })
const tool = (name: string, input: unknown): unknown => ({ type: 'tool_use', name, input })
const text = (t: string): unknown => ({ type: 'text', text: t })

describe('活动提取（TK-540）', () => {
  it('只发会话说的话、操作说明与文件名；不含命令原文、命令输出、文件内容、用户输入', () => {
    const tail = [
      line({ type: 'user', message: { content: 'USER_RAW_INPUT 帮我改一下' } }),
      assistant([text('我先看代码\n```\nQUOTED_FILE_CONTENT\n```')]),
      assistant([tool('Bash', { command: 'RAW_COMMAND --flag', description: '运行单元测试' })]),
      line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'COMMAND_OUTPUT "assistant"' }] } }),
      assistant([tool('Write', { file_path: '/repo/src/app.ts', content: 'FILE_CONTENT' })]),
      assistant([tool('Edit', { file_path: '/repo/src/b.ts', old_string: 'OLD_CONTENT', new_string: 'NEW_CONTENT' })]),
      assistant([tool('mcp__x__send', { message: 'MCP_BODY', description: 'MCP_DESCRIPTION' })])
    ].join('\n')
    const a = extractActivity(tail)
    expect(a?.lines).toEqual(['说：我先看代码', '工具 Bash：运行单元测试', '工具 Write：app.ts', '工具 Edit：b.ts', '工具 mcp__x__send'])
    const sent = summaryInput(a?.lines ?? [])
    for (const secret of ['USER_RAW_INPUT', 'QUOTED_FILE_CONTENT', 'RAW_COMMAND', 'COMMAND_OUTPUT', 'FILE_CONTENT', 'OLD_CONTENT', 'NEW_CONTENT', 'MCP_BODY', 'MCP_DESCRIPTION']) expect(sent).not.toContain(secret)
  })

  it('跳过子 agent、API 错误、合成消息与截断行；取最近 25 条并截断长度', () => {
    const many = Array.from({ length: 40 }, (_, i) => assistant([text(`第 ${i} 步`)], { uuid: `u${i}` }))
    const tail = [
      'broken "assistant"',
      ...many,
      assistant([text('SIDE')], { isSidechain: true }),
      assistant([text('APIERR')], { isApiErrorMessage: true }),
      assistant([text('SYN')], { message: { model: '<synthetic>', content: [text('SYN')] } }),
      assistant([text('长'.repeat(500))], { uuid: 'last' }),
      assistant([tool('Bash', { description: '说'.repeat(300) })], { uuid: 'tool' })
    ].join('\n')
    const a = extractActivity(tail)
    expect(a?.lines).toHaveLength(25)
    expect(a?.lines.join()).not.toMatch(/SIDE|APIERR|SYN/)
    expect([...(a?.lines.at(-2) ?? '')].length).toBe(2 + 300 + 1)
    expect([...(a?.lines.at(-1) ?? '')].length).toBe(120 + 1)
    expect(a?.marker).toContain('tool')
  })

  it('没有活动返回 undefined；新增活动后 marker 改变', () => {
    expect(extractActivity(line({ type: 'user', message: { content: 'x' } }))).toBeUndefined()
    const one = assistant([text('甲')], { uuid: 'a' })
    expect(extractActivity(one)?.marker).not.toBe(extractActivity(`${one}\n${assistant([text('乙')], { uuid: 'b' })}`)?.marker)
  })

  it('外形像密钥的内容打码', () => {
    // 合成的假值，拼接写出以免被敏感信息扫描当成真密钥
    const samples = [`sk-${'a1'.repeat(12)}`, `ghp_${'b2'.repeat(12)}`, `AKIA${'A1'.repeat(8)}`, `Bearer ${'c3'.repeat(8)}`, `API_KEY=${'x'.repeat(6)}`, 'd4'.repeat(20), `eyJ${'a'.repeat(10)}.${'b'.repeat(10)}.${'c'.repeat(10)}`]
    for (const s of samples) expect(redact(`用 ${s} 访问`), s).not.toContain(s)
    expect(redact('修改 activityService.ts 的调度')).toBe('修改 activityService.ts 的调度')
  })
})

describe('总结输出清理（TK-540）', () => {
  it.each([
    ['修复登录页样式', '修复登录页样式'],
    ['“修复 TK-12 的合并冲突。”', '修复的合并冲突'],
    ['处理流水线 #4521 失败', '处理流水线失败'],
    ['审查（D-7）合并请求\n第二行解释', '审查合并请求'],
    ['**运行单元测试**！', '运行单元测试'],
    ['`整理文档`：', '整理文档']
  ])('%s → %s', (raw, want) => expect(cleanSummary(raw)).toBe(want))

  it('清理后为空不显示', () => {
    expect(cleanSummary('TK-12。')).toBeUndefined()
    expect(cleanSummary('\n  \n')).toBeUndefined()
  })

  it('超过 18 字不截断（由界面省略）；超过安全上限才截', () => {
    expect(cleanSummary('长'.repeat(40))).toBe('长'.repeat(40))
    expect(cleanSummary('长'.repeat(120))).toBe('长'.repeat(120))
    expect(cleanSummary('长'.repeat(300))).toBe(`${'长'.repeat(120)}…`)
  })

  it('解析 json 输出与用量；错误结果抛错', () => {
    const r = parseSummaryOutput(JSON.stringify({ result: '写测试', is_error: false, usage: { input_tokens: 1500, output_tokens: 12, cache_read_input_tokens: 3 }, modelUsage: { 'claude-haiku-4-5': {} } }))
    expect(r).toEqual({ text: '写测试', usage: { model: 'claude-haiku-4-5', inputTokens: 1500, outputTokens: 12, cacheWriteTokens: 0, cacheReadTokens: 3 } })
    expect(() => parseSummaryOutput(JSON.stringify({ result: 'x', is_error: true }))).toThrow()
  })

  it('命令行：不给工具、不读设置与 MCP、不落会话记录', () => {
    const a = summaryArgs()
    expect(a[a.indexOf('--tools') + 1]).toBe('')
    expect(a[a.indexOf('--setting-sources') + 1]).toBe('')
    expect(a).toEqual(expect.arrayContaining(['-p', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']))
  })
})
