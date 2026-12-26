import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BoardStore } from '../../../../src/main/store/boardStore'
import { EventLog } from '../../../../src/main/store/eventLog'
import { TimelineDb } from '../../../../src/main/store/timeline/timelineDb'
import { ensureTimeline } from '../../../../src/main/store/timeline/timelineMigration'
import { closeTimeline, sealTimeline, timelineOf } from '../../../../src/main/store/timeline/timelineStore'
import { REAL_PROCESS_TIMEOUT_MS } from '../../../helpers/timeouts'

/**
 * 消息数据库在真实磁盘上的行为（TK-576）。普通测试里的数据库是内存的，测不到落盘、WAL、文件损坏和重启后恢复，
 * 所以这几条留在耗时测试组；其余迁移与读写的用例见 timelineMigration.test.ts。
 */
vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

let root: string
let dir: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'timeline-disk-'))
  dir = join(root, 'demo')
  const events = new EventLog(dir)
  await events.append({ actor: 'user', kind: 'user_input', text: '迁移前' })
  await new BoardStore(dir, events).createTask({ title: '任务', body: '正文', priority: 'P1', level: 3, createdBy: 'user' })
})
afterEach(async () => {
  closeTimeline(dir)
  await rm(root, { recursive: true, force: true })
})
const texts = async (): Promise<string[]> => (await new EventLog(dir).list()).map((e) => e.text ?? '')

describe('消息数据库（真实磁盘）', () => {
  it('迁移、写入、关闭后重新打开：内容都在；打包前并成一个文件，单独复制出去也完整', async () => {
    await ensureTimeline(dir)
    await new EventLog(dir).append({ actor: 'a', kind: 'error', text: '迁移后' })
    const before = await texts()
    expect(before).toContain('迁移前')
    closeTimeline(dir)
    expect((await readFile(join(dir, 'timeline.db'))).subarray(0, 15).toString()).toBe('SQLite format 3')
    expect(await texts()).toEqual(before)
    sealTimeline(dir)
    expect((await readdir(dir)).filter((n) => /-(wal|shm)$/.test(n))).toEqual([])
    const copy = join(root, 'copy.db')
    await copyFile(join(dir, 'timeline.db'), copy)
    const db = TimelineDb.open(copy)
    expect(db.events().map((e) => e.text ?? '')).toEqual(before)
    db.close()
  })

  it('没有正常关闭（只留下主文件和 WAL）：下次打开内容仍完整', async () => {
    await ensureTimeline(dir)
    await new EventLog(dir).append({ actor: 'a', kind: 'error', text: '退出前最后一条' })
    // 连接还开着时复制，等于进程被强制结束时磁盘上的样子
    const crashed = join(root, 'crashed.db')
    expect((await stat(join(dir, 'timeline.db-wal'))).size).toBeGreaterThan(0)
    await copyFile(join(dir, 'timeline.db'), crashed)
    await copyFile(join(dir, 'timeline.db-wal'), `${crashed}-wal`)
    const db = TimelineDb.open(crashed)
    expect(db.events().at(-1)?.text).toBe('退出前最后一条')
    db.close()
  })

  it('提交之后、写看板文件之前退出：下次打开补写文件', async () => {
    await ensureTimeline(dir)
    timelineOf(dir)?.commit([{ event: { actor: 'a', kind: 'error', text: 'x' } }], { path: 'tasks/late.md', content: '补写的内容' })
    closeTimeline(dir)
    expect(existsSync(join(dir, 'tasks/late.md'))).toBe(false)
    timelineOf(dir)
    expect(await readFile(join(dir, 'tasks/late.md'), 'utf8')).toBe('补写的内容')
  })

  it('文件损坏：明确报错，不当成空白历史，文件不动', async () => {
    await ensureTimeline(dir)
    closeTimeline(dir)
    const broken = Buffer.from(await readFile(join(dir, 'timeline.db')))
    broken.fill(0x5a, 0, 4096)
    await writeFile(join(dir, 'timeline.db'), broken)
    await expect(texts()).rejects.toThrow('打不开')
    expect((await readFile(join(dir, 'timeline.db'))).equals(broken)).toBe(true)
  })
})
