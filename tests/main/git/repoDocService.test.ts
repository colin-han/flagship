import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { MIGRATION_COMMIT_MESSAGE, migrateArtifacts } from '../../../src/main/discussionRepo/artifactMigration'
import { RepoDocService } from '../../../src/main/discussionRepo/repoDocService'
import { ensureWorktree } from '../../../src/main/git/gitService'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { parseDiscussionBody } from '@flagship/board-core'
import { repoBindingState, repoDocTitle } from '../../../src/shared/discussionRepo'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { makeRepo } from './artifactRepo'
import { MAIN_README, makeSplitRepo } from './splitRepo'
import { both, it } from '../../helpers/realGit'

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

const ARCH = 'p-architect'

async function setup(artifactDir?: string) {
  const r = await makeRepo()
  roots.push(r.root)
  await mkdir(r.dataDir, { recursive: true })
  const board = new BoardStore(r.dataDir, new EventLog(r.dataDir))
  let now = Date.parse('2026-12-03T08:00:00.000Z')
  let changes = 0
  const timers: Array<() => void> = []
  const logs: string[] = []
  // 等锁用注入的时钟：sleep 不真等，只把时钟往前拨
  const git = { git: realGit(), sleep: async (ms: number) => void (now += ms), now: () => now }
  const svc = new RepoDocService({
    cfg: () => ({ repoPath: r.repo, mainBranch: 'develop' }),
    board,
    git,
    now: () => now,
    setTimer: (fn) => timers.push(fn),
    clearTimer: () => undefined,
    onChange: () => void changes++,
    log: (m) => logs.push(m)
  })
  board.beforeSettle = (id) => svc.commitDraft(id)
  /** 写文件并提交到主工作分支（模拟 worker 的任务合并 / 人直接改） */
  const commit = async (files: Record<string, string>, message = 'edit'): Promise<string> => {
    for (const [rel, content] of Object.entries(files)) await r.put(rel, content)
    r.git('add', '-A')
    r.git('commit', '-q', '-m', message)
    return r.git('rev-parse', '--short', 'HEAD').trim()
  }
  const topicOf = async (id: string): Promise<string> => parseDiscussionBody((await board.getDiscussion(id)).body)?.question ?? ''
  const subjects = (): string[] => r.git('log', '--format=%s').trim().split('\n')
  const newDiscussion = async (title: string, body = ''): Promise<string> => (await board.createDiscussion({ title, body, needsUser: false, createdBy: ARCH })).id
  const migrate = () => migrateArtifacts({ cfg: () => ({ repoPath: r.repo, mainBranch: 'develop', artifactDir }), dataDir: r.dataDir, board, repoDocs: svc, git, architect: () => ARCH, now: () => now, log: (m) => logs.push(m) })
  return { ...r, board, svc, commit, topicOf, subjects, newDiscussion, migrate, timers, logs, changesOf: () => changes, advance: (ms: number) => void (now += ms) }
}

const T = REAL_PROCESS_TIMEOUT_MS

