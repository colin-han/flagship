import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { realGit } from '../../../src/main/artifacts/artifactGit'
import { MIGRATION_COMMIT_MESSAGE, migrateArtifacts } from '../../../src/main/discussionRepo/artifactMigration'
import { RepoDocService } from '../../../src/main/discussionRepo/repoDocService'
import { BoardStore } from '../../../src/main/store/boardStore'
import { EventLog } from '../../../src/main/store/eventLog'
import { parseDiscussionBody } from '../../../src/shared/discussionLog'
import { repoBindingState } from '../../../src/shared/discussionRepo'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'
import { makeRepo } from './artifactRepo'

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

  it(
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

  it(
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
      await expect(t.svc.bind(b, 'docs/a.txt', ARCH)).rejects.toThrow('只能绑定')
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

  it(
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
      await t.commit({ 'docs/plan.md': '# 发布计划\n正文', 'docs/other.html': '<title>页面</title>', 'src/x.ts': 'x' })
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
      await expect(t.svc.openForFile('src/x.ts', 'x', ARCH)).rejects.toThrow('只能绑定')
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
