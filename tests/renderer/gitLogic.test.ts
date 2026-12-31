import { describe, expect, it } from 'vitest'
import type { GitSessionEntry, RepoStatus, WorktreeStatus } from '../../src/shared/git'
import { cwdSignature, entryTone, fetchedLabel, formatDiff, gitAttention, gitSessionRef, parseGitRef, rowTone, shouldPollGit, summarizeCounts } from '../../src/renderer/gitLogic'

const zero = { staged: 0, modified: 0, untracked: 0, conflicted: 0 }
const repo = (o: Partial<RepoStatus> = {}): RepoStatus => ({ path: '/w', branch: 'b', counts: zero, files: [], ...o })
const entry = (o: Partial<WorktreeStatus> = {}, cwdKind: GitSessionEntry['cwdKind'] = 'worktree'): GitSessionEntry => ({ session: 's', role: 'r', cwdKind, status: { ...repo(), subRepos: [], ...o } })

describe('summarizeCounts', () => {
  it('干净为 ✓，否则列出非零项', () => {
    expect(summarizeCounts(zero)).toBe('✓')
    expect(summarizeCounts({ ...zero, modified: 3, untracked: 1 })).toBe('●3 修改 +1 未跟踪')
    expect(summarizeCounts({ staged: 2, modified: 1, untracked: 0, conflicted: 1 })).toBe('⚠1 冲突 2 已暂存 ●1 修改')
  })
})

describe('formatDiff', () => {
  it('↑↓、一致、无该分支、无数据', () => {
    expect(formatDiff({ ahead: 2, behind: 1 })).toBe('↑2 ↓1')
    expect(formatDiff({ ahead: 0, behind: 0 })).toBe('一致')
    expect(formatDiff({ ahead: 0, behind: 0, missing: true })).toBe('无该分支')
    expect(formatDiff(undefined)).toBe('—')
  })
})

describe('行颜色', () => {
  it('冲突标红；出错标红；主工作目录有改动提示；子仓库冲突让整行标红', () => {
    expect(rowTone(repo({ counts: { ...zero, conflicted: 1 } }))).toBe('conflict')
    expect(rowTone(repo({ error: 'x' }))).toBe('error')
    expect(rowTone(repo({ counts: { ...zero, modified: 1 } }), 'integration')).toBe('warn')
    expect(rowTone(repo({ counts: { ...zero, modified: 1 } }), 'worktree')).toBe('normal')
    expect(rowTone(repo(), 'integration')).toBe('normal')
    const nested = { ...repo({ counts: { ...zero, conflicted: 2 } }), rel: 'backend/x' }
    expect(entryTone(entry({ subRepos: [nested] }))).toBe('conflict')
    expect(gitAttention([entry(), entry({ counts: { ...zero, conflicted: 1 } }), entry({ error: 'e' })])).toBe(2)
  })
})

describe('Git 引用', () => {
  it('会话 / 子仓库 / 远端 / 发布分支', () => {
    expect(parseGitRef(gitSessionRef('p-w'))).toEqual({ kind: 'session', session: 'p-w' })
    expect(parseGitRef(gitSessionRef('p-w', 'backend/elm'))).toEqual({ kind: 'session', session: 'p-w', rel: 'backend/elm' })
    expect(parseGitRef('git:remote')).toEqual({ kind: 'remote' })
    expect(parseGitRef('git:release')).toEqual({ kind: 'release' })
    expect(parseGitRef('git:')).toBeNull()
    expect(parseGitRef('TK-1')).toBeNull()
  })
})

describe('轮询与时间', () => {
  it('只在展开且窗口可见时轮询', () => {
    expect(shouldPollGit(true, true)).toBe(true)
    expect(shouldPollGit(false, true)).toBe(false)
    expect(shouldPollGit(true, false)).toBe(false)
  })
  it('上次 fetch 相对时间', () => {
    const now = 10 * 3_600_000
    expect(fetchedLabel(undefined, now)).toBe('从未 fetch')
    expect(fetchedLabel(now - 20_000, now)).toBe('刚刚 fetch')
    expect(fetchedLabel(now - 5 * 60_000, now)).toBe('5 分钟前 fetch')
    expect(fetchedLabel(now - 3 * 3_600_000, now)).toBe('3 小时前 fetch')
    expect(fetchedLabel(now - 49 * 3_600_000, now)).toBe('2 天前 fetch')
  })
  it('worktree 目录签名：目录变化时改变，顺序无关', () => {
    const a = cwdSignature([{ name: 'a', cwd: '/1' }, { name: 'b', cwd: '' }])
    expect(cwdSignature([{ name: 'b', cwd: '' }, { name: 'a', cwd: '/1' }])).toBe(a)
    expect(cwdSignature([{ name: 'a', cwd: '/2' }, { name: 'b', cwd: '' }])).not.toBe(a)
  })
})