describe('讨论绑定仓库文件（D-74，TK-390）', () => {
  it(
    '绑定已有的 md：主题就是文件内容；文件被别的提交修改后主题随之变化，并多出一个带提交号的版本',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/plan.md': '# 计划\n\n第一版\n' })
      const id = await t.newDiscussion('计划')
      const r = await t.svc.bind(id, 'docs/plan.md', ARCH)
      expect(r.text).toContain('主题显示文件内容')
      expect(await t.topicOf(id)).toBe('# 计划\n\n第一版')
      let d = await t.board.getDiscussion(id)
      expect(repoBindingState(d)).toEqual({ path: 'docs/plan.md', draft: false, fileChanged: false, missing: false })
      expect(d.topicSource?.kind).toBe('repo')
      const v1 = d.questionVersion ?? 1
      const logBefore = parseDiscussionBody(d.body)?.entries.length

      const sha = await t.commit({ 'docs/plan.md': '# 计划\n\n第二版\n' }, 'worker 改文档')
      expect(await t.svc.sync()).toBe(1)
      d = await t.board.getDiscussion(id)
      expect(await t.topicOf(id)).toBe('# 计划\n\n第二版')
      expect(d.questionVersion).toBe(v1 + 1)
      expect(d.topicSource).toEqual({ kind: 'repo', commit: sha })
      // 不发通知：不追加留言、状态不变
      expect(parseDiscussionBody(d.body)?.entries.length).toBe(logBefore)
      expect(d.status).toBe('discussing')
      // 没有变化时再检查不产生新版本
      expect(await t.svc.sync()).toBe(0)
      expect((await t.board.getDiscussion(id)).questionVersion).toBe(v1 + 1)
      // 被替换的旧版本留在历史里，带来源
      const hist = await t.board.questionHistory(id)
      expect(hist.at(-1)).toMatchObject({ question: '# 计划\n\n第一版', source: { kind: 'repo' } })
    },
    T
  )

  it(
    '已定论的讨论同样跟随文件；状态不变',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/a.md': '# A\n旧' })
      const id = await t.newDiscussion('A')
      await t.svc.bind(id, 'docs/a.md', ARCH)
      await t.board.replyDiscussion(id, ARCH, '定了', 'settled')
      await t.commit({ 'docs/a.md': '# A\n新' })
      await t.svc.sync()
      expect(await t.topicOf(id)).toBe('# A\n新')
      expect((await t.board.getDiscussion(id)).status).toBe('settled')
    },
    T
  )

  both(
    '更新主题只存本机（草稿，仓库没有新提交）；定论后主工作分支恰好多一个 docs(discussion) 提交，文件内容等于主题',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/plan.md': '# 计划\n旧' })
      const id = await t.newDiscussion('方案 讨论')
      await t.svc.bind(id, 'docs/plan.md', ARCH)
      const before = t.subjects()
      const u = await t.svc.updateTopic(id, ARCH, { format: 'md', content: '# 计划\n\n新方案' }, '按用户意见改')
      expect(u).toMatchObject({ draft: true, reopened: false })
      expect(t.subjects()).toEqual(before)
      expect(await readFile(join(t.repo, 'docs/plan.md'), 'utf8')).toBe('# 计划\n旧')
      let d = await t.board.getDiscussion(id)
      expect(repoBindingState(d)).toMatchObject({ draft: true, fileChanged: false })
      expect(d.topicSource).toEqual({ kind: 'draft' })
      // 草稿期间再检查：主题不被文件覆盖
      await t.svc.sync()
      expect(await t.topicOf(id)).toBe('# 计划\n\n新方案')

      d = await t.board.replyDiscussion(id, ARCH, '定论', 'settled')
      expect(d.status).toBe('settled')
      expect(t.subjects()).toEqual([`docs(discussion): ${id} 方案 讨论`, ...before])
      expect(t.git('show', '--name-only', '--format=', 'HEAD').trim()).toBe('docs/plan.md')
      expect(await readFile(join(t.repo, 'docs/plan.md'), 'utf8')).toBe('# 计划\n\n新方案\n')
      expect(t.git('status', '--porcelain')).toBe('')
      d = await t.board.getDiscussion(id)
      expect(repoBindingState(d)).toEqual({ path: 'docs/plan.md', draft: false, fileChanged: false, missing: false })
      expect(d.topicSource?.kind).toBe('committed')
      // 入库后检查：文件就是主题，不再多出版本
      const v = d.questionVersion
      expect(await t.svc.sync()).toBe(0)
      expect((await t.board.getDiscussion(id)).questionVersion).toBe(v)
      // 没有草稿的讨论再次定论不提交
      await t.board.replyDiscussion(id, ARCH, '补充一句', 'settled')
      expect(t.subjects()).toHaveLength(before.length + 1)
    },
    T
  )

  both(
    '草稿期间文件被别的提交修改：定论失败、文件不被覆盖、状态不变；合并后重新定论成功',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/plan.md': '# 计划\n旧' })
      const id = await t.newDiscussion('计划')
      await t.svc.bind(id, 'docs/plan.md', ARCH)
      await t.svc.updateTopic(id, ARCH, { format: 'md', content: '# 计划\n我的草稿' }, '起草')
      const sha = await t.commit({ 'docs/plan.md': '# 计划\n别人的修改' }, 'worker 改了文档')
      const before = t.subjects()
      const err = await t.board.replyDiscussion(id, ARCH, '定论', 'settled').then(
        () => undefined,
        (e: unknown) => (e as Error).message
      )
      expect(err).toContain('定论失败')
      expect(err).toContain(`提交 ${sha}`)
      expect(err).toContain('discussion_update_topic')
      expect(await readFile(join(t.repo, 'docs/plan.md'), 'utf8')).toBe('# 计划\n别人的修改')
      expect(t.subjects()).toEqual(before)
      let d = await t.board.getDiscussion(id)
      expect(d.status).toBe('discussing')
      // 回复也没有写入；草稿保留并标出文件已有更新
      expect(d.body).not.toContain('定论')
      expect(repoBindingState(d)).toMatchObject({ draft: true, fileChanged: true })
      expect(await t.topicOf(id)).toBe('# 计划\n我的草稿')
      // 用户在界面上定论同样被拦下
      await expect(t.board.setDiscussionStatus(id, 'user', 'settled')).rejects.toThrow('定论失败')

      // agent 把两边合到一起后重新更新主题，再定论
      await t.svc.updateTopic(id, ARCH, { format: 'md', content: '# 计划\n别人的修改\n我的草稿' }, '合并仓库里的修改')
      d = await t.board.replyDiscussion(id, ARCH, '定论', 'settled')
      expect(d.status).toBe('settled')
      expect(await readFile(join(t.repo, 'docs/plan.md'), 'utf8')).toBe('# 计划\n别人的修改\n我的草稿\n')
      expect(t.subjects()[0]).toBe(`docs(discussion): ${id} 计划`)
    },
    T
  )

  it(
    '冲突后草稿已经包含文件里的修改：内容不变地再更新一次即可确认合并',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/a.md': '旧' })
      const id = await t.newDiscussion('A')
      await t.svc.bind(id, 'docs/a.md', ARCH)
      await t.svc.updateTopic(id, ARCH, { format: 'md', content: '合并后的内容' }, '起草')
      await t.commit({ 'docs/a.md': '别人改的' })
      await expect(t.board.replyDiscussion(id, ARCH, '定论', 'settled')).rejects.toThrow('定论失败')
      const v = (await t.board.getDiscussion(id)).questionVersion
      await t.svc.updateTopic(id, ARCH, { format: 'md', content: '合并后的内容' }, '已包含仓库里的修改')
      expect((await t.board.getDiscussion(id)).questionVersion).toBe(v)
      await t.board.replyDiscussion(id, ARCH, '定论', 'settled')
      expect(await readFile(join(t.repo, 'docs/a.md'), 'utf8')).toBe('合并后的内容\n')
      // 没有冲突时，相同内容的更新仍然被拒绝
      await t.svc.updateTopic(id, ARCH, { format: 'md', content: '再改' }, '重新打开')
      await expect(t.svc.updateTopic(id, ARCH, { format: 'md', content: '再改' }, '重复')).rejects.toThrow('没有修改')
    },
    T
  )

  it(
    '集成目录里该文件有未提交的改动：定论失败且不覆盖',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/a.md': '旧' })
      const id = await t.newDiscussion('A')
      await t.svc.bind(id, 'docs/a.md', ARCH)
      await t.svc.updateTopic(id, ARCH, { format: 'md', content: '草稿' }, '起草')
      await t.put('docs/a.md', '手改但没提交')
      await expect(t.board.replyDiscussion(id, ARCH, '定论', 'settled')).rejects.toThrow('未提交的改动')
      expect(await readFile(join(t.repo, 'docs/a.md'), 'utf8')).toBe('手改但没提交')
      expect((await t.board.getDiscussion(id)).repoDraft).toBe(true)
    },
    T
  )

  it(
    '同一文件绑定第二个讨论被拒绝并指出已有的 D-n；路径规则与符号链接',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/a.md': '# A' })
      const a = await t.newDiscussion('第一个')
      const b = await t.newDiscussion('第二个')
      await t.svc.bind(a, 'docs/a.md', ARCH)
      await expect(t.svc.bind(b, './docs/a.md', ARCH)).rejects.toThrow(`已绑定讨论 ${a}`)
      await expect(t.svc.bind(b, 'docs/A.md', ARCH)).rejects.toThrow(`已绑定讨论 ${a}`)
      await expect(t.svc.bind(b, '../x.md', ARCH)).rejects.toThrow('..')
      await expect(t.svc.bind(b, 'docs/a.png', ARCH)).rejects.toThrow('图片不能绑定讨论')
      await expect(t.svc.bind(a, 'docs/a.md', ARCH)).rejects.toThrow('已经绑定')
      // 指向仓库外的符号链接
      await symlink(t.root, join(t.repo, 'out'))
      await expect(t.svc.bind(b, 'out/x.md', ARCH)).rejects.toThrow('仓库之外')
      expect((await t.board.getDiscussion(b)).repoPath).toBeUndefined()
    },
    T
  )

  it(
    '绑定的另外两种情况：文件存在且讨论已有主题 → 草稿；文件不存在 → 草稿，定论时新建文件',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/a.md': '# 文件里的' })
      const a = await t.newDiscussion('A', '讨论里已有的主题')
      const r = await t.svc.bind(a, 'docs/a.md', ARCH)
      expect(r.text).toContain('成为草稿')
      expect(await t.topicOf(a)).toBe('讨论里已有的主题')
      expect(repoBindingState(await t.board.getDiscussion(a))).toMatchObject({ draft: true, fileChanged: false, missing: false })
      // 主题与文件内容相同：直接跟随，没有草稿
      const same = await t.newDiscussion('Same', '# 文件里的')
      await t.commit({ 'docs/same.md': '# 文件里的\n' })
      await t.svc.bind(same, 'docs/same.md', ARCH)
      expect((await t.board.getDiscussion(same)).repoDraft).toBeUndefined()
      // 格式不符
      await t.commit({ 'docs/p.html': '<title>p</title>' })
      const h = await t.newDiscussion('H', 'md 主题')
      await expect(t.svc.bind(h, 'docs/p.html', ARCH)).rejects.toThrow('格式')

      const b = await t.newDiscussion('新文档', '# 新文档\n起草中')
      const r2 = await t.svc.bind(b, 'docs/new/b.md', ARCH)
      expect(r2.text).toContain('文件还不存在')
      expect(repoBindingState(await t.board.getDiscussion(b))).toMatchObject({ draft: true, fileChanged: false, missing: false })
      await t.board.replyDiscussion(b, ARCH, '定论', 'settled')
      expect(await readFile(join(t.repo, 'docs/new/b.md'), 'utf8')).toBe('# 新文档\n起草中\n')
      expect(t.subjects()[0]).toBe(`docs(discussion): ${b} 新文档`)
      expect(t.git('status', '--porcelain')).toBe('')
      // 已定论的讨论绑定产生草稿时重新打开
      const c = await t.newDiscussion('已定论', '结论')
      await t.board.setDiscussionStatus(c, ARCH, 'settled')
      await t.svc.bind(c, 'docs/c.md', ARCH)
      expect((await t.board.getDiscussion(c)).status).toBe('discussing')
    },
    T
  )

  it(
    '已定论的讨论更新主题会重新打开；用户回复已定论的绑定讨论 → 已回答；放弃草稿回到文件',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/a.md': '# A\n文件' })
      const id = await t.newDiscussion('A')
      await t.svc.bind(id, 'docs/a.md', ARCH)
      await t.board.setDiscussionStatus(id, ARCH, 'settled')
      const d = await t.board.replyDiscussion(id, 'user', '还有一点意见', undefined, { answerIfNeedsUser: true })
      expect(d.status).toBe('answered')
      await t.board.setDiscussionStatus(id, ARCH, 'settled')
      const u = await t.svc.updateTopic(id, ARCH, { format: 'md', content: '# A\n草稿' }, '按意见改')
      expect(u.reopened).toBe(true)
      expect(u.discussion.status).toBe('discussing')
      await expect(t.svc.updateTopic(id, ARCH, { format: 'html', files: [{ path: 'index.html', content: '<p>x</p>' }] }, '换格式')).rejects.toThrow('必须用 md 格式')

      const back = await t.svc.discardDraft(id, ARCH)
      expect(await t.topicOf(id)).toBe('# A\n文件')
      expect(repoBindingState(back)).toMatchObject({ draft: false })
      await expect(t.svc.discardDraft(id, ARCH)).rejects.toThrow('没有草稿')
      // 没绑定的讨论更新主题照旧
      const plain = await t.newDiscussion('普通', '旧')
      expect(await t.svc.updateTopic(plain, ARCH, { format: 'md', content: '新' }, '改')).toMatchObject({ draft: false })
      // 文件不存在的草稿没有可回到的版本
      const n = await t.newDiscussion('N', '内容')
      await t.svc.bind(n, 'docs/n.md', ARCH)
      await expect(t.svc.discardDraft(n, ARCH)).rejects.toThrow('不存在')
    },
    T
  )

  both(
    '改路径：git mv 并立即提交，草稿不受影响；新路径已有文件则拒绝；解除绑定后不再同步',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/a.md': '# A\n内容', 'docs/taken.md': '占用' })
      const id = await t.newDiscussion('A')
      await t.svc.bind(id, 'docs/a.md', ARCH)
      await t.svc.updateTopic(id, ARCH, { format: 'md', content: '# A\n草稿' }, '起草')
      await expect(t.svc.bind(id, 'docs/taken.md', ARCH)).rejects.toThrow('已有文件')
      const r = await t.svc.bind(id, 'specs/a2.md', ARCH)
      expect(r.text).toContain('移动到 specs/a2.md')
      expect(t.subjects()[0]).toBe(`docs(discussion): ${id} 移动到 specs/a2.md`)
      expect(t.git('show', '--name-status', '--format=', '-M', 'HEAD').trim()).toBe('R100\tdocs/a.md\tspecs/a2.md')
      expect(t.git('status', '--porcelain')).toBe('')
      let d = await t.board.getDiscussion(id)
      expect(repoBindingState(d)).toEqual({ path: 'specs/a2.md', draft: true, fileChanged: false, missing: false })
      expect(await t.topicOf(id)).toBe('# A\n草稿')
      await t.board.replyDiscussion(id, ARCH, '定论', 'settled')
      expect(await readFile(join(t.repo, 'specs/a2.md'), 'utf8')).toBe('# A\n草稿\n')

      const u = await t.svc.bind(id, null, ARCH)
      expect(u.text).toContain('已解除')
      d = await t.board.getDiscussion(id)
      expect(d.repoPath).toBeUndefined()
      expect(repoBindingState(d)).toBeUndefined()
      await t.commit({ 'specs/a2.md': '之后的修改' })
      await t.svc.sync()
      expect(await t.topicOf(id)).toBe('# A\n草稿')
      expect((await stat(join(t.repo, 'specs/a2.md'))).isFile()).toBe(true)
      await expect(t.svc.bind(id, null, ARCH)).rejects.toThrow('没有绑定')
    },
    T
  )

  it(
    '文件被删除或移走：标出「文件已不在」，主题保留最后一版；可以改绑到新位置',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/a.md': '# A\n最后一版' })
      const id = await t.newDiscussion('A')
      await t.svc.bind(id, 'docs/a.md', ARCH)
      t.git('mv', 'docs/a.md', 'docs/moved.md')
      t.git('commit', '-q', '-m', '别人移走了')
      await t.svc.sync()
      let d = await t.board.getDiscussion(id)
      expect(repoBindingState(d)).toMatchObject({ missing: true, draft: false })
      expect(await t.topicOf(id)).toBe('# A\n最后一版')
      const before = t.subjects()
      await t.svc.bind(id, 'docs/moved.md', ARCH)
      expect(t.subjects()).toEqual(before)
      d = await t.board.getDiscussion(id)
      expect(repoBindingState(d)).toEqual({ path: 'docs/moved.md', draft: false, fileChanged: false, missing: false })
    },
    T
  )

  it(
    '带资源的 html（专用文件夹）：资源一起镜像；定论时写回文件夹并删除不再属于主题的旧资源；整个文件夹一起改路径',
    async () => {
      const t = await setup()
      await t.commit({ 'slides/intro/intro.slide.html': '<title>介绍</title><img src="img/a.png">', 'slides/intro/img/a.png': 'PNG-A', 'slides/intro/old.css': 'p{}' })
      const id = await t.newDiscussion('介绍')
      await t.svc.bind(id, 'slides/intro/intro.slide.html', ARCH)
      let d = await t.board.getDiscussion(id)
      expect(d.topicFormat).toBe('html')
      expect(d.repoSeen).toMatch(/^d:/)
      const dir = t.board.topicDir(id)
      expect(await readFile(join(dir, 'index.slide.html'), 'utf8')).toContain('<title>介绍</title>')
      expect(await readFile(join(dir, 'img/a.png'), 'utf8')).toBe('PNG-A')
      // 资源变化也算文件变化
      await t.commit({ 'slides/intro/img/a.png': 'PNG-A2' })
      expect(await t.svc.sync()).toBe(1)
      expect(await readFile(join(t.board.topicDir(id), 'img/a.png'), 'utf8')).toBe('PNG-A2')

      await t.svc.updateTopic(id, ARCH, { format: 'html', files: [{ path: 'index.slide.html', content: '<title>介绍 v2</title>' }, { path: 'img/b.svg', content: '<svg/>' }] }, '重做')
      await t.board.replyDiscussion(id, ARCH, '定论', 'settled')
      expect(t.git('ls-files', 'slides').trim().split('\n')).toEqual(['slides/intro/img/b.svg', 'slides/intro/intro.slide.html'])
      expect(await readFile(join(t.repo, 'slides/intro/intro.slide.html'), 'utf8')).toBe('<title>介绍 v2</title>')
      expect(t.git('status', '--porcelain')).toBe('')
      d = await t.board.getDiscussion(id)
      expect(repoBindingState(d)).toMatchObject({ draft: false, fileChanged: false, missing: false })
      expect(await t.svc.sync()).toBe(0)

      await t.svc.bind(id, 'decks/flagship/intro.slide.html', ARCH)
      expect(t.git('ls-files', 'decks', 'slides').trim().split('\n')).toEqual(['decks/flagship/img/b.svg', 'decks/flagship/intro.slide.html'])
      expect(repoBindingState(await t.board.getDiscussion(id))).toMatchObject({ path: 'decks/flagship/intro.slide.html', missing: false })
    },
    T
  )

  it(
    '不是专用文件夹的 html 只能绑定单个文件：主题带资源时定论失败并说明原因',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/a.html': '<title>A</title>', 'docs/b.md': '# 另一个文档' })
      const id = await t.newDiscussion('A')
      await t.svc.bind(id, 'docs/a.html', ARCH)
      expect((await t.board.getDiscussion(id)).repoSeen).not.toMatch(/^d:/)
      await t.svc.updateTopic(id, ARCH, { format: 'html', files: [{ path: 'index.html', content: '<title>A2</title>' }, { path: 'x.css', content: 'p{}' }] }, '加样式')
      await expect(t.board.replyDiscussion(id, ARCH, '定论', 'settled')).rejects.toThrow('专用文件夹')
      expect(await readFile(join(t.repo, 'docs/a.html'), 'utf8')).toBe('<title>A</title>')
      await t.svc.updateTopic(id, ARCH, { format: 'html', files: [{ path: 'index.html', content: '<title>A2</title>' }] }, '去掉资源')
      await t.board.replyDiscussion(id, ARCH, '定论', 'settled')
      expect(await readFile(join(t.repo, 'docs/a.html'), 'utf8')).toBe('<title>A2</title>')
      expect((await readFile(join(t.repo, 'docs/b.md'), 'utf8'))).toBe('# 另一个文档')
    },
    T
  )

  it(
    '集成目录暂时读不了（文件有未提交改动）时不镜像，条件恢复后轮询补上；主工作分支引用变化触发检查',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/a.md': 'v1' })
      const id = await t.newDiscussion('A')
      await t.svc.bind(id, 'docs/a.md', ARCH)
      expect(await t.svc.tick()).toBe(false) // 第一次只记下引用签名
      await t.commit({ 'docs/a.md': 'v2' })
      await t.put('docs/a.md', '未提交的手改')
      expect(await t.svc.tick()).toBe(true)
      expect(await t.topicOf(id)).toBe('v1')
      expect(t.logs.join('\n')).toContain('未提交的改动')
      t.git('checkout', '--', 'docs/a.md')
      expect(await t.svc.tick()).toBe(false) // 还没到重试时间
      t.advance(31_000)
      expect(await t.svc.tick()).toBe(true)
      expect(await t.topicOf(id)).toBe('v2')
    },
    T
  )

  it(
    '@ 文件：已绑定 → 返回原讨论；未绑定 → 新建并绑定（标题取文档标题，用户的话是第一条评论，订阅 architect）；文件不存在 → 空主题草稿',
    async () => {
      const t = await setup()
      await t.commit({ 'docs/plan.md': '# 发布计划\n正文', 'docs/other.html': '<title>页面</title>', 'img/logo.png': 'x', 'docs/plan.discussion.json': '{}' })
      const r1 = await t.svc.openForFile('docs/plan.md', '风险一节再展开一些', ARCH)
      expect(r1).toMatchObject({ created: true, fileExists: true })
      const d1 = r1.discussion
      expect(d1).toMatchObject({ title: '发布计划', status: 'discussing', subscribers: [ARCH], repoPath: 'docs/plan.md', createdBy: 'user' })
      expect(parseDiscussionBody(d1.body)).toMatchObject({ question: '# 发布计划\n正文', entries: [{ author: 'user', body: '风险一节再展开一些' }] })
      expect(d1.repoDraft).toBeUndefined()

      const r2 = await t.svc.openForFile('./docs/plan.md', '再问一句', ARCH)
      expect(r2).toMatchObject({ created: false })
      expect(r2.discussion.id).toBe(d1.id)

      const r3 = await t.svc.openForFile('docs/new-doc.md', '帮我起草一份', ARCH)
      expect(r3).toMatchObject({ created: true, fileExists: false })
      expect(r3.discussion).toMatchObject({ title: 'new-doc', repoPath: 'docs/new-doc.md', repoDraft: true })
      expect(parseDiscussionBody(r3.discussion.body)?.question).toBe('')
      await expect(t.svc.openForFile('img/logo.png', 'x', ARCH)).rejects.toThrow('图片不能绑定讨论')
      await expect(t.svc.openForFile('docs/plan.discussion.json', 'x', ARCH)).rejects.toThrow('不能绑定')
      expect(await t.board.listDiscussions()).toHaveLength(2) // 被拒绝的两次没有留下讨论
      // 文件在集成目录里但还没提交：标题取文档标题，按草稿处理；定论不覆盖它；提交后放弃草稿即回到文件
      await t.put('docs/wip.md', '# 还没提交的文档\n正文')
      const r4 = await t.svc.openForFile('docs/wip.md', '看看这份', ARCH)
      expect(r4).toMatchObject({ created: true, fileExists: false, uncommitted: true })
      expect(r4.discussion).toMatchObject({ title: '还没提交的文档', repoDraft: true })
      await expect(t.board.replyDiscussion(r4.discussion.id, ARCH, '定论', 'settled')).rejects.toThrow('未提交的改动')
      expect(await readFile(join(t.repo, 'docs/wip.md'), 'utf8')).toBe('# 还没提交的文档\n正文')
      await t.commit({})
      await t.svc.discardDraft(r4.discussion.id, ARCH)
      expect(await t.topicOf(r4.discussion.id)).toBe('# 还没提交的文档\n正文')

      // 文件索引与补全
      // 索引：全部被跟踪、可以绑定的文件（图片与 .discussion.json 不在内）
      expect(await t.svc.files()).toEqual(['README.md', 'docs/other.html', 'docs/plan.md', 'docs/wip.md'])
      const s = await t.svc.searchFiles('plan')
      expect(s.files).toEqual([{ path: 'docs/plan.md', kind: 'md', discussion: { id: d1.id, status: 'discussing', title: '发布计划' } }])
      expect(s.create).toBeUndefined()
      expect((await t.svc.searchFiles('docs/brand-new.md')).create).toBe('docs/brand-new.md')
      expect((await t.svc.searchFiles('docs/plan.md')).create).toBeUndefined()
      expect((await t.svc.searchFiles('docs/new-doc.md')).create).toBeUndefined() // 已有讨论绑定这个路径
      expect((await t.svc.searchFiles('')).files.map((f) => f.path)).toEqual(['README.md', 'docs/wip.md', 'docs/plan.md', 'docs/other.html'])
      // 合并后索引刷新
      await t.commit({ 'docs/added.md': '# 新增' })
      await t.svc.sync()
      expect(await t.svc.files()).toContain('docs/added.md')
    },
    T
  )
})

