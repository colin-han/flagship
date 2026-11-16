import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseTranscriptLine, readNewLines } from '../../../src/main/cost/transcriptReader'

const assistant = (over: Record<string, unknown> = {}, usage: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: 'assistant',
    sessionId: 'S1',
    timestamp: '2026-11-13T06:13:41.391Z',
    isSidechain: false,
    message: { id: 'msg_1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '不应被读取的正文' }], usage: { input_tokens: 2, output_tokens: 639, cache_creation_input_tokens: 24275, cache_read_input_tokens: 29610, ...usage } },
    ...over
  })

describe('parseTranscriptLine', () => {
  it('解析 usage / model / 时间 / sessionId / message.id，不含正文', () => {
    const r = parseTranscriptLine(assistant())
    expect(r?.usage).toEqual({ t: Date.parse('2026-11-13T06:13:41.391Z'), id: 'msg_1', sid: 'S1', m: 'claude-sonnet-5-5', i: 2, o: 639, cw: 24275, cr: 29610 })
    expect(JSON.stringify(r)).not.toContain('正文')
  })

  it('子 agent（sidechain）消息带标记', () => {
    expect(parseTranscriptLine(assistant({ isSidechain: true }))?.usage?.sc).toBe(1)
  })

  it('没有 message.id 时退回 requestId；两者都没有则忽略', () => {
    const noId = JSON.parse(assistant()) as { message: { id?: string } }
    delete noId.message.id
    expect(parseTranscriptLine(JSON.stringify({ ...noId, requestId: 'req_1' }))?.usage?.id).toBe('req_1')
    expect(parseTranscriptLine(JSON.stringify(noId))).toBeUndefined()
  })

  it('截断行、非 assistant、无 usage、合成消息、全零 usage 都返回 undefined', () => {
    expect(parseTranscriptLine(assistant().slice(0, 60))).toBeUndefined()
    expect(parseTranscriptLine(assistant({ type: 'user' }))).toBeUndefined()
    expect(parseTranscriptLine(JSON.stringify({ type: 'assistant', sessionId: 'S', timestamp: '2026-01-01T00:00:00Z', message: { id: 'm', model: 'x' } }))).toBeUndefined()
    expect(parseTranscriptLine(assistant({ message: { id: 'm', model: '<synthetic>', usage: { input_tokens: 1 } } }))).toBeUndefined()
    expect(parseTranscriptLine(assistant({}, { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }))).toBeUndefined()
    expect(parseTranscriptLine('')).toBeUndefined()
  })

  it('agent-name 记录给出会话名', () => {
    expect(parseTranscriptLine('{"type":"agent-name","agentName":"flagship-worker-1","sessionId":"S1"}')).toEqual({ agentName: 'flagship-worker-1' })
  })
})

describe('readNewLines', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fs-cost-'))
  })
  afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

  it('增量读取：只返回新增的完整行，半行留到下次', async () => {
    const f = join(dir, 'a.jsonl')
    await writeFile(f, 'l1\nl2\nhalf')
    const a = await readNewLines(f, 0)
    expect(a.lines).toEqual(['l1', 'l2'])
    await appendFile(f, '-done\nl4\n')
    const b = await readNewLines(f, a.offset)
    expect(b.lines).toEqual(['half-done', 'l4'])
    expect((await readNewLines(f, b.offset)).lines).toEqual([])
  })

  it('文件比偏移短（被截断 / 轮转）时从头读', async () => {
    const f = join(dir, 'b.jsonl')
    await writeFile(f, 'x1\nx2\n')
    const a = await readNewLines(f, 0)
    await writeFile(f, 'y\n')
    expect((await readNewLines(f, a.offset)).lines).toEqual(['y'])
  })
})
