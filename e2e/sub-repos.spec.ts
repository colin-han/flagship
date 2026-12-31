import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { architectCall, sessionCall } from './helpers/archive'
import { screenshotPath } from './helpers/env'
import { gitSync } from './helpers/git'

/** 多仓库项目（docs/requirements/multi-repo.md）：登记子仓库，漏合时不标「已合并」，任务详情列出各仓库是否已合入。 */

let app: AppInstance
const MAIN = 'trunk'
const SLUG = 'multi'
const IDENT = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid']

test.beforeAll(async () => {
  app = await launchApp({ beforeLaunch: async (env) => void (await gitSync(env.repoPath, ['branch', '-m', MAIN])) })
})
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})
test.afterAll(async () => {
  await closeApp(app)
})

const taskOf = (id: string) => app.window.evaluate(async (t) => (await window.flagship.listTasks()).find((x) => x.id === t), id)
async function commit(dir: string, file: string): Promise<void> {
  await writeFile(join(dir, file), `${file}\n`)
  await gitSync(dir, ['add', file])
  await gitSync(dir, [...IDENT, 'commit', '-q', '-m', file])
}

test('登记子仓库后，漏合的任务不能标「已合并」，补上后通过', async () => {
  test.setTimeout(240_000)
  const page = app.window
  const repo = app.env.repoPath
  await createProjectViaUi(page, { name: 'Multi', repoPath: repo, mainBranch: MAIN })
  await appendFile(join(repo, '.git', 'info', 'exclude'), 'libs/\n')
  const web = join(repo, 'libs', 'web')
  await mkdir(web, { recursive: true })
  await gitSync(web, ['init', '-q', '-b', MAIN])
  await commit(web, 'a.txt')

  // 设置：扫描到的列出来，不自动登记
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  const form = page.locator('form.project-settings')
  await form.getByTestId('project-nav-merge').click()
  const editor = form.getByTestId('sub-repos-editor')
  await expect(editor.getByTestId('sub-repos-unregistered')).toContainText('libs/web')
  // 还没勾选也能看到登记后会出的问题（TK-704）
  await expect(editor.getByTestId('sub-repo-check')).toContainText('登记保存后自动补建')
  await expect(editor.getByTestId('sub-repo-check')).not.toContainText('会被拒绝')
  await editor.getByLabel('登记 libs/web').check()
  await expect(form.getByTestId('setting-app-merge')).toBeDisabled()
  await expect(form.getByTestId('app-merge-blocked')).toContainText('不能打开「app 自动合并」')
  // 工作分支填一个共用仓库里没有的名字：登记前提示，写明登记后请求合并会被拒
  const branchInput = editor.getByLabel('libs/web 的工作分支')
  await branchInput.fill('no-such-branch')
  await expect(editor.getByTestId('sub-repo-check')).toContainText('共用的仓库里没有工作分支 `no-such-branch`')
  await expect(editor.getByTestId('sub-repo-check')).toContainText('登记后，worker 请求合并会被拒绝')
  await editor.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('sub-repos-registration-check'), animations: 'disabled' })
  await branchInput.fill('')
  await expect.poll(() => editor.getByTestId('sub-repo-check').filter({ hasText: 'no-such-branch' }).count()).toBe(0)
  await page.screenshot({ path: screenshotPath('sub-repos-settings'), animations: 'disabled' })
  await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect(form.locator('.settings-savebar')).toContainText('✓ 已保存')
  expect(await readFile(join(app.env.dataDir, 'projects', SLUG, 'prompts', 'reviewer.md'), 'utf8')).toContain('先合子仓库，后登记')
  await page.getByRole('button', { name: '返回' }).click()

  // 保存后各会话目录里缺的立即补上，主入口说明一次（TK-706）
  const sessionWebs = async (): Promise<string[]> =>
    (await gitSync(web, ['worktree', 'list', '--porcelain'])).split('\n').filter((l) => l.startsWith('worktree ') && l.endsWith('/libs/web')).map((l) => l.slice('worktree '.length))
  await expect.poll(async () => (await sessionWebs()).length, { timeout: 60_000 }).toBeGreaterThan(1)
  // 说明是一条普通提示，在主入口里收在事件组中
  await page.getByRole('button', { name: /条事件/ }).last().click()
  await expect(page.getByText('已补建缺的子仓库').first()).toBeVisible()
  await page.screenshot({ path: screenshotPath('sub-repos-filled'), animations: 'disabled' })

  // 派单、认领
  const created = await architectCall(app, SLUG, 'task_create', { title: '改子仓库', body: '## 背景\n\n说明\n\n## 要做什么\n\n改动\n\n## 验收条件\n\n能用', priority: 'P1', level: 3 })
  const id = /TK-\d+/.exec(created)?.[0] as string
  await expect.poll(async () => `${(await taskOf(id))?.status} ${(await taskOf(id))?.assignee ?? ''}`, { timeout: 90_000 }).toMatch(/^in_progress .+/)
  const who = ((await taskOf(id))?.assignee as string).replace(/^.*?-(?=worker)/, '')
  const worker = (name: string, args: Record<string, unknown>): Promise<string> => sessionCall(app, SLUG, new RegExp(`(^|-)${who}\\.json$`), name, args)
  const reviewer = (name: string, args: Record<string, unknown>): Promise<string> => sessionCall(app, SLUG, /reviewer\.json$/, name, args)
  await worker('task_claim', { id })
  const branch = (await taskOf(id))?.branch as string

  const roster = await gitSync(repo, ['worktree', 'list', '--porcelain'])
  const root = roster.split('\n').find((l) => l.startsWith('worktree ') && l.endsWith(`/${who}`))?.slice('worktree '.length) as string
  const mine = join(root, 'libs', 'web')
  // worker 目录里的子仓库又没了：请求合并时仍然拒绝，不临时补
  await expect.poll(async () => (await sessionWebs()).some((d) => d.endsWith(`/${who}/libs/web`))).toBe(true)
  await gitSync(web, ['worktree', 'remove', mine])
  await expect(worker('merge_request', { taskId: id })).rejects.toThrow('目录不存在')
  await gitSync(web, ['worktree', 'add', '-q', '-b', branch, mine])
  await writeFile(join(mine, 'b.txt'), 'b\n')
  await expect(worker('merge_request', { taskId: id })).rejects.toThrow('没提交')
  await commit(mine, 'b.txt')
  expect(await worker('merge_request', { taskId: id })).toContain('子仓库改动：libs/web')

  await expect(reviewer('merge_result', { taskId: id, merged: true })).rejects.toThrow('还有子仓库没合入')
  expect((await taskOf(id))?.status).toBe('review')
  await page.getByTestId(`task-row-${id}`).click()
  const list = page.getByTestId('task-sub-repos')
  await expect(list).toContainText('未合入')
  await page.screenshot({ path: screenshotPath('sub-repos-task-missing'), animations: 'disabled' })

  await gitSync(web, [...IDENT, 'merge', '-q', '--no-ff', '-m', 'merge', branch])
  await reviewer('merge_result', { taskId: id, merged: true })
  await expect.poll(async () => (await taskOf(id))?.status).toBe('merged')
  await expect(list).toContainText('已合入')
  await page.screenshot({ path: screenshotPath('sub-repos-task-merged'), animations: 'disabled' })
})
