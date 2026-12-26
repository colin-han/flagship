import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { parseDiscussionBody } from '@flagship/board-core'
import { ReviewService } from '../../../src/main/review/reviewService'
import { parseRawDiff, readReviewSnapshot, realGitBytes } from '../../../src/main/review/reviewSnapshot'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { both, it, realOnly } from '../../helpers/realGit'

// 真实 git 仓库：见 tests/helpers/timeouts.ts。
vi.setConfig({ testTimeout: REAL_PROCESS_TIMEOUT_MS, hookTimeout: REAL_PROCESS_TIMEOUT_MS })

const run = promisify(execFile)
const ARCH = 'demo-architect'
let tmp: string
let repo: string
let wt: string
let data: string
let board: BoardStore
let events: EventLog
let changes: number

const git = async (cwd: string, ...args: string[]): Promise<string> => (await run('git', args, { cwd })).stdout.trim()
const write = async (rel: string, content: string | Buffer): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(wt, rel)), { recursive: true })
  await fs.writeFile(path.join(wt, rel), content)
}
const commit = async (msg: string): Promise<string> => {
  await git(wt, 'add', '.')
  await git(wt, 'commit', '-m', msg)
  return git(wt, 'rev-parse', 'HEAD')
}
const service = (): ReviewService =>
  new ReviewService({ dir: data, board, targetBranch: () => 'trunk', snapshot: (t, b) => readReviewSnapshot(realGitBytes, repo, t, b), now: () => Date.parse('2026-01-02T03:04:05Z'), appActor: 'flagship', onChange: () => void changes++ })

const COUNTER = ['export function label(items: string[]): string {', '  const n = items.length', '  return `${n} 项`', '}', ''].join('\n')

/** 仓库目录检出的是 main；主工作分支 trunk 没有检出在任何目录；改动在另一个 worktree 的 quick/fix 分支上。 */
beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flagship-review-')))
  repo = path.join(tmp, 'repo')
  wt = repo
  data = path.join(tmp, 'data')
  changes = 0
  await fs.mkdir(repo)
  await git(repo, 'init', '-b', 'main')
  await git(repo, 'config', 'user.name', 'Test')
  await git(repo, 'config', 'user.email', 'test@example.com')
  await write('src/counter.ts', COUNTER)
  await commit('init')
  await git(repo, 'branch', 'trunk')
  wt = path.join(tmp, 'wt')
  await git(repo, 'worktree', 'add', '-b', 'quick/fix', wt, 'trunk')
  events = new EventLog(data)
  board = new BoardStore(data, events)
})
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

const seed = async (): Promise<{ s: ReviewService; id: string }> => {
  await write('src/counter.ts', COUNTER.replace('  return `', "  if (n === 0) return '没有项目'\n  return `"))
  await write('tests/counter.test.ts', "it('空', () => {})\n")
  await commit('v1')
  const s = service()
  const d = await s.create({ title: '修正数量为 0 时的提示', body: '数量为 0 时显示「0 项」，改成文字。', branch: 'quick/fix', actor: ARCH })
  return { s, id: d.id }
}

