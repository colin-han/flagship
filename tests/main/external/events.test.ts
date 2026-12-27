import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventTail, type OutEvent } from '../../../src/main/cliEvents'
import { EventLog } from '../../../src/main/store/eventLog'
import { TimelineDb } from '../../../src/main/store/timeline/timelineDb'
import { ensureTimeline } from '../../../src/main/store/timeline/timelineMigration'
import { closeTimeline, sealTimeline } from '../../../src/main/store/timeline/timelineStore'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/** `flagship events`：只读读取各项目的事件，数据库与旧文件两种存法结果一致。用真实磁盘：要核对只读打开不改文件。 */
vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

let data: string
const dirOf = (slug: string): string => join(data, 'projects', slug)
const add = (slug: string, text: string): Promise<unknown> => new EventLog(dirOf(slug)).append({ actor: 'user', kind: 'user_input', text })
const brief = (events: OutEvent[]): string[] => events.map((e) => `${e.project}:${e.seq}:${e.text}`)

beforeEach(async () => {
  data = await mkdtemp(join(tmpdir(), 'cli-events-'))
})
afterEach(async () => {
  for (const slug of await readdir(join(data, 'projects')).catch(() => [] as string[])) closeTimeline(dirOf(slug))
  await rm(data, { recursive: true, force: true })
})

/** 每个文件的内容与修改时间（SQLite 自己的 -wal / -shm 除外） */
async function snapshot(dir: string, out: Record<string, string> = {}): Promise<Record<string, string>> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, e.name)
    if (e.isDirectory()) await snapshot(path, out)
    else if (!/-(wal|shm)$/.test(e.name)) out[path] = `${(await stat(path)).mtimeMs}:${(await readFile(path)).toString('base64')}`
  }
  return out
}

describe('EventTail 读取', () => {
  it('已迁移与未迁移的项目都读得到，字段与 events.jsonl 一行一致，另带项目标识；不改任何文件', async () => {
    await add('alpha', '旧一')
    await add('beta', '旧二')
    const line = JSON.parse((await readFile(join(dirOf('alpha'), 'events.jsonl'), 'utf8')).trim()) as object
    await ensureTimeline(dirOf('alpha'))
    closeTimeline(dirOf('alpha'))
    const before = await snapshot(data)

    const r = new EventTail(data, {}).read()

    expect(brief(r.events)).toEqual(['alpha:1:旧一', 'beta:1:旧二'])
    expect(r.events[0]).toEqual({ ...line, project: 'alpha' })
    expect(r.errors).toEqual([])
    expect(await snapshot(data)).toEqual(before)
  })

  it('--project 只看一个；--since 按时间过滤', async () => {
    await add('alpha', '一')
    await add('beta', '二')
    expect(brief(new EventTail(data, { project: 'beta' }).read().events)).toEqual(['beta:1:二'])
    expect(new EventTail(data, { since: Date.now() + 60_000 }).read().events).toEqual([])
    expect(new EventTail(data, { since: 0 }).read().events).toHaveLength(2)
  })

  it('读不了的项目报出来，不影响别的项目', async () => {
    await add('alpha', '一')
    await add('beta', '二')
    await ensureTimeline(dirOf('beta'))
    closeTimeline(dirOf('beta'))
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(dirOf('beta'), 'timeline.db'), '不是数据库')

    const r = new EventTail(data, {}).read()

    expect(brief(r.events)).toEqual(['alpha:1:一'])
    expect(r.errors.map((e) => e.project)).toEqual(['beta'])
  })
})

describe('EventTail 跟踪', () => {
  it('从当前末尾开始，只输出新事件；跟踪中途迁移不重复不漏；运行中新增的项目自动纳入', async () => {
    await add('alpha', '历史')
    const tail = new EventTail(data, { follow: true })
    expect(tail.read().events).toEqual([])

    await add('alpha', '迁移前')
    expect(brief(tail.read().events)).toEqual(['alpha:2:迁移前'])

    await add('alpha', '迁移当口')
    await ensureTimeline(dirOf('alpha'))
    expect(brief(tail.read().events)).toEqual(['alpha:3:迁移当口'])

    await add('alpha', '迁移后')
    await add('gamma', '新项目')
    expect(brief(tail.read().events)).toEqual(['alpha:4:迁移后', 'gamma:1:新项目'])
    expect(tail.read().events).toEqual([])
  })

  it('运行中才出现、带着历史的项目（如取消归档）不回放历史', async () => {
    const tail = new EventTail(data, { follow: true, now: () => Date.now() + 60_000 })
    tail.read()
    await add('old', '归档前的历史')
    expect(tail.read().events).toEqual([])
  })

  it('给了起点：先补上起点之后的，再接着跟踪', async () => {
    await add('alpha', '一')
    const tail = new EventTail(data, { follow: true, since: 0 })
    expect(brief(tail.read().events)).toEqual(['alpha:1:一'])
    await add('alpha', '二')
    expect(brief(tail.read().events)).toEqual(['alpha:2:二'])
  })

  it('打包归档时恰好有命令行连着数据库：归档出去的单个文件仍是完整的', async () => {
    await add('alpha', '一')
    await ensureTimeline(dirOf('alpha'))
    await add('alpha', '二')
    const reader = TimelineDb.openReadOnly(join(dirOf('alpha'), 'timeline.db'))
    reader.maxSeq()
    sealTimeline(dirOf('alpha'))
    reader.close()
    expect(brief(new EventTail(data, {}).read().events)).toEqual(['alpha:1:一', 'alpha:2:二'])
  })
})