describe('文本文件绑定讨论（D-7 / TK-36）', () => {
  /** 用字节写文件并提交（含不可见字符的文件不能用 put 的字符串参数区分） */
  const commitBytes = async (t: Awaited<ReturnType<typeof setup>>, files: Record<string, Buffer>, message = 'edit'): Promise<string> => {
    for (const [rel, data] of Object.entries(files)) {
      await mkdir(dirname(join(t.repo, rel)), { recursive: true })
      await writeFile(join(t.repo, rel), data)
    }
    t.git('add', '-A')
    t.git('commit', '-q', '-m', message)
    return t.git('rev-parse', '--short', 'HEAD').trim()
  }
  const textOf = (t: Awaited<ReturnType<typeof setup>>, id: string, version?: number): Promise<string | undefined> => t.board.textTopic(id, version)
  const fileBytes = (t: Awaited<ReturnType<typeof setup>>, rel: string): Promise<Buffer> => readFile(join(t.repo, rel))

  it(
    '绑定已有的文本文件：主题是原文（一字不改）并跟随文件；改主题成草稿；定论原样写回并提交 chore(discussion)，不要求结论段',
    async () => {
      const t = await setup()
      const settled: Array<{ id: string; reply: string }> = []
      t.board.afterSettle = async (d, _actor, reply) => void settled.push({ id: d.id, reply })
      // 首尾空白、CRLF、单独一行的「讨论记录」标题、未闭合代码块、没有末尾换行
      const raw = Buffer.concat([Buffer.from('\nexport const a = 1\r\n## 讨论记录\n```ts\r\nconst b = 2\r\n'), Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('中文\t')])
      await commitBytes(t, { 'src/main/index.ts': raw })
      const id = await t.newDiscussion('index')
      const r = await t.svc.bind(id, 'src/main/index.ts', ARCH)
      expect(r.text).toContain('主题显示文件内容')
      let d = await t.board.getDiscussion(id)
      expect(d).toMatchObject({ topicFormat: 'text', repoPath: 'src/main/index.ts', topicSource: { kind: 'repo' } })
      expect(d.repoDraft).toBeUndefined()
      expect(await textOf(t, id)).toBe(raw.toString('utf8')) // 原样，连 BOM 都在
      // 讨论正文的主题位置是自动摘要；原文里的「## 讨论记录」没有混进正文
      expect(await t.topicOf(id)).toBe('【文本主题】文本文件主题 · 6 行')
      expect(d.body).toContain('## 讨论记录')
      expect(repoBindingState(d)).toEqual({ path: 'src/main/index.ts', draft: false, fileChanged: false, missing: false })
      // 仓库版本：原文（与预览一致）
      expect(await t.svc.repoVersion(id)).toEqual({ kind: 'text', content: raw.toString('utf8') })

      // 文件被别的提交修改：主题跟着变，多一个带提交号的版本
      const v1 = d.questionVersion ?? 1
      const sha = await t.commit({ 'src/main/index.ts': 'export const a = 2\n' }, 'worker 改代码')
      expect(await t.svc.sync()).toBe(1)
      d = await t.board.getDiscussion(id)
      expect(await textOf(t, id)).toBe('export const a = 2\n')
      expect(d.questionVersion).toBe(v1 + 1)
      expect(d.topicSource).toEqual({ kind: 'repo', commit: sha })
      expect(await textOf(t, id, v1)).toBe(raw.toString('utf8')) // 旧版本读得到
      expect((await t.board.questionHistory(id)).at(-1)).toMatchObject({ version: v1, format: 'text', question: '【文本主题】文本文件主题 · 6 行' })

      // 改主题：只存本机（草稿），仓库没有新提交
      const before = t.subjects()
      const u = await t.svc.updateTopic(id, ARCH, { format: 'text', content: 'export const a = 2\nexport const b = 3' }, '加一个导出')
      expect(u).toMatchObject({ draft: true, reopened: false })
      expect(t.subjects()).toEqual(before)
      expect(await fileBytes(t, 'src/main/index.ts')).toEqual(Buffer.from('export const a = 2\n'))
      d = await t.board.getDiscussion(id)
      expect(repoBindingState(d)).toMatchObject({ draft: true, fileChanged: false })
      expect(d.topicSource).toEqual({ kind: 'draft' })
      // 格式必须与文件一致
      await expect(t.svc.updateTopic(id, ARCH, { format: 'md', content: '# 不是 text' }, '格式不对')).rejects.toThrow('必须用 text 格式')

      // 定论：不要求结论段（结论就是定论那条回复）；原文原样写回（不追加换行），主工作分支恰好多一个 chore(discussion) 提交
      d = await t.board.replyDiscussion(id, ARCH, '结论：保留 b 的导出', 'settled')
      expect(d.status).toBe('settled')
      expect(settled).toEqual([{ id, reply: '结论：保留 b 的导出' }])
      expect(t.subjects()).toEqual([`chore(discussion): ${id} index`, ...before])
      expect(t.git('show', '--name-only', '--format=', 'HEAD').trim()).toBe('src/main/index.ts')
      expect(await fileBytes(t, 'src/main/index.ts')).toEqual(Buffer.from('export const a = 2\nexport const b = 3'))
      expect(t.git('status', '--porcelain')).toBe('')
      d = await t.board.getDiscussion(id)
      expect(d.repoDraft).toBeUndefined()
      expect(d.topicSource?.kind).toBe('committed')
      // 入库后文件就是主题，不再多出版本
      expect(await t.svc.sync()).toBe(0)
    },
    T
  )

  it(
    '草稿期间文件被别的提交修改：定论失败、不覆盖；按原文比较合并后重新定论成功',
    async () => {
      const t = await setup()
      await t.commit({ 'package.json': '{\n  "name": "demo"\n}\n' })
      const id = await t.newDiscussion('package')
      await t.svc.bind(id, 'package.json', ARCH)
      await t.svc.updateTopic(id, ARCH, { format: 'text', content: '{\n  "name": "demo",\n  "private": true\n}\n' }, '设为私有')
      const sha = await t.commit({ 'package.json': '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n' }, 'worker 升版本')
      const subjects = t.subjects()
      const err = await t.board.replyDiscussion(id, ARCH, '定论', 'settled').then(
        () => undefined,
        (e: unknown) => (e as Error).message
      )
      expect(err).toContain('定论失败')
      expect(err).toContain(`提交 ${sha}`)
      expect(await readFile(join(t.repo, 'package.json'), 'utf8')).toBe('{\n  "name": "demo",\n  "version": "1.0.0"\n}\n')
      expect(t.subjects()).toEqual(subjects)
      expect(repoBindingState(await t.board.getDiscussion(id))).toMatchObject({ draft: true, fileChanged: true })
      // 把两边合到一起：产生新版本，比较基准改为文件当前版本
      const v = (await t.board.getDiscussion(id)).questionVersion ?? 1
      const merged = '{\n  "name": "demo",\n  "version": "1.0.0",\n  "private": true\n}\n'
      await t.svc.updateTopic(id, ARCH, { format: 'text', content: merged }, '合并')
      let d = await t.board.getDiscussion(id)
      expect(d.questionVersion).toBe(v + 1)
      expect(d.repoConflict).toBeUndefined()
      // 定论前文件又被改了：再次冲突；这次草稿已经包含了文件里的修改——内容不变地再更新一次 = 确认合并，不产生新版本
      await t.commit({ 'package.json': merged }, '别人提交了同样的内容')
      await expect(t.board.replyDiscussion(id, ARCH, '定论', 'settled')).rejects.toThrow('定论失败')
      d = await t.board.getDiscussion(id)
      expect(d.repoConflict).toBeDefined()
      await t.svc.updateTopic(id, ARCH, { format: 'text', content: merged }, '已包含仓库里的修改')
      d = await t.board.getDiscussion(id)
      expect(d.questionVersion).toBe(v + 1)
      expect(d.repoConflict).toBeUndefined()
      expect(repoBindingState(d)).toMatchObject({ draft: true, fileChanged: false })
      // 再改一点后定论：写回的是最终的主题（与文件不同，产生提交）
      const final = '{\n  "name": "demo",\n  "version": "1.0.0",\n  "private": true,\n  "license": "MIT"\n}\n'
      await t.svc.updateTopic(id, ARCH, { format: 'text', content: final }, '补 license')
      d = await t.board.replyDiscussion(id, ARCH, '定论', 'settled')
      expect(d.status).toBe('settled')
      expect(await readFile(join(t.repo, 'package.json'), 'utf8')).toBe(final)
      expect(t.subjects()[0]).toBe(`chore(discussion): ${id} package`)
      // 没有冲突时，相同内容的更新仍然被拒绝
      await t.svc.updateTopic(id, ARCH, { format: 'text', content: '{\n  "x": 1\n}\n' }, '再改')
      await expect(t.svc.updateTopic(id, ARCH, { format: 'text', content: '{\n  "x": 1\n}\n' }, '重复')).rejects.toThrow('没有修改')
    },
    T
  )

  it(
    '首次绑定的几种情况：文本主题与文件相同 → 直接跟随；不同 → 草稿；md 主题不能绑文本文件；空文件；新建文本文件',
    async () => {
      const t = await setup()
      await commitBytes(t, { 'src/a.ts': Buffer.from('const a = 1\r\n'), 'src/b.ts': Buffer.from('const a = 1\r\n'), 'src/c.ts': Buffer.from('const a = 1\r\n'), 'empty.txt': Buffer.alloc(0) })
      // 讨论已有 text 主题，内容与文件相同（CRLF、末尾换行都一样）：直接跟随，没有草稿
      const same = await t.newDiscussion('same')
      await t.board.updateTopic(same, ARCH, { format: 'text', content: 'const a = 1\r\n' }, '先写好')
      const r1 = await t.svc.bind(same, 'src/a.ts', ARCH)
      expect(r1.text).toContain('内容相同')
      expect((await t.board.getDiscussion(same)).repoDraft).toBeUndefined()
      // 只差一个末尾换行：不同 → 现有主题成为草稿
      const diff = await t.newDiscussion('diff')
      await t.board.updateTopic(diff, ARCH, { format: 'text', content: 'const a = 1' }, '先写好')
      const r2 = await t.svc.bind(diff, 'src/b.ts', ARCH)
      expect(r2.text).toContain('成为草稿')
      expect(await textOf(t, diff)).toBe('const a = 1')
      // 讨论已有 md 主题：不能绑文本文件，并说明怎么做
      const md = await t.newDiscussion('md', '# md 主题')
      await expect(t.svc.bind(md, 'src/c.ts', ARCH)).rejects.toThrow('主题是 md 格式，不能绑定 text 文件 src/c.ts')
      await expect(t.svc.bind(md, 'src/c.ts', ARCH)).rejects.toThrow('format="text"')
      expect((await t.board.getDiscussion(md)).repoPath).toBeUndefined()
      // 空文件：主题是空的 text，摘要是 0 行
      const empty = await t.newDiscussion('empty')
      await t.svc.bind(empty, 'empty.txt', ARCH)
      expect(await textOf(t, empty)).toBe('')
      expect(await t.topicOf(empty)).toBe('【文本主题】文本文件主题 · 0 行（空文件）')

      // 新建一个文本文件：先绑定不存在的路径（md 主题 → 草稿），再把主题改成 text 写好内容，定论时新建文件（不追加换行）
      const created = await t.newDiscussion('config', '')
      const r3 = await t.svc.bind(created, 'settings/b.ini', ARCH)
      expect(r3.text).toContain('文件还不存在')
      await t.svc.updateTopic(created, ARCH, { format: 'text', content: '[main]\nenabled = true' }, '起草')
      expect(repoBindingState(await t.board.getDiscussion(created))).toMatchObject({ draft: true })
      await t.board.replyDiscussion(created, ARCH, '定论', 'settled')
      expect(await fileBytes(t, 'settings/b.ini')).toEqual(Buffer.from('[main]\nenabled = true'))
      expect(t.subjects()[0]).toBe(`chore(discussion): ${created} config`)
      // 新建的内容同样要过不可见字符检查
      const bad = await t.newDiscussion('bad', '')
      await t.svc.bind(bad, 'src/bad.ts', ARCH)
      await expect(t.svc.updateTopic(bad, ARCH, { format: 'text', content: 'a\0b' }, '写入二进制')).rejects.toThrow('不可见字符')
      // 已存在的文件，主题内容超过 1MB 同样被拒
      await expect(t.svc.updateTopic(bad, ARCH, { format: 'text', content: 'a'.repeat(1024 * 1024 + 1) }, '太大')).rejects.toThrow('超过上限 1 MB')
    },
    T
  )

  it(
    '含不可见字符 / 超过 1MB 的文本文件、图片路径：拒绝绑定；已绑定的文件后来含了不可见字符：不产生新版本并记下原因，改回后恢复',
    async () => {
      const t = await setup()
      await commitBytes(t, {
        'bin.ts': Buffer.from('export const a = 1\n\u0000'),
        'ctl.md': Buffer.from('# 文档\n\u0001'),
        'utf16.txt': Buffer.from([0xff, 0xfe, 0x4e, 0x2d]),
        'big.ts': Buffer.from(`export const a = '${'x'.repeat(1024 * 1024)}'\n`),
        'ok.ts': Buffer.from('export const a = 1\n'),
        'img/logo.png': Buffer.from([137, 80, 78, 71, 0, 1]),
        'big.png': Buffer.alloc(10 * 1024 * 1024 + 1, 1)
      })
      const id = await t.newDiscussion('x')
      for (const [path, reason] of [
        ['bin.ts', '文件含不可见字符（含 NUL 字符（二进制文件））'],
        ['ctl.md', '文件含不可见字符（含控制字符（U+0001））'], // 文档含不可见字符同样不能绑定（D-7）
        ['utf16.txt', '文件含不可见字符（不是合法的 UTF-8 文本）'],
        ['big.ts', '文件超过 1 MB（上限 1 MB）']
      ]) {
        await expect(t.svc.bind(id, path, ARCH), path).rejects.toThrow(`${path} ${reason}，不能转为讨论`)
        await expect(t.svc.checkPath(path), path).rejects.toThrow('不能转为讨论')
      }
      await expect(t.svc.bind(id, 'img/logo.png', ARCH)).rejects.toThrow('图片不能绑定讨论')
      await expect(t.svc.checkPath('img/big.png')).rejects.toThrow('图片') // 图片不看大小与内容，一律不能绑定
      await expect(t.svc.openForFile('bin.ts', '看看这个', ARCH)).rejects.toThrow('不能转为讨论')
      expect(await t.board.listDiscussions()).toHaveLength(1)
      // 没超过上限的文件照常
      expect(await t.svc.checkPath('ok.ts')).toEqual({ path: 'ok.ts', kind: 'text' })

      // 已绑定的文件被任务合并改坏了：不产生新版本，记下原因，主题保留最后一版
      await t.svc.bind(id, 'ok.ts', ARCH)
      const v = (await t.board.getDiscussion(id)).questionVersion
      await commitBytes(t, { 'ok.ts': Buffer.from('export const a = 1\nexport const b = "\u0000"') }, 'merge brings binary')
      expect(await t.svc.sync()).toBe(1)
      let d = await t.board.getDiscussion(id)
      expect(d.questionVersion).toBe(v)
      expect(await textOf(t, id)).toBe('export const a = 1\n')
      expect(d.repoTopicProblem).toBe('文件当前不能作为主题显示（含 NUL 字符（二进制文件））')
      expect(repoBindingState(d)).toMatchObject({ draft: false, topicProblem: '文件当前不能作为主题显示（含 NUL 字符（二进制文件））' })
      expect(t.logs.join('\n')).toContain('ok.ts 文件当前不能作为主题显示')
      expect(await t.svc.sync()).toBe(0) // 不反复重试
      // 文件改回可显示：主题恢复跟随
      await t.commit({ 'ok.ts': 'export const a = 1\nexport const c = 3\n' }, 'revert')
      expect(await t.svc.sync()).toBe(1)
      d = await t.board.getDiscussion(id)
      expect(d.repoTopicProblem).toBeUndefined()
      expect(await textOf(t, id)).toBe('export const a = 1\nexport const c = 3\n')
    },
    T
  )

  it(
    '改路径（git mv + chore(discussion) 提交）、放弃草稿回到文件、解除绑定后保留 text 主题；@ 文件：源码文件在索引里，标题取文件名',
    async () => {
      const t = await setup()
      await commitBytes(t, { 'src/a.ts': Buffer.from('export const a = 1\n'), 'Makefile': Buffer.from('all:\n\techo hi\n'), 'node_modules/pkg/index.js': Buffer.from('x'), '.hidden/x.ts': Buffer.from('x'), 'img/logo.svg': Buffer.from('<svg/>'), 'img/b.avif': Buffer.from([0]) })
      // @ 文件：没有扩展名的文件也能绑定，标题取文件名；kind 是 text
      const r = await t.svc.openForFile('Makefile', '加一个 test 目标', ARCH)
      expect(r).toMatchObject({ created: true, fileExists: true })
      expect(r.discussion).toMatchObject({ title: 'Makefile', repoPath: 'Makefile', topicFormat: 'text' })
      expect(await textOf(t, r.discussion.id)).toBe('all:\n\techo hi\n')
      const r2 = await t.svc.openForFile('src/a.ts', '这里为什么这样写', ARCH)
      expect(r2.discussion).toMatchObject({ title: 'a', repoPath: 'src/a.ts' })
      expect(repoDocTitle('src/a.ts', 'export const a = 1')).toBe('a')
      const id = r2.discussion.id

      // 索引：全部被跟踪、可以绑定的文件；图片、node_modules、以 . 开头的路径段不在
      expect(await t.svc.files()).toEqual(['Makefile', 'README.md', 'src/a.ts'])
      const s = await t.svc.searchFiles('a.t')
      expect(s.files).toEqual([{ path: 'src/a.ts', kind: 'text', discussion: { id, status: 'discussing', title: 'a' } }])
      expect((await t.svc.searchFiles('Makefile')).files[0]?.kind).toBe('text')
      expect((await t.svc.searchFiles('logo')).files).toEqual([])
      // 「新建文档」项：像一个新文件的路径才给
      expect((await t.svc.searchFiles('src/new.ts')).create).toBe('src/new.ts')
      expect((await t.svc.searchFiles('src/new')).create).toBe('src/new')
      expect((await t.svc.searchFiles('newfile')).create).toBeUndefined()
      expect((await t.svc.searchFiles('arch')).create).toBeUndefined()
      expect((await t.svc.searchFiles('img/new.png')).create).toBeUndefined()
      expect((await t.svc.searchFiles('src/a.ts')).create).toBeUndefined()

      // 草稿 → 放弃 → 回到文件；改路径：git mv 并提交
      await t.svc.updateTopic(id, ARCH, { format: 'text', content: 'export const a = 2' }, '草稿')
      const back = await t.svc.discardDraft(id, ARCH)
      expect(repoBindingState(back)).toMatchObject({ draft: false })
      expect(await textOf(t, id)).toBe('export const a = 1\n')
      await t.svc.updateTopic(id, ARCH, { format: 'text', content: 'export const a = 3' }, '草稿 2')
      const moved = await t.svc.bind(id, 'lib/a.ts', ARCH)
      expect(moved.text).toContain('移动到 lib/a.ts')
      expect(t.subjects()[0]).toBe(`chore(discussion): ${id} 移动到 lib/a.ts`)
      expect(t.git('show', '--name-status', '--format=', '-M', 'HEAD').trim()).toBe('R100\tsrc/a.ts\tlib/a.ts')
      expect(await textOf(t, id)).toBe('export const a = 3') // 草稿不受影响
      // md ↔ text 不能互相改路径
      await expect(t.svc.bind(id, 'lib/a.md', ARCH)).rejects.toThrow('不能改变文档类型')
      // 定论写回新路径
      await t.board.replyDiscussion(id, ARCH, '定论', 'settled')
      expect(await fileBytes(t, 'lib/a.ts')).toEqual(Buffer.from('export const a = 3'))
      expect(t.git('status', '--porcelain')).toBe('')
      // 解除绑定：讨论保留 text 主题，之后不再同步
      const u = await t.svc.bind(id, null, ARCH)
      expect(u.text).toContain('已解除')
      const after = await t.board.getDiscussion(id)
      expect(after.repoPath).toBeUndefined()
      expect(after.topicFormat).toBe('text')
      expect(await textOf(t, id)).toBe('export const a = 3')
      await t.commit({ 'lib/a.ts': 'changed after unbind' })
      expect(await t.svc.sync()).toBe(0)
      expect(await textOf(t, id)).toBe('export const a = 3')
    },
    T
  )
})

