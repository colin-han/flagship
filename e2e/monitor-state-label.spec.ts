import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 左栏 Monitor 状态文案（TK-316）：脚本在跑、会话没在处理（空闲或休眠）→「监听中」，不再写「运行中」。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目 Lambda', async () => {
  await createProjectViaUi(app.window, { name: 'Lambda', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Lambda')
})

test('脚本在跑、会话未处理：左栏显示「监听中」，不写「运行中」', async () => {
  const page = app.window
  await page.getByRole('button', { name: '新增 Monitor' }).click()
  const form = page.locator('[data-testid="new-monitor-form"]')
  await form.locator('[data-testid="monitor-name-input"]').fill('日志监视')
  // 长时间运行的脚本：保持“脚本在跑”，会话空闲时应显示监听中
  await form.locator('textarea').nth(0).fill('sleep 600')
  await form.locator('textarea').nth(1).fill('出现 ERROR 就建任务')
  await form.getByRole('button', { name: /创建|新增|保存/ }).first().click()
  const row = page.locator('.monitor-row').first()
  await expect(row.locator('.monitor-state')).toHaveText('监听中', { timeout: 30_000 })
  await expect(row.locator('.monitor-state')).not.toHaveText('运行中')
  await page.screenshot({ path: screenshotPath('85-monitor-listening') })
})
