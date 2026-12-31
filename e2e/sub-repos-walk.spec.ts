import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { architectCall, sessionCall } from './helpers/archive'
import { screenshotPath } from './helpers/env'
import { gitSync } from './helpers/git'

/**
 * 多仓库项目从创建走到归档（D-169「走一遍例子」）：主仓库的远端没有工作分支；backend 的远端已有，web 的没有、起点是远端默认分支。
 * 每一步核对三个仓库的工作分支、任务分支和远端。
 */
let app: AppInstance
const FEATURE = 'feature-x'
const SLUG = 'shop'
const IDENT = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid']

test.beforeAll(async () => {
  app = await launchApp({ beforeLaunch: async (env) => void (await gitSync(env.repoPath, ['branch', '-m', FEATURE])) })
})
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})
test.afterAll(async () => {
  await closeApp(app)
})

const taskOf = (id: string) => app.window.evaluate(async (t) => (await window.flagship.listTasks()).find((x) => x.id === t), id)
const tip = (dir: string, branch = FEATURE): Promise<string> => gitSync(dir, ['for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`])
const branches = async (dir: string): Promise<string[]> => (await gitSync(dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n').filter(Boolean)
async function commit(dir: string, file: string): Promise<void> {
  await writeFile(join(dir, file), `${file}\n`)
  await gitSync(dir, ['add', file])
  await gitSync(dir, [...IDENT, 'commit', '-q', '-m', file])
}

test('从创建到归档：只改 backend、同时改主仓库和 web、推送，各仓库的分支和预期一致', async () => {
  test.setTimeout(300_000)
  const page = app.window
  const shop = app.env.repoPath
  const remote = (name: string): string => join(shop, '..', `${name}.git`)
  await appendFile(join(shop, '.git', 'info', 'exclude'), 'backend/\nweb/\n')
  await mkdir(remote('shop'))
  await gitSync(remote('shop'), ['init', '-q', '--bare', '-b', 'develop'])
  await gitSync(shop, ['remote', 'add', 'origin', remote('shop')])
  await gitSync(shop, ['config', 'user.name', 'Test'])
  await gitSync(shop, ['config', 'user.email', 'test@example.invalid'])
  for (const name of ['backend', 'web']) {
    const seed = join(shop, '..', `${name}-seed`)
    await mkdir(seed)
    await gitSync(seed, ['init', '-q', '-b', 'develop'])
    await commit(seed, 'a.txt')
    if (name === 'backend') {
      await gitSync(seed, ['switch', '-q', '-c', FEATURE])
      await commit(seed, 'feature.txt')
      await gitSync(seed, ['switch', '-q', 'develop'])
    }
    await gitSync(shop, ['clone', '-q', '--bare', seed, remote(name)])
    await gitSync(shop, ['clone', '-q', remote(name), join(shop, name)])
    await gitSync(join(shop, name), ['config', 'user.name', 'Test'])
    await gitSync(join(shop, name), ['config', 'user.email', 'test@example.invalid'])
  }
  const backend = join(shop, 'backend')
  const web = join(shop, 'web')

  // 创建项目：backend 直接用远端的 feature-x；web 两边都没有，不建分支
  await createProjectViaUi(page, { name: 'Shop', repoPath: shop, mainBranch: FEATURE })
  await expect.poll(() => tip(backend), { timeout: 60_000 }).toBe(await tip(remote('backend')))
  expect(await branches(web)).toEqual(['develop'])
  const atCreate = { shop: await tip(shop), backend: await tip(backend), web: await tip(web, 'develop') }
  await page.evaluate(() => window.flagship.updateProjectSettings({
    mergeChecks: { commands: ['test -f shop.txt'] },
    subRepos: [{ path: 'backend', checks: ['test -f b.txt'] }, { path: 'web', checks: ['test -f w.txt && test -f ../shop.txt && test -f ../backend/b.txt'] }]
  }))

  /** 派一个任务，在 worker 目录的这些仓库里建任务分支并提交，请求合并，等合入 */
  const run = async (title: string, edits: Record<string, string>): Promise<string> => {
    const created = await architectCall(app, SLUG, 'task_create', { title, body: '## 背景\n\n说明\n\n## 要做什么\n\n改动\n\n## 验收条件\n\n能用', priority: 'P1', level: 3 })
    const id = /TK-\d+/.exec(created)?.[0] as string
    await expect.poll(async () => `${(await taskOf(id))?.status} ${(await taskOf(id))?.assignee ?? ''}`, { timeout: 90_000 }).toMatch(/^in_progress .+/)
    const who = ((await taskOf(id))?.assignee as string).replace(/^.*?-(?=worker)/, '')
    const worker = (name: string, args: Record<string, unknown>): Promise<string> => sessionCall(app, SLUG, new RegExp(`(^|-)${who}\\.json$`), name, args)
    await worker('task_claim', { id })
    const branch = (await taskOf(id))?.branch as string
    const root = (await gitSync(shop, ['worktree', 'list', '--porcelain'])).split('\n').find((l) => l.startsWith('worktree ') && l.endsWith(`/${who}`))?.slice('worktree '.length) as string
    await gitSync(root, ['switch', '-q', '-c', branch, FEATURE])
    for (const [dir, file] of Object.entries(edits)) {
      const at = join(root, dir)
      // 接受任务时已停在起点：直接从当前提交建任务分支
      if (dir !== '.') await gitSync(at, ['switch', '-q', '-c', branch])
      await commit(at, file)
    }
    await worker('merge_request', { taskId: id })
    await expect.poll(async () => (await taskOf(id))?.status, { timeout: 90_000 }).toBe('merged')
    return branch
  }

  // TK-1 只改 backend：backend 的 feature-x 前进，主仓库不动，web 仍没有新分支；没打开推送，远端不动
  const first = await run('只改 backend', { backend: 'b.txt' })
  expect(await gitSync(backend, ['show', `${FEATURE}:b.txt`])).toBe('b.txt')
  expect(await gitSync(backend, ['show', `${FEATURE}:feature.txt`])).toBe('feature.txt')
  expect(await tip(shop)).toBe(atCreate.shop)
  expect(await branches(web)).toEqual(['develop'])
  expect([await tip(remote('shop')), await tip(remote('backend')), await tip(remote('web'))]).toEqual(['', atCreate.backend, ''])

  // TK-2 改主仓库和 web，同时打开推送：web 从 develop 起、这时建出 feature-x；backend 不动
  await page.evaluate(() => window.flagship.updateProjectSettings({ pushAfterMerge: true }))
  const backendTip = await tip(backend)
  const second = await run('改主仓库和 web', { '.': 'shop.txt', web: 'w.txt' })
  expect(await gitSync(shop, ['show', `${FEATURE}:shop.txt`])).toBe('shop.txt')
  expect(await gitSync(web, ['show', `${FEATURE}:w.txt`])).toBe('w.txt')
  expect(await gitSync(web, ['merge-base', FEATURE, 'develop'])).toBe(atCreate.web)
  expect(await tip(backend)).toBe(backendTip)
  // 合并用的临时分支随后删掉
  await expect.poll(async () => (await branches(backend)).sort()).toEqual(['develop', FEATURE, first].sort())
  await expect.poll(async () => (await branches(web)).sort()).toEqual(['develop', FEATURE, second].sort())

  // 三个仓库的 feature-x 都推上去，远端没有的新建；任务分支不推
  const tips = [await tip(shop), backendTip, await tip(web)]
  await expect.poll(async () => [await tip(remote('shop')), await tip(remote('backend')), await tip(remote('web'))], { timeout: 60_000 }).toEqual(tips)
  expect([await branches(remote('shop')), await branches(remote('backend')), await branches(remote('web'))]).toEqual([[FEATURE], ['develop', FEATURE], ['develop', FEATURE]])
  expect((await page.evaluate(() => window.flagship.branchPushView()))?.last?.repos.map((r) => r.state)).toEqual(['pushed', 'pushed', 'pushed'])
  // 没有任何目录占着子仓库的工作分支
  for (const dir of [backend, web]) expect(await gitSync(dir, ['worktree', 'list', '--porcelain'])).not.toContain(`branch refs/heads/${FEATURE}\n`)
  await page.screenshot({ path: screenshotPath('sub-repos-walk'), animations: 'disabled' })

  // 归档：仓库目录和已有的分支都保留
  const kept = [await branches(shop), await branches(backend), await branches(web)]
  const result = await page.evaluate((slug) => window.flagship.archiveProject(slug), SLUG)
  expect(result).not.toHaveProperty('cancelled')
  expect((await page.evaluate(() => window.flagship.listProjects())).find((p) => p.slug === SLUG)?.archived).toBe(true)
  for (const [i, dir] of [shop, backend, web].entries()) expect(await branches(dir)).toEqual(expect.arrayContaining((kept[i] as string[]).filter((b) => b === FEATURE || b === first || b === second || b === 'develop')))
  expect([await tip(shop), await tip(backend), await tip(web)]).toEqual(tips)
})
