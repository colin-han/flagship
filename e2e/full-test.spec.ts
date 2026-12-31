import { expect, test } from '@playwright/test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, openChecksAdvanced, type AppInstance } from './helpers/app'
import { architectCall } from './helpers/archive'
import { screenshotPath } from './helpers/env'
import { gitSync } from './helpers/git'

/** 全量测试（D-163）：设置、左栏的行与页面、手动开始和取消、失败后建修复任务、阶段被挡住。 */

test.describe.configure({ mode: 'serial' })

let app: AppInstance
const SLUG = 'rho'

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

const flag = (name: string): string => join(app.env.root, `full-${name}`)
const line = () => app.window.getByTestId('full-test-line')
const start = () => app.window.getByTestId('full-test-start').click()

test('设置命令后左栏出现「全量测试」；开始、取消、通过', async () => {
  test.setTimeout(180_000)
  const page = app.window
  await createProjectViaUi(page, { name: 'Rho', repoPath: app.env.repoPath, mainBranch: 'main' })
  await expect(page.getByTestId('full-test-row')).toHaveCount(0)
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  const form = page.locator('form.project-settings')
  await form.locator('[data-testid="project-nav-merge"]').click()
  await openChecksAdvanced(form)
  await form.getByTestId('full-test-add').click()
  const command = `echo 开始测试; while [ -f "${flag('hold')}" ]; do sleep 0.1; done; if [ -f "${flag('fail')}" ]; then echo " FAIL  tests/a.test.ts > 甲"; exit 1; fi`
  await form.getByLabel('全量测试第 1 条命令', { exact: true }).fill(command)
  await form.getByLabel('全量测试第 1 条的重跑命令').fill(`echo 重跑 {files}; ${command}`)
  await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect(form.locator('.settings-savebar')).toContainText('✓ 已保存')
  await page.getByRole('button', { name: '返回' }).click()

  await expect(line()).toHaveText('还没跑过')
  writeFileSync(flag('hold'), '')
  await line().click()
  await start()
  await expect(line()).toHaveText('#1（手动）· 第 1/1 条', { timeout: 60_000 })
  await expect(page.getByTestId('full-test-log')).toContainText('开始测试')
  await page.screenshot({ path: screenshotPath('685-running') })
  await page.getByTestId('full-test-cancel').click()
  await expect(line()).toHaveText('还没跑过', { timeout: 30_000 })

  rmSync(flag('hold'))
  await start()
  await expect(line()).toHaveText('上次通过', { timeout: 60_000 })
  const root = await page.evaluate((slug) => window.flagship.defaultWorktreeRoot(slug), SLUG)
  expect(existsSync(join(root, 'full-test'))).toBe(true)
})

test('稳定失败：建 P0 修复任务并列在页面上；这时阶段不能完成', async () => {
  test.setTimeout(180_000)
  const page = app.window
  writeFileSync(flag('fail'), '')
  await start()
  await expect(line()).toHaveText('上次没通过：稳定失败 1 个', { timeout: 60_000 })
  const fix = (await page.evaluate(() => window.flagship.listTasks())).find((t) => t.testFix)
  expect(fix).toMatchObject({ priority: 'P0', testFix: { kind: 'stable', tests: ['tests/a.test.ts > 甲'] } })
  await expect(page.getByTestId('full-test-page')).toContainText(fix?.id as string)
  await page.screenshot({ path: screenshotPath('685-failed') })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.screenshot({ path: screenshotPath('685-failed-light') })
  await page.emulateMedia({ colorScheme: 'dark' })

  const p = /P-\d+/.exec(await architectCall(app, SLUG, 'phase_create', { title: '第一步', goal: '能用', status: 'active' }))?.[0]
  writeFileSync(join(app.env.repoPath, 'next.txt'), 'x\n')
  await gitSync(app.env.repoPath, ['add', 'next.txt'])
  await gitSync(app.env.repoPath, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'next'])
  await expect(architectCall(app, SLUG, 'phase_update', { id: p, status: 'done' })).rejects.toThrow(fix?.id as string)
  expect((await page.evaluate(() => window.flagship.listTasks())).find((t) => t.id === fix?.id)?.phase).toBe(p)
})

test('发布横幅：显示上次全量通过后又合入几个任务，可以先跑一次', async () => {
  const page = app.window
  const push = (channel: string, payload: unknown): Promise<void> =>
    app.electronApp.evaluate(({ BrowserWindow }, m) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send(m.channel, m.payload)), { channel, payload })
  rmSync(flag('fail'))
  await push('flagship:push:releaseStatus', { phase: 'available', ahead: 3, branch: 'develop', releaseBranch: 'main' })
  await push('flagship:push:fullTest', { configured: true, everPassed: true, mergedSincePass: 3 })
  await page.getByTestId('titlebar-badge-release').click()
  await expect(page.getByTestId('release-full-test')).toContainText('又合入了 3 个任务')
  await page.screenshot({ path: screenshotPath('685-release') })
  await page.getByTestId('release-test-first').click()
  await expect(line()).toHaveText('上次通过', { timeout: 60_000 })
})
