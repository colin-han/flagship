import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ARCHIVE_REQUESTS_FILE, ArchiveRequestStore } from '../../../src/main/project/archiveRequestStore'

let dir: string
let tick = 0
const clock = (): Date => new Date(Date.UTC(2026, 11, 1, 0, 0, tick++))

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'flagship-archive-req-'))
  tick = 0
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('归档请求存储', () => {
  it('新建 / 修改持久化到 archive-requests.json，重新打开（app 重启）后能读回', async () => {
    const s = new ArchiveRequestStore(dir, clock)
    const r = await s.create({ slug: 'demo', origin: 3 })
    expect(r).toMatchObject({ id: 'AR-1', slug: 'demo', status: 'discussing', origin: 3 })
    await s.update(r.id, { discussionId: 'D-4' })
    await s.update(r.id, { plan: { include: [], cleanup: [], submittedAt: 'x', submittedBy: 'demo-architect' } })
    await s.update(r.id, { status: 'confirming' })

    const again = new ArchiveRequestStore(dir, clock)
    expect(await again.get('AR-1')).toMatchObject({ status: 'confirming', discussionId: 'D-4', plan: { submittedBy: 'demo-architect' } })
    expect((await again.activeOf('demo'))?.id).toBe('AR-1')
    // 编号继续递增，不复用
    await again.update('AR-1', { status: 'cancelled', cancelReason: '不归档了' })
    expect((await again.create({ slug: 'demo' })).id).toBe('AR-2')
    expect(JSON.parse(await readFile(join(dir, ARCHIVE_REQUESTS_FILE), 'utf8')).next).toBe(3)
  })

  it('同一项目同时只能有一个进行中的请求；非法迁移被拒绝；undefined 字段被删除', async () => {
    const s = new ArchiveRequestStore(dir, clock)
    await s.create({ slug: 'demo' })
    await expect(s.create({ slug: 'demo' })).rejects.toThrow('已有进行中的归档请求 AR-1')
    await expect(s.update('AR-1', { status: 'archiving' })).rejects.toThrow('不能改成「归档中」')
    await s.update('AR-1', { lastError: 'boom' })
    expect((await s.update('AR-1', { lastError: undefined })).lastError).toBeUndefined()
    await expect(s.update('AR-9', {})).rejects.toThrow('不存在')
  })

  it('重启恢复：归档中的请求按项目是否已归档改成完成 / 待确认，并写回文件', async () => {
    const s = new ArchiveRequestStore(dir, clock)
    for (const slug of ['a', 'b']) {
      const r = await s.create({ slug })
      await s.update(r.id, { status: 'confirming' })
      await s.update(r.id, { status: 'archiving' })
    }
    const after = new ArchiveRequestStore(dir, clock)
    const list = await after.recover((slug) => slug === 'a')
    expect(list.map((r) => [r.slug, r.status])).toEqual([
      ['a', 'done'],
      ['b', 'confirming']
    ])
    expect((await new ArchiveRequestStore(dir, clock).get('AR-2'))?.lastError).toContain('没有完成')
  })

  it('文件损坏 / 字段不合法时按空记录处理，编号不倒退', async () => {
    await writeFile(join(dir, ARCHIVE_REQUESTS_FILE), JSON.stringify({ next: 1, requests: [{ id: 'AR-5', slug: 'x', status: 'done', createdAt: '', updatedAt: '' }, { id: 'AR-6', slug: 'y', status: 'weird' }] }))
    const s = new ArchiveRequestStore(dir, clock)
    expect((await s.list()).map((r) => r.id)).toEqual(['AR-5'])
    expect((await s.create({ slug: 'z' })).id).toBe('AR-6')
    await writeFile(join(dir, ARCHIVE_REQUESTS_FILE), '{oops')
    expect(await new ArchiveRequestStore(dir, clock).list()).toEqual([])
  })
})
