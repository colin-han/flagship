import { describe, expect, it } from 'vitest'
import { checkStorageContract } from '@flagship/board-core'
import { DomainStorage, workspacePrefix } from '../src/storage'
import { memoryTables } from './helpers'

describe('DomainStorage（StoragePort 落在 DSH 存储域上）', () => {
  it('满足 board-core 的存储契约', async () => {
    const s = new DomainStorage(memoryTables(), 'ws-1')
    await checkStorageContract(s, () => s.listEvents())
  })

  it('每个 workspace 一份数据，互不可见', async () => {
    const tables = memoryTables()
    const a = new DomainStorage(tables, 'ws-a')
    const b = new DomainStorage(tables, 'ws-b')
    await checkStorageContract(a, () => a.listEvents())
    expect(await b.listDiscussions()).toEqual([])
    expect(await b.listEvents()).toEqual([])
    await expect(b.getDiscussion('D-2')).rejects.toThrow('D-2 不存在')
    // 前缀相同的 workspace 不会串数据
    const a2 = new DomainStorage(tables, 'ws-a2')
    expect(await a2.listTasks()).toEqual([])
  })

  it('事件按追加顺序读回，带时间；重新打开后序号接着排', async () => {
    const tables = memoryTables()
    const s = new DomainStorage(tables, 'ws', () => new Date('2026-12-13T00:00:00.000Z'))
    for (let i = 1; i <= 12; i++) await s.appendEvent({ actor: 'user', kind: 'k', text: `e${i}` })
    const reopened = new DomainStorage(tables, 'ws')
    await reopened.appendEvent({ actor: 'user', kind: 'k', text: 'e13' })
    const ev = await reopened.listEvents()
    expect(ev.map((e) => e.text)).toEqual(Array.from({ length: 13 }, (_, i) => `e${i + 1}`))
    expect(ev[0]?.at).toBe('2026-12-13T00:00:00.000Z')
  })

  it('workspace id 不能为空或含 /', () => {
    expect(() => workspacePrefix('')).toThrow('不合法')
    expect(() => workspacePrefix('a/b')).toThrow('不合法')
    expect(workspacePrefix('ws')).toBe('ws/')
  })
})
