import { expect, test } from '@playwright/test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { architectCall } from './helpers/archive'
import { screenshotPath } from './helpers/env'
import { gitSync } from './helpers/git'

/** 合并前验证（D-163）：在设置里打开 → 请求合并后先验证 → 左栏和任务详情显示进度、测试、理由 → 合并只跑必跑命令；验证 agent 的 memory。 */

test.describe.configure({ mode: 'serial' })

let app: AppInstance
const SLUG = 'sigma'

test.beforeAll(async () => {
  app = await launchApp()
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('打开、验证、合并、查看结果；失败打回；memory 可以修改', async () => {
  test.setTimeout(240_000)
  const page = app.window
  const repo = app.env.repoPath
  const at = (name: string): string => join(app.env.root, name)
  const git = (cwd: string, ...args: string[]): Promise<string> => gitSync(cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args])
  writeFileSync(join(repo, 'menu.test.ts'), '菜单\n')
  writeFileSync(join(repo, 'list.test.ts'), '列表\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-q', '-m', '测试')
  await createProjectViaUi(page, { name: 'Sigma', repoPath: repo, mainBranch: 'main' })
  const answer = { tests: [{ files: ['menu.test.ts'], reason: '改了菜单的文字，菜单测试断言了它' }, { files: ['list.test.ts'], reason: '列表里也显示菜单' }], skipped: [] }
  writeFileSync(join(app.env.home, '.claude-stub-verify'), JSON.stringify(JSON.stringify(answer)))

  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  const form = page.locator('form.project-settings')
  await form.locator('[data-testid="project-nav-merge"]').click()
  await expect(form.getByTestId('verify-enabled')).toBeDisabled()
  await form.getByTestId('setting-app-merge').setChecked(true)
  await form.getByTestId('merge-checks-commands').fill(`echo 完整检查 >> "${at('ran')}"`)
  await form.getByTestId('verify-enabled').setChecked(true)
  await form.getByTestId('verify-required').fill(`echo 必跑 >> "${at('ran')}"`)
  await form.getByTestId('verify-add-group').click()
  await form.getByLabel('第 1 组测试的名称').fill('单元测试')
  await form.getByLabel('第 1 组测试的文件规则').fill('*.test.ts')
  await form.getByLabel('第 1 组测试的命令').fill(`echo 运行 {files}; while [ -f "${at('hold')}" ]; do sleep 0.1; done; if [ -f "${at('fail')}" ]; then echo " FAIL  menu.test.ts > 甲"; exit 1; fi`)
  await form.getByTestId('verify-editor').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('687-setting') })
  await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect(form.locator('.settings-savebar')).toContainText('✓ 已保存')
  await page.getByRole('button', { name: '返回' }).click()

  const wt = at('task-wt')
  await git(repo, 'worktree', 'add', '-q', '--detach', wt, 'main')
  const requestMerge = async (title: string, file: string): Promise<string> => {
    const id = /TK-\d+/.exec(await architectCall(app, SLUG, 'task_create', { title, body: '## 背景\n\n说明', priority: 'P1', level: 5, selfAssign: true }))?.[0] as string
    const branch = (await page.evaluate(async (t) => (await window.flagship.listTasks()).find((x) => x.id === t)?.branch, id)) as string
    await git(wt, 'switch', '-q', '-c', branch, 'main')
    writeFileSync(join(wt, file), `${title}\n`)
    await git(wt, 'add', file)
    await git(wt, 'commit', '-q', '-m', title)
    await architectCall(app, SLUG, 'merge_request', { taskId: id })
    return id
  }
  const status = (id: string): Promise<string | undefined> => page.evaluate(async (t) => (await window.flagship.listTasks()).find((x) => x.id === t)?.status, id)

  writeFileSync(at('hold'), '')
  const good = await requestMerge('改菜单文字', 'menu.ts')
  // reviewer 停下（空闲满 30 秒）后才开始
  await expect(page.getByTestId('app-merge-line')).toHaveText(`正在验证 ${good} · 运行测试 1/1：单元测试（2 个文件）`, { timeout: 120_000 })
  await page.getByTestId('app-merge-row').click()
  const main = page.getByTestId('app-merge-page')
  await expect(main.getByTestId('verify-current')).toContainText('选了 2 个测试文件')
  await expect(main.getByTestId('verify-log')).toContainText('运行')
  await main.getByTestId('verify-current').getByRole('button', { name: new RegExp(`^${good}`) }).click()
  const section = page.getByTestId('task-verify')
  await section.scrollIntoViewIfNeeded()
  await expect(section.getByTestId('task-verify-summary')).toContainText('运行测试 1/1')
  if ((await section.getByTestId('verify-picks').count()) === 0) await section.getByText('合并前验证', { exact: true }).click()
  await expect(section.getByTestId('verify-picks')).toContainText('菜单测试断言了它')
  await page.screenshot({ path: screenshotPath('687-running'), animations: 'disabled' })

  rmSync(at('hold'))
  await expect.poll(() => status(good), { timeout: 60_000 }).toBe('merged')
  await expect(section.getByTestId('task-verify-summary')).toContainText('通过')
  await section.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('687-passed'), animations: 'disabled' })
  expect(readFileSync(at('ran'), 'utf8')).toBe('必跑\n')
  const root = await page.evaluate((slug) => window.flagship.defaultWorktreeRoot(slug), SLUG)
  expect(existsSync(join(root, 'verify'))).toBe(true)

  writeFileSync(at('fail'), '')
  const bad = await requestMerge('改坏菜单', 'bad.ts')
  await expect.poll(() => status(bad), { timeout: 60_000 }).toBe('rejected')

  await main.getByTestId('verify-memory').click()
  const drawer = page.getByTestId('detail-drawer')
  await expect(drawer).toContainText('验证 agent 的 memory')
  await expect(drawer).toContainText('在这里写选测试的规律')
  await page.screenshot({ path: screenshotPath('687-memory'), animations: 'disabled' })
})
