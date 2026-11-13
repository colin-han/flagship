import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  formatMinute,
  MEMORY_MAX_BYTES,
  MemoryConflictError,
  MemoryStore,
  MemoryTooLargeError,
  memoryVersion
} from '../../../src/main/store/memoryStore'

let dir: string
let store: MemoryStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fs-memory-'))
  store = new MemoryStore(dir)
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const T = new Date(2026, 1, 3, 4, 5, 6)

describe('MemoryStore', () => {
  it('不存在时读到空内容与固定版本', async () => {
    const m = await store.read('worker-1')
    expect(m).toEqual({ content: '', version: memoryVersion(''), updatedBy: undefined, updatedAt: undefined })
  })

  it('追加一条带时间戳的条目；多次追加按序累积；记录最后修改者', async () => {
    const a = await store.append('worker-1', '提交信息用英文', 'flagship-worker-1', T)
    expect(a.content).toBe('- 2026-02-03 04:05：提交信息用英文\n')
    const b = await store.append('worker-1', '界面文案用中文', 'user', new Date(2026, 1, 3, 5, 0))
    expect(b.content).toBe('- 2026-02-03 04:05：提交信息用英文\n- 2026-02-03 05:00：界面文案用中文\n')
    expect(b.updatedBy).toBe('user')
    expect(b.version).not.toBe(a.version)
    const read = await store.read('worker-1')
    expect(read).toMatchObject({ content: b.content, version: b.version, updatedBy: 'user' })
  })

  it('多行条目后续行缩进；内容不以换行结尾时先补换行；空条目被拒绝', async () => {
    await store.update('r', '手写内容', memoryVersion(''), 'user', T)
    const m = await store.append('r', '第一行\n第二行', 's', T)
    expect(m.content).toBe('手写内容\n- 2026-02-03 04:05：第一行\n  第二行\n')
    await expect(store.append('r', '  \n ', 's')).rejects.toThrow('不能为空')
  })

  it('整体改写：version 匹配才写入；不符时抛 MemoryConflictError 并带回当前内容', async () => {
    const a = await store.append('architect', 'x', 'flagship-architect', T)
    const ok = await store.update('architect', '# 整理后\n', a.version, 'user', T)
    expect(ok.content).toBe('# 整理后\n')
    let err: unknown
    try {
      await store.update('architect', '覆盖', a.version, 'user') // 用的是旧 version
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(MemoryConflictError)
    expect((err as MemoryConflictError).current).toMatchObject({ content: '# 整理后\n', version: ok.version, updatedBy: 'user' })
    expect((await store.read('architect')).content).toBe('# 整理后\n') // 没被覆盖
  })

  it('并发修改不会静默覆盖：两个人基于同一 version 改写，只有一个成功', async () => {
    const base = await store.append('w', 'a', 's', T)
    const results = await Promise.allSettled([
      store.update('w', '甲的版本\n', base.version, 'user'),
      store.update('w', '乙的版本\n', base.version, 'flagship-w')
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason).toBeInstanceOf(MemoryConflictError)
  })

  it('并发追加互不丢失', async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) => store.append('w', `note-${i}`, 's', T)))
    const text = (await store.read('w')).content
    for (let i = 0; i < 8; i++) expect(text).toContain(`note-${i}`)
    expect(text.trim().split('\n')).toHaveLength(8)
  })

  it('超过 16KB 上限：追加与改写都拒绝，并提示整理', async () => {
    const big = 'x'.repeat(MEMORY_MAX_BYTES)
    await expect(store.update('w', big + 'y', memoryVersion(''), 'user')).rejects.toBeInstanceOf(MemoryTooLargeError)
    const m = await store.update('w', big, memoryVersion(''), 'user') // 恰好上限允许
    expect(Buffer.byteLength(m.content)).toBe(MEMORY_MAX_BYTES)
    await expect(store.append('w', '再加一条', 's')).rejects.toThrow('请先用 memory_update 整理')
    expect((await store.read('w')).content).toBe(big)
  })

  it('上限按字节计（多字节字符）', async () => {
    const zh = '中'.repeat(Math.floor(MEMORY_MAX_BYTES / 3) + 1)
    await expect(store.update('w', zh, memoryVersion(''), 'user')).rejects.toBeInstanceOf(MemoryTooLargeError)
  })

  it('角色名校验（防路径穿越）；元数据损坏不影响正文', async () => {
    for (const bad of ['../x', 'A', '', 'a/b']) await expect(store.read(bad)).rejects.toThrow('不合法')
    await store.append('w', 'a', 's', T)
    await writeFile(join(dir, 'memory', 'w.meta.json'), '{oops')
    const m = await store.read('w')
    expect(m.content).toContain('a')
    expect(m.updatedBy).toBeUndefined()
  })

  it('正文存放在 <projectDir>/memory/<role>.md，不混入元数据', async () => {
    await store.append('worker-1', '记住', 's', T)
    expect(await readFile(join(dir, 'memory', 'worker-1.md'), 'utf8')).toBe('- 2026-02-03 04:05：记住\n')
    expect(JSON.parse(await readFile(join(dir, 'memory', 'worker-1.meta.json'), 'utf8'))).toMatchObject({ by: 's' })
  })
})

describe('formatMinute', () => {
  it('YYYY-MM-DD HH:MM', () => {
    expect(formatMinute(new Date(2026, 10, 3, 9, 7))).toBe('2026-11-03 09:07')
  })
})