describe('Artifact 迁移为文档讨论（D-74 §7）', () => {
  it(
    '有讨论记录或被 Pin 的文档各变成一个已定论的绑定讨论，记录按原时间与发言人导入；一个提交删除全部 .discussion.json；可重入',
    async () => {
      const t = await setup('docs/artifacts')
      await t.commit({
        'docs/artifacts/plan.md': '# 计划\n正文',
        'docs/artifacts/plan.discussion.json': JSON.stringify({ version: 1, doc: 'plan.md', messages: [{ at: '2026-11-01T02:00:00.000Z', actor: 'user', body: '历史问题' }, { at: '2026-11-01T02:05:00.000Z', actor: 'p-architect', body: '历史回答' }] }),
        'docs/artifacts/report/index.html': '<title>周报</title>',
        'docs/artifacts/report/app.js': 'console.log(1)',
        'docs/artifacts/report/index.discussion.json': JSON.stringify({ version: 1, doc: 'report', messages: [] }),
        'docs/artifacts/pinned.md': '# 被 Pin 的',
        'docs/artifacts/quiet.md': '# 没人讨论'
      })
      await mkdir(join(t.dataDir, 'artifacts'), { recursive: true })
      await writeFile(join(t.dataDir, 'artifacts', 'state.json'), JSON.stringify({ version: 1, pins: ['pinned.md'], pending: { 'plan.md': [{ at: '2026-11-02T03:00:00.000Z', actor: 'user', body: '未入库的问题' }], report: [{ at: '2026-11-03T03:00:00.000Z', actor: 'user', body: '周报的问题' }] } }))

      const r = await t.migrate()
      expect(r).toMatchObject({ skipped: false, removed: 2 })
      expect(r.created).toHaveLength(3)
      const all = await t.board.listDiscussions()
      const byPath = new Map(all.map((d) => [d.repoPath, d]))
      const plan = byPath.get('docs/artifacts/plan.md')
      expect(plan).toMatchObject({ title: '计划', status: 'settled', subscribers: [ARCH] })
      expect(plan?.repoDraft).toBeUndefined()
      expect(parseDiscussionBody(plan?.body ?? '')).toMatchObject({
        question: '# 计划\n正文',
        entries: [
          { author: 'user', body: '历史问题' },
          { author: 'p-architect', body: '历史回答' },
          { author: 'user', body: '未入库的问题' }
        ]
      })
      expect(parseDiscussionBody(plan?.body ?? '')?.entries[0]?.at).toMatch(/^2026-11-01 \d\d:00$/)
      const report = byPath.get('docs/artifacts/report/index.html')
      expect(report).toMatchObject({ title: '周报', status: 'settled', topicFormat: 'html' })
      expect(await readFile(join(t.board.topicDir(report?.id ?? ''), 'app.js'), 'utf8')).toBe('console.log(1)')
      expect(byPath.get('docs/artifacts/pinned.md')).toMatchObject({ pinned: true, status: 'settled' })
      expect(byPath.has('docs/artifacts/quiet.md')).toBe(false)
      // 仓库里不再有 .discussion.json：一个提交删掉；文档本身都还在
      expect(t.subjects()[0]).toBe(MIGRATION_COMMIT_MESSAGE)
      expect(t.git('show', '--name-status', '--format=', 'HEAD').trim().split('\n').sort()).toEqual(['D\tdocs/artifacts/plan.discussion.json', 'D\tdocs/artifacts/report/index.discussion.json'])
      expect(t.git('ls-files', 'docs').trim().split('\n')).toEqual(['docs/artifacts/pinned.md', 'docs/artifacts/plan.md', 'docs/artifacts/quiet.md', 'docs/artifacts/report/app.js', 'docs/artifacts/report/index.html'])
      expect(t.git('status', '--porcelain')).toBe('')
      // 删除讨论文件不让文件夹文档多出主题版本
      expect(report?.questionVersion).toBe((await t.board.getDiscussion(report?.id ?? '')).questionVersion)
      // state.json 留档
      expect((await stat(join(t.dataDir, 'artifacts', 'state.migrated.json'))).isFile()).toBe(true)
      await expect(stat(join(t.dataDir, 'artifacts', 'state.json'))).rejects.toThrow()

      // 重复执行不产生重复讨论、不产生新提交
      const head = t.git('rev-parse', 'HEAD')
      expect(await t.migrate()).toMatchObject({ skipped: true, created: [] })
      expect(await t.board.listDiscussions()).toHaveLength(3)
      expect(t.git('rev-parse', 'HEAD')).toBe(head)
    },
    T
  )

  it(
    '迁移到一半失败后重试：已建好的讨论不重复',
    async () => {
      const t = await setup('docs/artifacts')
      await t.commit({ 'docs/artifacts/a.md': '# A', 'docs/artifacts/a.discussion.json': JSON.stringify({ version: 1, doc: 'a.md', messages: [{ at: '2026-11-01T02:00:00.000Z', actor: 'user', body: '问' }] }) })
      // 集成目录正在合并：删除提交那一步等不到锁而失败（等待用注入的时钟，不真等）
      await writeFile(join(t.repo, '.git', 'MERGE_HEAD'), `${t.git('rev-parse', 'HEAD')}`)
      await expect(t.migrate()).rejects.toThrow('暂时不能提交')
      expect(await t.board.listDiscussions()).toHaveLength(1)
      await rm(join(t.repo, '.git', 'MERGE_HEAD'))
      const r = await t.migrate()
      expect(r).toMatchObject({ skipped: false, created: [], removed: 1 })
      expect(await t.board.listDiscussions()).toHaveLength(1)
      expect(t.git('ls-files', 'docs').trim()).toBe('docs/artifacts/a.md')
    },
    T
  )

  it('没有配置 Artifact 目录的项目不迁移', async () => {
    const t = await setup()
    expect(await t.migrate()).toEqual({ created: [], removed: 0, skipped: true })
  })
})

