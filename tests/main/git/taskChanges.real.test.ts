import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { getTaskChanges } from '../../../src/main/git/taskChanges'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

const dir = mkdtempSync(path.join(tmpdir(), 'tk213-'))
const git = (...a: string[]): string => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('getTaskChanges（真实 git）', () => {
  it('分支改动与合并提交改动', { timeout: REAL_PROCESS_TIMEOUT_MS }, async () => {
    git('init', '-q', '-b', 'develop')
    writeFileSync(path.join(dir, 'base.txt'), 'a\n')
    git('add', 'base.txt')
    git('commit', '-q', '-m', 'base')
    git('switch', '-q', '-c', 'task/x')
    writeFileSync(path.join(dir, 'n.txt'), '1\n2\n')
    git('add', 'n.txt')
    git('commit', '-q', '-m', 'feat')
    const base = { repoPath: dir, mainBranch: 'develop', status: 'in_progress', branch: 'task/x' }
    expect(await getTaskChanges(base)).toMatchObject({ kind: 'branch', commits: 1, added: 2, removed: 0, files: [{ path: 'n.txt', added: 2, removed: 0 }] })
    git('switch', '-q', 'develop')
    git('merge', '-q', '--no-ff', '-m', 'merge', 'task/x')
    const sha = git('rev-parse', 'HEAD').trim()
    expect(await getTaskChanges({ ...base, status: 'merged', mergeCommit: sha })).toMatchObject({ kind: 'merge', added: 2, files: [{ path: 'n.txt' }] })
    expect(await getTaskChanges({ ...base, branch: 'nope' })).toMatchObject({ error: expect.any(String) })
  })
})
