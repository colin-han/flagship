import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { collectDirtyDetail, quarantineUntracked, restoreBatch } from '../../../src/main/git/mainWorkDirDirty'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

const dir = mkdtempSync(path.join(tmpdir(), 'tk487-'))
const git = (...a: string[]): string => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('主工作目录隔离区（真实 git）', () => {
  it('移动后只剩已修改文件，恢复后回到原状', { timeout: REAL_PROCESS_TIMEOUT_MS }, async () => {
    git('init', '-q', '-b', 'develop')
    writeFileSync(path.join(dir, 'tracked.txt'), 'v1\n')
    writeFileSync(path.join(dir, '.gitignore'), 'ignored.log\n')
    git('add', 'tracked.txt', '.gitignore')
    git('commit', '-q', '-m', 'base')
    writeFileSync(path.join(dir, 'tracked.txt'), 'v2\n') // 已修改
    mkdirSync(path.join(dir, '临时 目录'))
    writeFileSync(path.join(dir, '临时 目录', '外部 写入.txt'), 'stray') // 未跟踪（带空格与中文）
    writeFileSync(path.join(dir, 'stray.tmp'), 'stray2') // 未跟踪
    writeFileSync(path.join(dir, 'ignored.log'), 'ignored') // 被忽略，不算不干净

    const g = realGit()
    const before = await collectDirtyDetail(g, dir, 'develop')
    expect(before.total).toBe(3)
    expect(before.untracked.sort()).toEqual(['stray.tmp', '临时 目录/外部 写入.txt'])
    expect(before.trackedCount).toBe(1)
    expect(before.canQuarantine).toBe(true)

    const common = path.join(dir, '.git')
    const batch = await quarantineUntracked({ git: g, dir, commonDir: common, actor: 'user', now: Date.now(), paths: before.untracked })
    expect(batch.entries).toHaveLength(2)
    const after = await collectDirtyDetail(g, dir, 'develop')
    expect(after.items.map((i) => [i.path, i.kind])).toEqual([['tracked.txt', 'modified']])
    expect(readFileSync(path.join(dir, 'tracked.txt'), 'utf8')).toBe('v2\n')
    expect(existsSync(path.join(dir, 'ignored.log'))).toBe(true)
    expect(existsSync(path.join(dir, 'stray.tmp'))).toBe(false)

    await restoreBatch(common, batch.id)
    const restored = await collectDirtyDetail(g, dir, 'develop')
    expect(restored.total).toBe(3)
    expect(readFileSync(path.join(dir, '临时 目录', '外部 写入.txt'), 'utf8')).toBe('stray')
    expect(readFileSync(path.join(dir, 'stray.tmp'), 'utf8')).toBe('stray2')
  })
})
