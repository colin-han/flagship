import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GitResult } from '../../../src/main/artifacts/artifactGit'
import { collectDirtyDetail, formatDirtyDetail, listBatches, parsePorcelainZ, quarantineUntracked, restoreBatch } from '../../../src/main/git/integrationDirty'
import { DIRTY_DETAIL_LIMIT, QUARANTINE_KEEP } from '../../../src/shared/integrationDirty'

/** 主工作目录不干净的明细与隔离区（TK-487）：git 用假实现（状态由测试给定），文件系统用真实临时目录。 */

let root: string
let dir: string
let common: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fs-quarantine-'))
  dir = join(root, 'repo')
  common = join(dir, '.git')
  await mkdir(common, { recursive: true })
})
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

const z = (...recs: string[]): string => recs.join('\0') + '\0'
const ok = (stdout: string): GitResult => ({ code: 0, stdout, stderr: '' })

/** 假 git：status 输出由 state.status 给定，写 / 搬文件后由测试更新。 */
function fakeGit(state: { status: string; branch?: string }): (cwd: string, args: readonly string[]) => Promise<GitResult> {
  return async (_cwd, args) => {
    const a = args.join(' ')
    if (a.startsWith('status')) return ok(state.status)
    if (a === 'branch --show-current') return ok(`${state.branch ?? 'develop'}\n`)
    if (a.includes('MERGE_HEAD')) return ok(`${join(common, 'MERGE_HEAD')}\n`)
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }
}

describe('parsePorcelainZ', () => {
  it('未跟踪 / 修改 / 删除 / 重命名，带空格与中文的路径', () => {
    const items = parsePorcelainZ(z('?? tmp/new file.txt', ' M src/中文 文件.ts', ' D gone.ts', 'R  new name.ts', 'old name.ts', 'A  added.ts', 'UU both.ts', 'MM two.ts'))
    expect(items).toEqual([
      { path: 'tmp/new file.txt', kind: 'untracked' },
      { path: 'src/中文 文件.ts', kind: 'modified' },
      { path: 'gone.ts', kind: 'deleted' },
      { path: 'new name.ts', from: 'old name.ts', kind: 'renamed' },
      { path: 'added.ts', kind: 'added' },
      { path: 'both.ts', kind: 'conflict' },
      { path: 'two.ts', kind: 'modified' }
    ])
  })
  it('空输出 = 没有改动', () => {
    expect(parsePorcelainZ('')).toEqual([])
  })
})

