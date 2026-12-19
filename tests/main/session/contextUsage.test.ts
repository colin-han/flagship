import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionRuntime } from '../../../src/shared/types'
import {
  ContextMonitor,
  contextLimitFor,
  createContextReader,
  DEFAULT_CONTEXT_WINDOWS,
  encodeProjectDir,
  parseTranscriptTail,
  readTail,
  resolveContextLimit
} from '../../../src/main/session/contextUsage'

const assistant = (usage: Record<string, number>, extra: Record<string, unknown> = {}, ts = '2026-11-13T09:23:33.620Z'): string =>
  JSON.stringify({ type: 'assistant', timestamp: ts, message: { model: 'claude-haiku-5-5', usage }, ...extra })
const U = (input: number, read: number, create: number, output: number): Record<string, number> => ({
  input_tokens: input,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: create,
  output_tokens: output
})

describe('parseTranscriptTail', () => {
  it('取最后一条主线 assistant 消息：input + cache_read + cache_creation + output', () => {
    const text = [assistant(U(1, 10, 100, 5)), JSON.stringify({ type: 'user', message: { content: 'x' } }), assistant(U(2, 96586, 563, 78), {}, '2026-11-13T10:00:00Z')].join('\n')
    expect(parseTranscriptTail(text)).toEqual({ tokens: 2 + 96586 + 563 + 78, at: '2026-11-13T10:00:00Z', model: 'claude-haiku-5-5' })
  })

  it('真实模型取最后一条主线消息的 message.model：跳过子 agent（sidechain）与合成消息（TK-89）', () => {
    const main = JSON.stringify({ type: 'assistant', timestamp: '2026-11-13T10:00:00Z', message: { model: 'claude-sonnet-5-5', usage: U(1, 10, 10, 5) } })
    const side = JSON.stringify({ type: 'assistant', isSidechain: true, timestamp: '2026-11-13T10:05:00Z', message: { model: 'claude-haiku-5-5', usage: U(1, 10, 10, 5) } })
    const synthetic = JSON.stringify({ type: 'assistant', timestamp: '2026-11-13T10:06:00Z', message: { model: '<synthetic>', usage: U(1, 1, 1, 1) } })
    expect(parseTranscriptTail([main, side, synthetic].join('\n'))?.model).toBe('claude-sonnet-5-5')
    const noModel = JSON.stringify({ type: 'assistant', timestamp: '2026-11-13T10:00:00Z', message: { usage: U(1, 1, 1, 1) } })
    expect(parseTranscriptTail(noModel)).toEqual({ tokens: 4, at: '2026-11-13T10:00:00Z' })
  })

  it('多条消息取最后一条（/compact 后数值下降）', () => {
    const before = parseTranscriptTail([assistant(U(1, 150_000, 0, 10))].join('\n'))
    const after = parseTranscriptTail([assistant(U(1, 150_000, 0, 10)), assistant(U(1, 12_000, 0, 5))].join('\n'))
    expect(before?.tokens).toBe(150_011)
    expect(after?.tokens).toBe(12_006)
  })

  it('跳过：截断的行、非 JSON、没有 usage、子 agent（isSidechain）、合成消息、全 0 的 usage', () => {
    const good = assistant(U(1, 1000, 0, 4))
    const text = [
      good,
      assistant(U(9, 9, 9, 9), { isSidechain: true }), // 子 agent 的 usage 不是主线 context
      JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', usage: U(5, 5, 5, 5) } }),
      JSON.stringify({ type: 'assistant', message: { model: 'm', content: 'no usage' } }),
      assistant(U(0, 0, 0, 0)),
      '{"type":"assistant","message":{"usage":{"input_tokens":3', // 截断
      'not json at all "usage"'
    ].join('\n')
    expect(parseTranscriptTail(text)).toEqual({ tokens: 1005, at: '2026-11-13T09:23:33.620Z', model: 'claude-haiku-5-5' })
  })

  it('没有任何可用的 usage 返回 undefined；缺字段按 0；非法数值按 0', () => {
    expect(parseTranscriptTail('')).toBeUndefined()
    expect(parseTranscriptTail(JSON.stringify({ type: 'user' }))).toBeUndefined()
    expect(parseTranscriptTail(assistant({ input_tokens: 7 }))?.tokens).toBe(7)
    expect(parseTranscriptTail(assistant({ input_tokens: -5, cache_read_input_tokens: 10 } as Record<string, number>))?.tokens).toBe(10)
  })
})