describe('集成目录与仓库目录不是同一个目录（本机看板 TK-47）', () => {
  /** 仓库目录检出 main、主工作分支 feature/x 检出在 <worktreeRoot>/integration（见 ./splitRepo.ts） */
  const setupSplit = async (mainBranch = 'feature/x', worktreeRootOf?: (r: Awaited<ReturnType<typeof makeSplitRepo>>) => string) => {
    const r = await makeSplitRepo()
    roots.push(r.root)
    const dataDir = join(r.root, 'data')
    await mkdir(dataDir, { recursive: true })
    const board = new BoardStore(dataDir, new EventLog(dataDir))
    const timers: Array<() => void> = []
    const logs: string[] = []
    const counters = { sleeps: 0 }
    const cfg = { repoPath: r.repo, mainBranch, worktreeRoot: worktreeRootOf ? worktreeRootOf(r) : r.worktreeRoot }
    const svc = new RepoDocService({
      cfg: () => cfg,
      board,
      git: { git: realGit(), sleep: async () => void counters.sleeps++, now: () => Date.now() },
      now: () => Date.now(),
      setTimer: (fn) => timers.push(fn),
      clearTimer: () => undefined,
      onChange: () => undefined,
      log: (m) => logs.push(m),
      ensureIntegration: async (loc) => {
        await ensureWorktree(r.repo, loc.dir, { branch: loc.branch })
      }
    })
    board.beforeSettle = (id) => svc.commitDraft(id)
    const topicOf = async (id: string): Promise<string> => parseDiscussionBody((await board.getDiscussion(id)).body)?.question ?? ''
    const newDiscussion = (title: string, body = ''): Promise<string> => board.createDiscussion({ title, body, needsUser: false, createdBy: ARCH }).then((d) => d.id)
    /** 仓库目录（main）现在的样子：HEAD、工作区状态、全部提交、README 的内容 */
    const mainSnapshot = (): { head: string; status: string; log: string[]; readme: string } => ({
      head: r.git(r.repo, 'rev-parse', 'HEAD').trim(),
      status: r.git(r.repo, 'status', '--porcelain'),
      log: r.git(r.repo, 'log', '--format=%s').trim().split('\n'),
      readme: ''
    })
    return { ...r, board, svc, logs, topicOf, newDiscussion, mainSnapshot, get sleeps() { return counters.sleeps } }
  }

  it(
    '文件都在主工作分支的 worktree 里读写：@ 索引、绑定与镜像取 feature/x；带草稿定论的提交落在 feature/x，main 的工作区和历史完全没变',
    async () => {
      const t = await setupSplit()
      const mainBefore = { ...t.mainSnapshot(), readme: await readFile(join(t.repo, 'README.md'), 'utf8') }
      // @ 文件索引：集成目录的索引（含只在 feature/x 上的 v6/a.md，没有只在 main 上的 only-main.txt）
      expect((await t.svc.searchFiles('v6')).files.map((f) => f.path)).toEqual(['v6/a.md'])
      expect(await t.svc.files()).not.toContain('only-main.txt')
      // 绑定只在主工作分支上有的文件：可以绑定，主题就是它的内容
      const v6 = await t.newDiscussion('v6')
      expect((await t.svc.bind(v6, 'v6/a.md', ARCH)).text).toContain('主题显示文件内容')
      expect(await t.topicOf(v6)).toBe('# v6\n\n只在主工作分支上')
      // 两个分支都有的 README.md：镜像的是 feature/x 上的内容，不是仓库目录（main）里的
      const id = await t.newDiscussion('README', '# demo\n\n讨论里定下来的新版本')
      expect((await t.svc.bind(id, 'README.md', ARCH)).text).toContain('当前主题成为草稿')
      const d = await t.board.replyDiscussion(id, ARCH, '定论', 'settled')
      expect(d.status).toBe('settled')
      // 文件写进了集成目录，提交在 feature/x 上
      expect(await readFile(join(t.integration, 'README.md'), 'utf8')).toBe('# demo\n\n讨论里定下来的新版本\n')
      expect(t.git(t.integration, 'branch', '--show-current').trim()).toBe('feature/x')
      expect(t.git(t.integration, 'log', '--format=%s').trim().split('\n')).toEqual([`docs(discussion): ${id} README`, 'feature', 'init'])
      expect(t.git(t.integration, 'status', '--porcelain')).toBe('')
      expect((await t.board.getDiscussion(id)).topicSource?.kind).toBe('committed')
      // 仓库目录（main）：HEAD、工作区、历史、文件内容都没变，也没有多出 feature/x 上的文件
      expect(t.mainSnapshot()).toEqual({ ...mainBefore, readme: '' })
      expect(await readFile(join(t.repo, 'README.md'), 'utf8')).toBe(mainBefore.readme)
      await expect(stat(join(t.repo, 'v6'))).rejects.toThrow()
      expect(await stat(join(t.repo, 'only-main.txt')).then(() => true)).toBe(true)
      // 只在 main 上有的文件：对主工作分支来说就是「不存在」
      const other = await t.newDiscussion('other')
      expect((await t.svc.bind(other, 'only-main.txt', ARCH)).text).toContain('文件还不存在')
    },
    T
  )

  it(
    '集成目录尚未创建：读路径（轮询、@ 补全、路径检查）只提示「集成目录尚未创建」，不为读取去建 worktree',
    async () => {
      // 主工作分支（develop）还没有检出，<worktreeRoot>/integration 也不存在
      const t = await setupSplit('develop', (r) => join(r.root, 'wt-not-created'))
      t.git(t.repo, 'branch', 'develop', 'main')
      expect(await t.svc.sync()).toBe(0)
      expect(t.logs.some((m) => m.includes('集成目录尚未创建'))).toBe(true)
      await expect(t.svc.checkPath('v6/a.md')).rejects.toThrow('集成目录尚未创建')
      await expect(t.svc.searchFiles('v6')).rejects.toThrow('集成目录尚未创建')
      expect(await stat(join(t.root, 'wt-not-created')).then(() => true, () => false)).toBe(false)
      // 仓库目录（main）完好：没有文件被写进去，也没有新提交
      expect(t.git(t.repo, 'status', '--porcelain')).toBe('')
      expect(t.git(t.repo, 'log', '--format=%s').trim().split('\n')).toEqual(['main only', 'init'])
    },
    T
  )

  it(
    '主工作分支没有在任何 worktree 检出、集成目录不存在：带草稿定论自动创建 worktree 并提交到主工作分支，讨论进入 settled（TK-531）',
    async () => {
      const t = await setupSplit('develop', (r) => join(r.root, 'wt-not-created'))
      t.git(t.repo, 'branch', 'develop', 'main')
      const dir = join(t.root, 'wt-not-created', 'integration')
      const id = await t.newDiscussion('新文档', '# 新文档\n\n草稿\n\n## 结论\n\n定了')
      await t.board.patchDiscussion(id, (doc) => {
        doc.repoPath = 'docs/new.md'
        doc.repoDraft = true
        doc.repoBase = ''
        doc.repoSeen = ''
      })
      expect((await t.board.replyDiscussion(id, ARCH, '定论', 'settled')).status).toBe('settled')
      // worktree 建在 <worktreeRoot>/integration，检出 develop；提交在 develop 上，文件在其中
      expect(t.git(dir, 'branch', '--show-current').trim()).toBe('develop')
      expect(t.git(dir, 'log', '--format=%s', '-1').trim()).toBe(`docs(discussion): ${id} 新文档`)
      expect(await readFile(join(dir, 'docs/new.md'), 'utf8')).toContain('定了')
      expect(t.git(dir, 'status', '--porcelain')).toBe('')
      // 仓库目录（main）不受影响
      expect(t.git(t.repo, 'status', '--porcelain')).toBe('')
      expect(t.git(t.repo, 'log', '--format=%s').trim().split('\n')).toEqual(['main only', 'init'])
      expect(t.logs.some((m) => m.includes('已创建集成目录'))).toBe(true)
    },
    T
  )

  it(
    '集成目录检出的不是主工作分支：定论立即报错（带目录与下一步），不退避等待，草稿保留（TK-531）',
    async () => {
      // 主工作分支 develop；<worktreeRoot>/integration 存在但检出的是 feature/x
      const t = await setupSplit('develop')
      t.git(t.repo, 'branch', 'develop', 'main')
      const id = await t.newDiscussion('新文档', '# 新文档\n\n草稿\n\n## 结论\n\n定了')
      await t.board.patchDiscussion(id, (doc) => {
        doc.repoPath = 'docs/new.md'
        doc.repoDraft = true
        doc.repoBase = ''
        doc.repoSeen = ''
      })
      const err = await t.board.replyDiscussion(id, ARCH, '定论', 'settled').then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)))
      expect(err).toMatch(/不在主工作分支 develop（是 feature\/x）.*切回 develop/)
      expect(err).toContain(t.integration)
      expect(t.sleeps).toBe(0)
      expect((await t.board.getDiscussion(id)).status).not.toBe('settled')
      expect((await t.board.getDiscussion(id)).repoDraft).toBe(true)
    },
    T
  )

  it(
    '集成目录换了位置：下一次操作跟到新的目录，@ 索引重新读取，写入落在新的目录',
    async () => {
      const t = await setupSplit()
      expect((await t.svc.searchFiles('v6')).files.map((f) => f.path)).toEqual(['v6/a.md'])
      const moved = join(t.worktreeRoot, 'integration-moved')
      t.git(t.repo, 'worktree', 'move', t.integration, moved)
      await expect(stat(t.integration)).rejects.toThrow()
      // 索引缓存按集成目录失效：换位置后重新读
      await t.put(moved, 'v6/b.md', '# b\n')
      t.git(moved, 'add', '-A')
      t.git(moved, 'commit', '-q', '-m', 'b')
      expect((await t.svc.searchFiles('v6')).files.map((f) => f.path)).toEqual(['v6/a.md', 'v6/b.md'])
      const id = await t.newDiscussion('README', '# demo\n\n换位置后定论')
      await t.svc.bind(id, 'README.md', ARCH)
      await t.board.replyDiscussion(id, ARCH, '定论', 'settled')
      expect(await readFile(join(moved, 'README.md'), 'utf8')).toBe('# demo\n\n换位置后定论\n')
      expect(t.git(moved, 'branch', '--show-current').trim()).toBe('feature/x')
      expect(await readFile(join(t.repo, 'README.md'), 'utf8')).toBe(MAIN_README)
    },
    T
  )
})
