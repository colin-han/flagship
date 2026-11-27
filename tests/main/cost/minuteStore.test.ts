import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { aggregateMinutes, MINUTES_RETENTION_MS, MinuteStore, PRUNE_EVERY_MS, type MinuteRow } from '../../../src/main/cost/minuteStore'
import type { UsageRecord } from '../../../src/main/cost/transcriptReader'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fs-minutes-'))
})
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

const T0 = Date.parse('2026-11-27T10:00:00Z')
const rec = (id: string, tMs: number, over: Partial<UsageRecord> = {}): UsageRecord => ({ t: tMs, id, sid: 's', n: 'p-worker-1', m: 'claude-sonnet-5-5', i: 10, o: 20, cw: 1, cr: 2, ...over })
const fileRows = async (): Promise<MinuteRow[]> =>
  (await readFile(join(dir, 'minutes.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as MinuteRow)

describe('aggregateMinutes', () => {
  it('按消息时间所在分钟 / 会话 / 模型汇总，只含 token 与计数', () => {
    const rows = aggregateMinutes([rec('a', T0 + 5_000), rec('b', T0 + 59_000), rec('c', T0 + 61_000), rec('d', T0 + 5_000, { n: 'p-reviewer' }), rec('e', T0 + 5_000, { m: 'claude-haiku-5-5' })])
    expect(rows).toHaveLength(4)
    expect(rows.find((r) => r.minute === '2026-11-27T10:00:00.000Z' && r.agent === 'p-worker-1' && r.model === 'claude-sonnet-5-5')).toEqual({
      minute: '2026-11-27T10:00:00.000Z',
      agent: 'p-worker-1',
      model: 'claude-sonnet-5-5',
      input: 20,
      output: 40,
      cacheRead: 4,
      cacheWrite: 2,
      messages: 2
    })
    expect(rows.find((r) => r.minute === '2026-11-27T10:01:00.000Z')?.messages).toBe(1)
  })
})

describe('MinuteStore', () => {
  it('每次扫描追加增量行；迟到的消息归到它自己的分钟，读取时同 key 合并', async () => {
    const store = new MinuteStore(dir)
    await store.load(() => [])
    await store.append([rec('a', T0 + 1_000), rec('b', T0 + 61_000)])
    // 下一次 tick：迟到的消息（消息时间在第 0 分钟，但此刻才写入）
    await store.append([rec('late', T0 + 30_000)])
    const merged = store.all().sort((x, y) => x.minute.localeCompare(y.minute))
    expect(merged.map((r) => [r.minute, r.messages])).toEqual([
      ['2026-11-27T10:00:00.000Z', 2],
      ['2026-11-27T10:01:00.000Z', 1]
    ])
    // 文件只追加：3 行增量；重新载入后合并结果一致
    expect(await fileRows()).toHaveLength(3)
    const again = new MinuteStore(dir)
    await again.load(() => [])
    expect(again.all().sort((x, y) => x.minute.localeCompare(y.minute))).toEqual(merged)
  })

  it('首次上线：minutes.jsonl 不存在时用 usage 回填；回填可重入（重复载入不会翻倍）', async () => {
    const records = [rec('a', T0 + 1_000), rec('b', T0 + 2_000), rec('c', T0 + 120_000)]
    const s1 = new MinuteStore(dir)
    await s1.load(() => records)
    expect(s1.all().reduce((a, r) => a + r.messages, 0)).toBe(3)
    const afterFirst = await fileRows()
    // 同一进程再载入（loaded 守卫）与新进程载入（文件已存在，不再回填）都不翻倍
    await s1.load(() => records)
    const s2 = new MinuteStore(dir)
    await s2.load(() => records)
    expect(s2.all().reduce((a, r) => a + r.messages, 0)).toBe(3)
    expect(await fileRows()).toEqual(afterFirst)
    // 回填中途崩溃 = 文件仍不存在：下一次重新回填，结果相同
    await rm(join(dir, 'minutes.jsonl'))
    const s3 = new MinuteStore(dir)
    await s3.load(() => records)
    expect(await fileRows()).toEqual(afterFirst)
  })

  it('没有任何用量时回填写出空文件（标记已回填）', async () => {
    const s = new MinuteStore(dir)
    await s.load(() => [])
    expect(await readFile(join(dir, 'minutes.jsonl'), 'utf8')).toBe('')
  })

  it('截断的最后一行被忽略', async () => {
    await writeFile(join(dir, 'minutes.jsonl'), JSON.stringify(aggregateMinutes([rec('a', T0)])[0]) + '\n{"minute":"2026-11-27T10:0')
    const s = new MinuteStore(dir)
    await s.load(() => [])
    expect(s.all()).toHaveLength(1)
  })

  it('保留 30 天：更早的行被裁掉并压缩重写；裁剪最多每小时一次', async () => {
    let now = T0
    const s = new MinuteStore(dir, () => now)
    await s.load(() => [])
    const old = T0 - MINUTES_RETENTION_MS - 3_600_000
    const edge = T0 - MINUTES_RETENTION_MS + 3_600_000
    await s.append([rec('old', old), rec('old2', old + 1_000), rec('edge', edge), rec('new', T0)])
    expect(await fileRows()).toHaveLength(3) // old / old2 同分钟合并为一行增量
    expect(await s.prune()).toBe(true) // 首次裁剪
    expect(s.all().map((r) => r.minute).sort()).toEqual([new Date(Math.floor(edge / 60_000) * 60_000).toISOString(), new Date(T0).toISOString()].sort())
    expect(await fileRows()).toHaveLength(2) // 文件已压缩重写
    // 间隔不足 1 小时：跳过
    now += PRUNE_EVERY_MS - 1
    expect(await s.prune()).toBe(false)
    // 再过去：edge 也超过保留期，被裁掉
    now = T0 + 3_600_000 * 2
    await s.append([rec('later', now)])
    expect(await s.prune()).toBe(true)
    expect((await fileRows()).map((r) => r.minute)).toEqual([new Date(T0).toISOString(), new Date(Math.floor(now / 60_000) * 60_000).toISOString()])
  })
})