describe('contextLimitFor / encodeProjectDir', () => {
  it('官方模型（别名 / claude-* id）默认 100 万；窗口可配置（contextLimitFor 只按配置值、官方 profile 推断）', () => {
    expect(contextLimitFor('opus[1m]')).toBe(1_000_000)
    expect(contextLimitFor('claude-opus-4-5[1M]')).toBe(1_000_000)
    expect(contextLimitFor('opus')).toBe(1_000_000)
    expect(contextLimitFor('fable')).toBe(1_000_000) // TK-219
    expect(contextLimitFor('haiku')).toBe(1_000_000)
    expect(contextLimitFor('claude-sonnet-5-5')).toBe(1_000_000)
    expect(contextLimitFor('sonnet', { default: 123, extended: 456 })).toBe(456)
    expect(contextLimitFor('glm-5.3', { default: 123, extended: 456 })).toBe(123)
    expect(contextLimitFor('glm-5.3[1m]', { default: 123, extended: 456 })).toBe(456)
  })

  describe('resolveContextLimit 规则矩阵（TK-92）', () => {
    const W = DEFAULT_CONTEXT_WINDOWS
    it.each([
      ['官方别名 + 官方 profile', { configured: 'opus' }, 1_000_000, 'official'],
      ['官方 claude-* id', { configured: 'claude-haiku-5-5', officialProfile: true }, 1_000_000, 'official'],
      ['官方别名带 [1m]（仍是官方 1M）', { configured: 'sonnet[1m]' }, 1_000_000, 'official'],
      ['官方别名但 profile 指向第三方 base URL：按第三方，不带后缀 → 默认', { configured: 'opus', officialProfile: false }, 200_000, 'default'],
      ['第三方 profile + [1m] 后缀 → 1M', { configured: 'opus[1m]', officialProfile: false }, 1_000_000, 'extended-suffix'],
      ['第三方模型名不带后缀 → 默认', { configured: 'glm-5.3' }, 200_000, 'default'],
      ['第三方模型名带 [1m] → 1M', { configured: 'glm-5.3[1m]' }, 1_000_000, 'extended-suffix'],
      ['真实模型优先：配置 opus 实际是第三方 → 按第三方', { configured: 'opus', actual: 'glm-5.3' }, 200_000, 'default'],
      ['真实模型优先：配置第三方名、实际是 claude-* → 官方', { configured: 'glm-5.3', actual: 'claude-sonnet-5-5' }, 1_000_000, 'official']
    ] as const)('%s', (_name, input, limit, source) => {
      expect(resolveContextLimit({ ...input }, W)).toEqual({ limit, source })
    })

    it('settings 按模型 id 前缀覆盖：最长前缀优先，真实模型与配置值都参与匹配，优先于官方默认', () => {
      const windows = { ...W, models: { 'glm-5': 500_000, 'glm-5.3': 1_000_000, 'claude-haiku': 400_000 } }
      expect(resolveContextLimit({ configured: 'glm-5.3' }, windows)).toEqual({ limit: 1_000_000, source: 'override' })
      expect(resolveContextLimit({ configured: 'glm-5.0' }, windows)).toEqual({ limit: 500_000, source: 'override' })
      expect(resolveContextLimit({ configured: 'haiku', actual: 'claude-haiku-5-5' }, windows)).toEqual({ limit: 400_000, source: 'override' })
      expect(resolveContextLimit({ configured: 'opus' }, windows)).toEqual({ limit: 1_000_000, source: 'official' })
    })
  })

  it('transcript 目录名：cwd 中所有非字母数字字符换成 -（与真实目录一致）', () => {
    expect(encodeProjectDir('/Users/demo/projects/demo')).toBe('-Users-demo-projects-demo')
    expect(encodeProjectDir('/Users/a/projects/flagship-worktrees/worker-1')).toBe('-Users-a-projects-flagship-worktrees-worker-1')
    expect(encodeProjectDir('/tmp/a.b_c d')).toBe('-tmp-a-b-c-d')
  })
})

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fs-ctx-'))
})
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

describe('readTail（只读末尾，不全量读取）', () => {
  it('文件小于上限：整份读取；大于上限：只返回末尾且丢弃可能被截断的第一行', async () => {
    const f = join(dir, 'a.jsonl')
    await writeFile(f, 'line1\nline2\nline3\n')
    expect(await readTail(f, 1000)).toBe('line1\nline2\nline3\n')
    const big = Array.from({ length: 2000 }, (_, i) => `row-${i}-${'x'.repeat(40)}`).join('\n')
    await writeFile(f, big)
    const tail = await readTail(f, 500)
    expect(tail.length).toBeLessThan(500)
    expect(tail.startsWith('row-')).toBe(true) // 第一行是完整的
    expect(tail.endsWith(`row-1999-${'x'.repeat(40)}`)).toBe(true)
  })
})