describe('collectDirtyDetail', () => {
  it('明细带大小与修改时间；超过 20 项截断并写「还有 N 项」，但未跟踪文件全部可处理', async () => {
    const names = Array.from({ length: 25 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`)
    for (const n of names) await writeFile(join(dir, n), 'x'.repeat(10))
    const d = await collectDirtyDetail(fakeGit({ status: z(...names.map((n) => `?? ${n}`)) }), dir, 'develop')
    expect(d.items).toHaveLength(DIRTY_DETAIL_LIMIT)
    expect(d.extra).toBe(5)
    expect(d.total).toBe(25)
    expect(d.untracked).toHaveLength(25)
    expect(d.items[0]).toMatchObject({ path: 'f00.txt', kind: 'untracked', size: 10 })
    expect(d.items[0].mtime).toBeTruthy()
    expect(d.canQuarantine).toBe(true)
    expect(formatDirtyDetail(d).split('\n').at(-1)).toBe('- 还有 5 项')
  })

  it('有已跟踪改动：仍可移未跟踪文件，但给出建议；已删除文件没有大小', async () => {
    await writeFile(join(dir, 'u.txt'), 'u')
    const d = await collectDirtyDetail(fakeGit({ status: z('?? u.txt', ' M a.ts', ' D b.ts') }), dir, 'develop')
    expect(d.canQuarantine).toBe(true)
    expect(d.trackedCount).toBe(2)
    expect(d.advice).toContain('已跟踪文件')
    expect(d.items.find((i) => i.path === 'b.ts')?.size).toBeUndefined()
  })

  it('正在合并 / 不在主工作分支：不提供移动', async () => {
    await writeFile(join(common, 'MERGE_HEAD'), 'x')
    const merging = await collectDirtyDetail(fakeGit({ status: z('?? u.txt') }), dir, 'develop')
    expect(merging).toMatchObject({ merging: true, canQuarantine: false })
    expect(merging.advice).toContain('MERGE_HEAD')
    await rm(join(common, 'MERGE_HEAD'))
    const other = await collectDirtyDetail(fakeGit({ status: z('?? u.txt'), branch: 'task/x' }), dir, 'develop')
    expect(other).toMatchObject({ canQuarantine: false })
    expect(other.advice).toContain('不在主工作分支')
  })
})

describe('隔离区', () => {
  const now = Date.parse('2026-12-09T10:00:00')

  it('只移未跟踪文件，保持相对路径并写 manifest；已跟踪文件不动；移动后 status 变干净', async () => {
    await mkdir(join(dir, 'tmp', '子目录'), { recursive: true })
    await writeFile(join(dir, 'tmp', '子目录', '临时 文件.txt'), 'hello')
    await writeFile(join(dir, 'tracked.ts'), 'modified')
    const state = { status: z('?? tmp/子目录/临时 文件.txt', ' M tracked.ts') }
    const batch = await quarantineUntracked({ git: fakeGit(state), dir, commonDir: common, actor: 'user', now })
    expect(batch.entries).toEqual([{ path: 'tmp/子目录/临时 文件.txt', size: 5, mtime: expect.any(String) }])
    expect(existsSync(join(dir, 'tmp', '子目录', '临时 文件.txt'))).toBe(false)
    expect(await readFile(join(batch.batchDir, 'files', 'tmp', '子目录', '临时 文件.txt'), 'utf8')).toBe('hello')
    expect(existsSync(join(dir, 'tracked.ts'))).toBe(true)
    const manifest = JSON.parse(await readFile(join(batch.batchDir, 'manifest.json'), 'utf8')) as { id: string; actor: string; dir: string; movedAt: string }
    expect(manifest).toMatchObject({ id: batch.id, actor: 'user', dir })
    expect(manifest.movedAt).toBe(new Date(now).toISOString())
    state.status = z(' M tracked.ts')
    expect((await collectDirtyDetail(fakeGit(state), dir, 'develop')).untrackedCount).toBe(0)
  })

  it('没有未跟踪文件时拒绝；paths 里不是未跟踪的文件被忽略', async () => {
    await writeFile(join(dir, 'tracked.ts'), 'x')
    await expect(quarantineUntracked({ git: fakeGit({ status: z(' M tracked.ts') }), dir, commonDir: common, actor: 'user', now })).rejects.toThrow('没有可移动')
    await writeFile(join(dir, 'u.txt'), 'u')
    const b = await quarantineUntracked({ git: fakeGit({ status: z('?? u.txt', ' M tracked.ts') }), dir, commonDir: common, actor: 'user', now, paths: ['u.txt', 'tracked.ts'] })
    expect(b.entries.map((e) => e.path)).toEqual(['u.txt'])
    expect(existsSync(join(dir, 'tracked.ts'))).toBe(true)
  })

  it('恢复：放回原处并删除批次；原处已有同名文件时整批拒绝、不覆盖', async () => {
    await writeFile(join(dir, 'a.txt'), 'A')
    await writeFile(join(dir, 'b.txt'), 'B')
    const b = await quarantineUntracked({ git: fakeGit({ status: z('?? a.txt', '?? b.txt') }), dir, commonDir: common, actor: 'user', now })
    await writeFile(join(dir, 'b.txt'), 'NEW')
    await expect(restoreBatch(common, b.id)).rejects.toThrow('b.txt')
    expect(existsSync(join(dir, 'a.txt'))).toBe(false) // 没有部分恢复
    expect(await readFile(join(dir, 'b.txt'), 'utf8')).toBe('NEW') // 没覆盖
    expect((await listBatches(common)).map((x) => x.id)).toEqual([b.id])
    await rm(join(dir, 'b.txt'))
    await restoreBatch(common, b.id)
    expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('A')
    expect(await readFile(join(dir, 'b.txt'), 'utf8')).toBe('B')
    expect(await listBatches(common)).toEqual([])
    await expect(restoreBatch(common, b.id)).rejects.toThrow('没有批次')
  })

  it('只保留最近 20 批；同一秒的批次 id 不冲突', async () => {
    for (let i = 0; i < QUARANTINE_KEEP + 3; i++) {
      await writeFile(join(dir, `f${i}.txt`), 'x')
      await quarantineUntracked({ git: fakeGit({ status: z(`?? f${i}.txt`) }), dir, commonDir: common, actor: 'user', now: now + i * 1000 })
    }
    const batches = await listBatches(common)
    expect(batches).toHaveLength(QUARANTINE_KEEP)
    expect(batches[0].entries[0].path).toBe(`f${QUARANTINE_KEEP + 2}.txt`) // 新的在前
    expect(batches.at(-1)?.entries[0].path).toBe('f3.txt') // 最老的 3 批已清理
    await writeFile(join(dir, 'same1.txt'), 'x')
    const a = await quarantineUntracked({ git: fakeGit({ status: z('?? same1.txt') }), dir, commonDir: common, actor: 'user', now: now + 999_000 })
    await writeFile(join(dir, 'same2.txt'), 'x')
    const b = await quarantineUntracked({ git: fakeGit({ status: z('?? same2.txt') }), dir, commonDir: common, actor: 'user', now: now + 999_000 })
    expect(a.id).not.toBe(b.id)
  })
})
