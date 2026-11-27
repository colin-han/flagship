import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProjectCostIndex } from '../../../src/main/cost/costIndex'
import { readNewLines } from '../../../src/main/cost/transcriptReader'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fs-costidx-'))
})
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

const line = (sid: string, id: string, min: number, out = 100, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: 'assistant',
    sessionId: sid,
    timestamp: new Date(Date.parse('2026-11-13T09:00:00Z') + min * 60_000).toISOString(),
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 1, output_tokens: out, cache_creation_input_tokens: 10, cache_read_input_tokens: 20 } },
    ...extra
  })
const nameLine = (sid: string, name: string): string => JSON.stringify({ type: 'agent-name', agentName: name, sessionId: sid })

function make(known: Record<string, string> = {}): { idx: ProjectCostIndex; tdir: string; dir: string } {
  const tdir = join(root, 'transcripts')
  const dir = join(root, 'cost')
  const idx = new ProjectCostIndex({
    dir,
    transcriptDirs: async () => [tdir],
    isManaged: (n) => n.startsWith('p-'),
    knownSessions: async () => new Map(Object.entries(known))
  })
  return { idx, tdir, dir }
}

describe('ProjectCostIndex', () => {
  it('扫描受管会话的 transcript：按 message.id 去重（同一条消息被多次记录），记录里没有正文', async () => {
    const { idx, tdir, dir } = make()
    await mkdir(tdir, { recursive: true })
    await writeFile(join(tdir, 's1.jsonl'), [nameLine('s1', 'p-worker-1'), line('s1', 'm1', 0), line('s1', 'm1', 0), line('s1', 'm2', 1, 50, { isSidechain: true })].join('\n') + '\n')
    expect(await idx.refresh()).toBe(2)
    const all = await idx.all()
    expect(all.map((r) => [r.id, r.n, r.o, r.sc])).toEqual([
      ['m1', 'p-worker-1', 100, undefined],
      ['m2', 'p-worker-1', 50, 1]
    ])
    expect(await readFile(join(dir, 'usage.jsonl'), 'utf8')).not.toContain('text')
  })

  it('增量：只解析新增的行；重启后从缓存与偏移继续，不重复计数', async () => {
    const { idx, tdir } = make()
    await mkdir(tdir, { recursive: true })
    const f = join(tdir, 's1.jsonl')
    await writeFile(f, [nameLine('s1', 'p-worker-1'), line('s1', 'm1', 0)].join('\n') + '\n')
    expect(await idx.refresh()).toBe(1)
    expect(await idx.refresh()).toBe(0)
    await appendFile(f, line('s1', 'm2', 1) + '\n')
    expect(await idx.refresh()).toBe(1)
    // 新实例（模拟 app 重启）：从磁盘缓存恢复
    const idx2 = new ProjectCostIndex({ dir: join(root, 'cost'), transcriptDirs: async () => [tdir], isManaged: () => true, knownSessions: async () => new Map() })
    expect((await idx2.all()).length).toBe(2)
    expect(await idx2.refresh()).toBe(0)
    await appendFile(f, line('s1', 'm3', 2) + '\n')
    expect(await idx2.refresh()).toBe(1)
    expect((await idx2.all()).length).toBe(3)
  })

  it('半行不会被计入，写完整后下次补上', async () => {
    const { idx, tdir } = make()
    await mkdir(tdir, { recursive: true })
    const f = join(tdir, 's1.jsonl')
    const l2 = line('s1', 'm2', 1)
    await writeFile(f, [nameLine('s1', 'p-w'), line('s1', 'm1', 0)].join('\n') + '\n' + l2.slice(0, 40))
    expect(await idx.refresh()).toBe(1)
    await appendFile(f, l2.slice(40) + '\n')
    expect(await idx.refresh()).toBe(1)
  })

  it('不是受管会话的 transcript（用户自己用 claude）被忽略；之后出现 agent-name 才认领', async () => {
    const { idx, tdir } = make()
    await mkdir(tdir, { recursive: true })
    await writeFile(join(tdir, 'mine.jsonl'), line('mine', 'u1', 0) + '\n')
    await writeFile(join(tdir, 'other.jsonl'), [nameLine('other', 'someone-else'), line('other', 'o1', 0)].join('\n') + '\n')
    expect(await idx.refresh()).toBe(0)
    await appendFile(join(tdir, 'mine.jsonl'), nameLine('mine', 'p-architect') + '\n')
    expect(await idx.refresh()).toBe(1)
    expect((await idx.all())[0]).toMatchObject({ id: 'u1', n: 'p-architect' })
  })

  it('没有 agent-name 时按 sessions.json 历史里的 sessionId 认领；跨文件的同一条消息只算一次', async () => {
    const { idx, tdir } = make({ s1: 'p-worker-1', s2: 'p-worker-1' })
    await mkdir(tdir, { recursive: true })
    await writeFile(join(tdir, 's1.jsonl'), line('s1', 'm1', 0) + '\n')
    await writeFile(join(tdir, 's2.jsonl'), [line('s2', 'm1', 0), line('s2', 'm9', 5)].join('\n') + '\n') // 恢复会话复制了历史消息
    expect(await idx.refresh()).toBe(2)
    expect((await idx.all()).map((r) => r.id).sort()).toEqual(['m1', 'm9'])
  })

  it('目录不存在不报错；rebuild 清缓存后全量重扫，结果一致', async () => {
    const { idx, tdir, dir } = make()
    expect(await idx.refresh()).toBe(0)
    await mkdir(tdir, { recursive: true })
    await writeFile(join(tdir, 's1.jsonl'), [nameLine('s1', 'p-w'), line('s1', 'm1', 0), line('s1', 'm2', 1)].join('\n') + '\n')
    await idx.refresh()
    expect(await idx.rebuild()).toBe(2)
    expect((await idx.all()).length).toBe(2)
    expect((await readFile(join(dir, 'usage.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2)
  })
})

describe('TK-326：非受管 transcript 记录偏移，不再每次整文件重读', () => {
  /** 带读取计数与可变受管名单的索引 */
  function makeCounting(): { idx: ProjectCostIndex; tdir: string; reads: Array<{ file: string; start: number }>; roster: { names: Set<string> } } {
    const tdir = join(root, 'transcripts')
    const reads: Array<{ file: string; start: number }> = []
    const roster = { names: new Set(['p-worker-1']) }
    const idx = new ProjectCostIndex({
      dir: join(root, 'cost'),
      transcriptDirs: async () => [tdir],
      isManaged: (n) => roster.names.has(n),
      knownSessions: async () => new Map(),
      rosterKey: () => [...roster.names].sort().join(','),
      readLines: async (file, start) => {
        const r = await readNewLines(file, start)
        if (r.lines.length > 0) reads.push({ file, start })
        return r
      }
    })
    return { idx, tdir, reads, roster }
  }

  it('非受管文件第二次扫描不再读取内容；文件增长只读新增部分', async () => {
    const { idx, tdir, reads } = makeCounting()
    await mkdir(tdir, { recursive: true })
    const f = join(tdir, 'x.jsonl')
    await writeFile(f, [nameLine('x', 'someone-else'), line('x', 'u1', 0)].join('\n') + '\n')
    expect(await idx.refresh()).toBe(0)
    expect(reads).toHaveLength(1)
    expect(await idx.refresh()).toBe(0)
    expect(await idx.refresh()).toBe(0)
    expect(reads).toHaveLength(1) // 没有增长：不再读内容
    await appendFile(f, line('x', 'u2', 1) + '\n')
    expect(await idx.refresh()).toBe(0)
    expect(reads).toHaveLength(2)
    expect(reads[1].start).toBeGreaterThan(0) // 只读新增部分
    expect(idx.lastStats.read).toBe(1)
    expect(await idx.all()).toHaveLength(0)
  })

  it('文件增长后才出现 agent-name：被识别为受管会话，并从头完整入库', async () => {
    const { idx, tdir } = makeCounting()
    await mkdir(tdir, { recursive: true })
    const f = join(tdir, 'y.jsonl')
    await writeFile(f, line('y', 'a1', 0) + '\n') // 还认不出归属
    expect(await idx.refresh()).toBe(0)
    await appendFile(f, [nameLine('y', 'p-worker-1'), line('y', 'a2', 1)].join('\n') + '\n')
    expect(await idx.refresh()).toBe(2) // a1 也补录了
    expect((await idx.all()).map((r) => r.id).sort()).toEqual(['a1', 'a2'])
    expect(await idx.refresh()).toBe(0)
  })

  it('受管名单新增会话后，之前被跳过的文件重新识别并完整入库（只重读一次）', async () => {
    const { idx, tdir, reads, roster } = makeCounting()
    await mkdir(tdir, { recursive: true })
    await writeFile(join(tdir, 'g.jsonl'), [nameLine('g', 'p-worker-glm'), line('g', 'g1', 0), line('g', 'g2', 1)].join('\n') + '\n')
    expect(await idx.refresh()).toBe(0) // 名单里还没有 worker-glm
    expect(await idx.refresh()).toBe(0)
    expect(reads).toHaveLength(1)
    roster.names.add('p-worker-glm') // 运行中新增 worker
    expect(await idx.refresh()).toBe(2)
    expect(reads).toHaveLength(2)
    expect(reads[1].start).toBe(0)
    expect(await idx.refresh()).toBe(0)
    expect(reads).toHaveLength(2)
  })

  it('名单变化但仍认不出的文件：只更新版本，不重读内容；偏移在重启后保留', async () => {
    const { idx, tdir, reads, roster } = makeCounting()
    await mkdir(tdir, { recursive: true })
    await writeFile(join(tdir, 'z.jsonl'), [nameLine('z', 'stranger'), line('z', 'z1', 0)].join('\n') + '\n')
    await idx.refresh()
    roster.names.add('p-other')
    expect(await idx.refresh()).toBe(0)
    expect(reads).toHaveLength(1)
    // 新实例（模拟 app 重启）：偏移从磁盘恢复，不重读
    const r2: number[] = []
    const idx2 = new ProjectCostIndex({
      dir: join(root, 'cost'),
      transcriptDirs: async () => [tdir],
      isManaged: (n) => roster.names.has(n),
      knownSessions: async () => new Map(),
      rosterKey: () => [...roster.names].sort().join(','),
      readLines: async (file, start) => {
        const r = await readNewLines(file, start)
        if (r.lines.length > 0) r2.push(start)
        return r
      }
    })
    expect(await idx2.refresh()).toBe(0)
    expect(r2).toHaveLength(0)
  })
})