describe('createContextReader', () => {
  const sid = 'abc-123'

  async function seed(subdir: string, lines: string[]): Promise<string> {
    await mkdir(join(dir, subdir), { recursive: true })
    await writeFile(join(dir, subdir, `${sid}.jsonl`), lines.join('\n'))
    return dir
  }

  it('按 cwd 编码定位 <projectsDir>/<编码>/<sessionId>.jsonl 并读取最后一条 usage', async () => {
    await seed('-Users-x-proj', [assistant(U(1, 100, 0, 1)), assistant(U(2, 4000, 10, 8))])
    const read = createContextReader({ projectsDir: dir })
    expect(await read('/Users/x/proj', sid)).toMatchObject({ tokens: 4020 })
  })

  it('编码规则对不上时，退而在各项目目录里按 sessionId 找', async () => {
    await seed('some-other-encoding', [assistant(U(1, 777, 0, 1))])
    const read = createContextReader({ projectsDir: dir })
    expect(await read('/weird/path', sid)).toMatchObject({ tokens: 779 })
  })

  it('读取失败一律返回 undefined 不抛错：文件不存在、目录不存在、读取出错、没有 usage', async () => {
    expect(await createContextReader({ projectsDir: join(dir, 'nope') })('/x', sid)).toBeUndefined()
    await seed('-x', [JSON.stringify({ type: 'user' })])
    expect(await createContextReader({ projectsDir: dir })('/x', sid)).toBeUndefined()
    const boom = createContextReader({ projectsDir: dir, readTail: () => Promise.reject(new Error('EIO')) })
    expect(await boom('/x', sid)).toBeUndefined()
  })

  it('尾部 256KB 里没有 usage（如最后全是很大的 tool 结果）时放大读取范围', async () => {
    await seed('-x', [assistant(U(1, 5000, 0, 1)), 'y'.repeat(300 * 1024)])
    const sizes: number[] = []
    const read = createContextReader({
      projectsDir: dir,
      readTail: (f, n) => {
        sizes.push(n)
        return readTail(f, n)
      }
    })
    expect(await read('/x', sid)).toMatchObject({ tokens: 5002 })
    expect(sizes).toEqual([256 * 1024, 4 * 1024 * 1024])
  })
})

