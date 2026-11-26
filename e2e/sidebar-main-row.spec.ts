import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 左栏「主入口」行（TK-305）：不再显示异常会话数 / 待决策讨论数徽标，只保留 ⌘E 快捷键提示。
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

test('创建项目 Kappa', async () => {
  await createProjectViaUi(app.window, { name: 'Kappa', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Kappa')
})

test('主入口行没有数字徽标，只保留 ⌘E 快捷键提示', async () => {
  const row = app.window.locator('.main-row')
  await expect(row).toBeVisible()
  await expect(row.locator('.badge')).toHaveCount(0)
  await expect(row.locator('.kbd-hint-row')).toContainText('⌘E')
  await app.window.screenshot({ path: screenshotPath('70-sidebar-main-row') })
})