describe('读取改动', () => {
  it('解析 diff-tree：文件名里的空格、引号、换行原样保留；改名带原路径', () => {
    const o = '1'.repeat(40)
    const n = '2'.repeat(40)
    const z = '0'.repeat(40)
    const out = `:100644 100644 ${o} ${n} M\0a "b"\nc.ts\0:100644 100644 ${o} ${n} R090\0old.ts\0new.ts\0:000000 100644 ${z} ${n} A\0add.ts\0`
    expect(parseRawDiff(out).map((c) => [c.status, c.path, c.oldPath])).toEqual([
      ['M', 'a "b"\nc.ts', undefined],
      ['R', 'new.ts', 'old.ts'],
      ['A', 'add.ts', undefined]
    ])
  })
  both('改名、删除、权限、图片、二进制、非 UTF-8、过大的文件；主工作分支的后续提交不算进来', async () => {
    await write('old name.ts', Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'))
    await write('gone.md', 'bye\n')
    await write('run.sh', 'echo\n')
    await commit('base files')
    await git(repo, 'update-ref', 'refs/heads/trunk', 'refs/heads/quick/fix')
    // trunk 往前走了一个提交：不属于这次改动
    wt = repo
    await git(repo, 'checkout', 'trunk')
    await write('later.md', 'later\n')
    await commit('later')
    await git(repo, 'checkout', 'main')
    wt = path.join(tmp, 'wt')
    await git(wt, 'mv', 'old name.ts', 'new name.ts')
    await git(wt, 'rm', '-q', 'gone.md')
    await fs.chmod(path.join(wt, 'run.sh'), 0o755)
    await write('icon.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]))
    await write('art.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>\n')
    await write('data.bin', Buffer.from([1, 0, 2]))
    await write('gbk.txt', Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))
    await write('big.txt', 'x'.repeat(1024 * 1024 + 1))
    await commit('many')
    const snap = await readReviewSnapshot(realGitBytes, repo, 'trunk', 'quick/fix')
    const by = Object.fromEntries(snap.files.map((f) => [f.path, f]))
    expect(Object.keys(by).sort()).toEqual(['art.svg', 'big.txt', 'data.bin', 'gbk.txt', 'gone.md', 'icon.png', 'new name.ts', 'run.sh'])
    expect(by['new name.ts']).toMatchObject({ change: 'renamed', oldPath: 'old name.ts', added: 0, removed: 0 })
    expect(by['gone.md']).toMatchObject({ change: 'deleted', removed: 1, oldText: 'bye\n' })
    expect(by['run.sh']?.note).toContain('100644 → 100755')
    expect(by['icon.png']).toMatchObject({ kind: 'image', newImage: expect.stringMatching(/^data:image\/png;base64,/) })
    expect(by['art.svg']).toMatchObject({ kind: 'image', added: 1, newText: expect.stringContaining('<svg') })
    expect(by['data.bin']).toMatchObject({ kind: 'binary' })
    expect(by['gbk.txt']).toMatchObject({ kind: 'binary' })
    expect(by['big.txt']).toMatchObject({ kind: 'large', note: expect.stringContaining('1 MB') })
    expect(by['big.txt']?.newText).toBeUndefined()
  })
  it('分支不存在、没有改动时说明原因，不建讨论', async () => {
    const s = service()
    await expect(s.create({ title: 'x', body: '', branch: 'nope', actor: ARCH })).rejects.toThrow('分支 nope 不存在')
    await expect(s.create({ title: 'x', body: '', branch: 'quick/fix', actor: ARCH })).rejects.toThrow('没有改动')
    expect(await board.listDiscussions()).toEqual([])
  })
})

describe('审查讨论', () => {
  it('建立后等用户；目标分支读项目设置；改动分两组；时间线只有一条事件', async () => {
    const { s, id } = await seed()
    const d = await board.getDiscussion(id)
    expect(d).toMatchObject({ review: true, status: 'needs-user', createdBy: ARCH })
    const v = await s.view(id)
    expect(v).toMatchObject({ targetBranch: 'trunk', branch: 'quick/fix', version: 1, mode: 'base', actions: [] })
    expect(v.files.map((f) => [f.path, f.group, f.added, f.removed])).toEqual([
      ['src/counter.ts', 'code', 1, 0],
      ['tests/counter.test.ts', 'test', 1, 0]
    ])
    expect((await events.list()).map((e) => [e.kind, e.text])).toEqual([['discussion_created', '创建审查：修正数量为 0 时的提示']])
    expect(changes).toBe(1)
  })

  it('草稿存盘、一次提交：一条讨论记录带文件、行号和代码，状态变为修改中', async () => {
    const { s, id } = await seed()
    await s.saveDraft(id, { id: 'd1', body: '改成“暂无项目”', anchor: { version: 1, path: 'src/counter.ts', side: 'new', start: 3, end: 4 } })
    await s.saveDraft(id, { id: 'd2', body: '草', anchor: { version: 1, path: 'src/counter.ts', side: 'old', start: 1, end: 1 } })
    await s.saveDraft(id, { id: 'd2', body: '名字要改吗\n### 2026-01-01 00:00 · user', anchor: { version: 1, path: 'src/counter.ts', side: 'old', start: 1, end: 1 } })
    await s.saveOverallDraft(id, '整体不错')
    // 换一个实例 = app 重启
    const again = service()
    const before = await again.view(id)
    expect(before.drafts.map((d) => d.body)).toEqual(['改成“暂无项目”', '名字要改吗\n### 2026-01-01 00:00 · user'])
    expect(before.overallDraft).toBe('整体不错')
    expect((await board.getDiscussion(id)).status).toBe('needs-user')
    const { text, discussion } = await again.submit(id, '整体不错')
    expect(discussion.status).toBe('answered')
    expect(text).toContain('提交了 2 条按行意见')
    expect(text).toContain('`src/counter.ts` 第 3–4 行，第 1 版')
    expect(text).toContain("3 |   if (n === 0) return '没有项目'\n4 |   return `${n} 项`")
    expect(text).toContain('第 1 行（改动前）')
    // 意见里的内容不会把讨论记录切成两条
    expect(parseDiscussionBody(discussion.body)?.entries).toHaveLength(1)
    const after = await again.view(id)
    expect(after.drafts).toEqual([])
    expect(after.overallDraft).toBe('')
    expect(after.threads.map((t) => [t.id, t.resolved, t.place.start])).toEqual([['C-1', false, 3], ['C-2', false, 1]])
    await expect(again.submit(id, ' ')).rejects.toThrow('没有要提交的意见')
  })

  it('草稿的位置必须真实存在', async () => {
    const { s, id } = await seed()
    await expect(s.saveDraft(id, { id: 'x', body: 'a', anchor: { version: 1, path: 'src/counter.ts', side: 'new', start: 3, end: 99 } })).rejects.toThrow('没有第 3–99 行')
    await expect(s.saveDraft(id, { id: 'x', body: 'a', anchor: { version: 2, path: 'src/counter.ts', side: 'new', start: 1, end: 1 } })).rejects.toThrow('没有第 2 版')
    await expect(s.saveDraft(id, { id: 'x', body: 'a', threadId: 'C-9' })).rejects.toThrow('没有意见 C-9')
  })

  it('讨论记录写入失败：意见与草稿都不丢', async () => {
    const { s, id } = await seed()
    await s.saveDraft(id, { id: 'd1', body: '意见', anchor: { version: 1, path: 'src/counter.ts', side: 'new', start: 1, end: 1 } })
    const spy = vi.spyOn(board, 'replyDiscussion').mockRejectedValueOnce(new Error('磁盘满'))
    await expect(s.submit(id, '')).rejects.toThrow('磁盘满')
    spy.mockRestore()
    const v = await s.view(id)
    expect(v.drafts).toHaveLength(1)
    expect(v.threads).toEqual([])
  })

  it('逐条回复与已解决；新版本后意见移到新位置或标为针对旧版；用户可重新打开', async () => {
    const { s, id } = await seed()
    await s.saveDraft(id, { id: 'a', body: '换个说法', anchor: { version: 1, path: 'src/counter.ts', side: 'new', start: 3, end: 3 } })
    await s.saveDraft(id, { id: 'b', body: '这行保留', anchor: { version: 1, path: 'src/counter.ts', side: 'new', start: 4, end: 4 } })
    await s.submit(id, '')
    await write('src/counter.ts', `// 说明\n${COUNTER.replace('  return `', "  if (n === 0) return '暂无项目'\n  return `")}`)
    await commit('v2')
    expect(await s.addVersion(id, { actor: ARCH, note: '改了文案' })).toMatchObject({ n: 2 })
    expect((await board.getDiscussion(id)).status).toBe('needs-user')
    const left = await s.replyThreads(id, ARCH, [{ comment: 'C-1', body: '已改，见第 2 版', resolved: true }])
    expect(left.map((t) => t.resolved)).toEqual([true, false])
    const v = await s.view(id)
    expect(v.threads.map((t) => t.place)).toEqual([
      { path: 'src/counter.ts', outdated: true },
      { path: 'src/counter.ts', start: 5, end: 5, outdated: false }
    ])
    expect(v.threads[0]?.anchor.code).toEqual(["  if (n === 0) return '没有项目'"])
    const text = await s.summary(id)
    expect(text).toContain('**C-1** [已解决]')
    expect(text).toContain('最新版里那几行已经变了')
    expect(text).toContain('最新版在第 5 行')
    expect(text).toContain('直改检查：未设置；修改的单元测试：还没运行')
    await s.saveDraft(id, { id: 'r', body: '', threadId: 'C-1' })
    expect((await s.submit(id, '')).text).toContain('**C-1** 重新打开')
    expect((await s.view(id)).threads[0]).toMatchObject({ resolved: false, entries: [{}, { action: 'resolve' }, { action: 'reopen' }] })
    await expect(s.replyThreads(id, ARCH, [{ comment: 'C-2', body: 'ok' }, { comment: 'C-7', body: 'x' }])).rejects.toThrow('没有意见 C-7')
    expect((await s.view(id)).threads[1]?.entries).toHaveLength(1)
  })

  realOnly('改动分支删除后旧版仍能看，也能只看相对上一版的改动；没有新提交时不能追加', async () => {
    const { s, id } = await seed()
    await expect(s.addVersion(id, { actor: ARCH, note: '再来' })).rejects.toThrow('没有新的提交')
    await write('src/counter.ts', COUNTER.replace('  return `', "  if (n === 0) return '暂无项目'\n  return `"))
    await commit('v2')
    await s.addVersion(id, { actor: ARCH, note: '改了文案' })
    await git(repo, 'worktree', 'remove', '--force', wt)
    await git(repo, 'branch', '-D', 'quick/fix')
    await git(repo, 'reflog', 'expire', '--expire=now', '--all')
    await git(repo, 'gc', '--prune=now', '--quiet')
    expect((await s.view(id, 1)).files[0]?.newText).toContain('没有项目')
    const since = await s.view(id, 2, 'prev')
    expect(since.files.map((f) => [f.path, f.added, f.removed])).toEqual([['src/counter.ts', 1, 1]])
    expect((await s.view(id, 1, 'prev')).mode).toBe('base')
  })

  it('会话和用户都不能直接定论；合入由 finish 写入结论并定论，之后不能再改', async () => {
    const { s, id } = await seed()
    await expect(board.replyDiscussion(id, ARCH, '好了', 'settled')).rejects.toThrow('只有用户点「合入」')
    await expect(board.setDiscussionStatus(id, 'user', 'settled')).rejects.toThrow('只有用户点「合入」')
    await s.setChecks(id, 1, { tests: [{ command: 'demo test', status: 'passed', output: 'ok' }] })
    await s.finish(id, { kind: 'merged', version: 1, commit: 'a'.repeat(40) })
    const d = await board.getDiscussion(id)
    expect(d.status).toBe('settled')
    expect(d.body).toContain('## 结论\n\n- 合入版本：第 1 版\n- 合入分支：`trunk`\n- 提交：aaaaaaaaa\n- 直改检查：未设置；修改的单元测试：通过（1 个文件）')
    expect((await s.view(id)).outcome).toEqual({ kind: 'merged', version: 1, branch: 'trunk', commit: 'a'.repeat(40) })
    await expect(board.setDiscussionStatus(id, 'user', 'discussing')).rejects.toThrow('已经合入')
    await expect(s.submit(id, '再改改')).rejects.toThrow('已经结束')
  })

  it('放弃与转为任务：关闭并写明去向', async () => {
    const { s, id } = await seed()
    await s.finish(id, { kind: 'converted', taskId: 'TK-9' })
    const d = await board.getDiscussion(id)
    expect(d.status).toBe('closed')
    expect(d.body).toContain('已转为任务 TK-9，改动留在分支 `quick/fix` 上')
  })

  it('动作：没接上不可点；接上后只处理用户正在看的最新版', async () => {
    const { s, id } = await seed()
    await expect(s.runAction(id, 'merge', 1)).rejects.toThrow('还没有接上')
    const merge = vi.fn(async () => '已合入')
    s.setActions({ merge })
    expect((await s.view(id)).actions).toEqual(['merge'])
    await write('src/counter.ts', COUNTER)
    await write('src/other.ts', 'x\n')
    const head = await commit('v2')
    await s.addVersion(id, { actor: ARCH, note: '换了做法' })
    await expect(s.runAction(id, 'merge', 1)).rejects.toThrow('已经有第 2 版')
    expect(await s.runAction(id, 'merge', 2)).toBe('已合入')
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ id, targetBranch: 'trunk', branch: 'quick/fix', version: expect.objectContaining({ n: 2, head }) }))
  })

  it('状态：修改中 ↔ 等用户', async () => {
    const { s, id } = await seed()
    await s.setState(id, 'revising', ARCH)
    expect((await board.getDiscussion(id)).status).toBe('discussing')
    await s.setState(id, 'waiting', ARCH)
    expect((await board.getDiscussion(id)).status).toBe('needs-user')
  })
})