describe('ContextMonitor', () => {
  const rt = (name: string, status: SessionRuntime['status'], extra: Partial<SessionRuntime> = {}): SessionRuntime => ({
    name,
    role: name,
    model: 'sonnet',
    cwd: '/c',
    sessionId: `sid-${name}`,
    status,
    ...extra
  })

  it('只读取存活会话（busy / idle / waiting），按各自模型推断上限并写回', async () => {
    const sessions = [rt('a', 'busy'), rt('b', 'idle', { model: 'opus[1m]' }), rt('c', 'offline'), rt('d', 'starting'), rt('e', 'idle', { sessionId: undefined })]
    const reads: string[] = []
    const sets: [string, unknown][] = []
    const m = new ContextMonitor({
      sessions: () => sessions,
      read: async (cwd, sid) => (reads.push(`${cwd}:${sid}`), { tokens: 1234, at: '2026-11-13T09:00:00Z' }),
      now: () => 0,
      set: (n, info) => void sets.push([n, info])
    })
    await m.tick()
    expect(reads).toEqual(['/c:sid-a', '/c:sid-b'])
    expect(sets).toEqual([
      ['a', { tokens: 1234, limit: 1_000_000, limitSource: 'official', at: '2026-11-13T09:00:00Z' }],
      ['b', { tokens: 1234, limit: 1_000_000, limitSource: 'official', at: '2026-11-13T09:00:00Z' }]
    ])
  })

  it('占用超过按模型名推断的上限：说明用的是更大的窗口，按扩展窗口算（避免显示 460%）', async () => {
    const sets: [string, { limit: number }][] = []
    const m = new ContextMonitor({
      sessions: () => [rt('a', 'idle', { model: 'glm-5.3' }), rt('b', 'idle', { model: 'opus[1m]' })],
      read: async () => ({ tokens: 921_461, at: '2026-11-13T09:00:00Z' }),
      set: (n, info) => void sets.push([n, info as { limit: number }])
    })
    await m.tick()
    expect(sets.map(([n, i]) => [n, i.limit])).toEqual([
      ['a', 1_000_000],
      ['b', 1_000_000]
    ])
    // 没超过时仍按模型名
    const low: [string, { limit: number }][] = []
    await new ContextMonitor({ sessions: () => [rt('a', 'idle', { model: 'glm-5.3' })], read: async () => ({ tokens: 199_999 }), set: (n, i) => void low.push([n, i as { limit: number }]) }).tick()
    expect(low[0][1].limit).toBe(200_000)
  })

  it('profile 指向第三方 base URL 的会话（officialProfile=false）按第三方规则；真实模型优先判断官方 / 第三方', async () => {
    const sets: [string, { limit: number; limitSource: string }][] = []
    const m = new ContextMonitor({
      sessions: () => [rt('a', 'idle', { model: 'opus' }), rt('b', 'idle', { model: 'glm-5.3' })],
      officialProfile: (s) => s.name !== 'a',
      read: async (_cwd, sid) => (sid === 'sid-b' ? { tokens: 10, model: 'claude-sonnet-5-5' } : { tokens: 10 }),
      set: (n, i) => void sets.push([n, i as { limit: number; limitSource: string }])
    })
    await m.tick()
    expect(sets.map(([n, i]) => [n, i.limit, i.limitSource])).toEqual([
      ['a', 200_000, 'default'], // 配置 opus，但 profile 是第三方，且没有真实模型
      ['b', 1_000_000, 'official'] // 真实模型是 claude-* 且 profile 官方
    ])
  })

  it('配置了有效 context 上限（TK-59）：按它计算且不超过模型窗口，超过时不扩大窗口；来源为 config / slot 并带模型窗口；不限的会话不受影响', async () => {
    const sets: [string, { limit: number; limitSource: string; modelWindow?: number; limitSlot?: string; limitBeforeWindow?: number }][] = []
    const m = new ContextMonitor({
      sessions: () => [rt('a', 'idle'), rt('b', 'idle', { model: 'glm-5.3' }), rt('c', 'idle'), rt('d', 'idle')],
      // c：槽位来源带槽位名与截断前的原始上限（TK-61 左栏来源文案用）
      configuredLimit: (s) =>
        ({ a: { limit: 400_000, source: 'session' as const }, b: { limit: 500_000, source: 'session' as const }, c: { limit: 400_000, source: 'slot' as const, slot: 'worker-middle', raw: 600_000 }, d: undefined })[s.name],
      read: async () => ({ tokens: 450_000 }),
      set: (n, i) => void sets.push([n, i as { limit: number; limitSource: string; modelWindow?: number; limitSlot?: string; limitBeforeWindow?: number }])
    })
    await m.tick()
    expect(sets[0]).toEqual(['a', expect.objectContaining({ limit: 400_000, limitSource: 'config', modelWindow: 1_000_000 })]) // 超过 400k 仍保持
    // 第三方模型：实际占用 450k 超过默认 200k → 模型窗口先扩到 1M，再与配置的 500k 取小
    expect(sets[1][1]).toMatchObject({ limit: 500_000, limitSource: 'config', modelWindow: 1_000_000 })
    expect(sets[2][1]).toMatchObject({ limit: 400_000, limitSource: 'slot', modelWindow: 1_000_000, limitSlot: 'worker-middle', limitBeforeWindow: 600_000 }) // 槽位上限：来源为 slot，带槽位名与原始值
    expect(sets[3][1]).toMatchObject({ limit: 1_000_000, limitSource: 'official' }) // 不限（或槽位写 0）：按模型窗口算
    // 会话设置的来源不带槽位名；未截断（raw ≤ limit）不带 beforeWindow
    expect(sets[0][1]).toMatchObject({ limitSource: 'config' })
    expect(sets[0][1].limitSlot).toBeUndefined()
    expect(sets[0][1].limitBeforeWindow).toBeUndefined()
  })

  it('读不到时保持原值不报错；会话不再存活时清除旧数值', async () => {
    const sets: [string, unknown][] = []
    const m = new ContextMonitor({
      sessions: () => [rt('a', 'idle', { contextTokens: 5 }), rt('c', 'offline', { contextTokens: 9 }), rt('d', 'offline')],
      read: async () => undefined,
      set: (n, info) => void sets.push([n, info])
    })
    await m.tick()
    expect(sets).toEqual([['c', undefined]]) // a 读不到：不动；c 离线：清除；d 本来就没有：不动
  })

  it('没有 transcript 时间戳时用当前时间作为数据时间', async () => {
    const sets: [string, { at: string }][] = []
    const m = new ContextMonitor({
      sessions: () => [rt('a', 'idle')],
      read: async () => ({ tokens: 10 }),
      now: () => Date.parse('2026-11-13T12:00:00Z'),
      set: (n, info) => void sets.push([n, info as { at: string }])
    })
    await m.tick()
    expect(sets[0][1].at).toBe('2026-11-13T12:00:00.000Z')
  })
})
