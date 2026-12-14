import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 左栏「＋ 新项目」（TK-299）：已打开项目的窗口点它，新开一个窗口并直接进入新建项目表单（与 ⇧⌘N 相同），原窗口不变。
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

test('创建项目 Iota', async () => {
  await createProjectViaUi(app.window, { name: 'Iota', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Iota')
})

test('已打开项目的窗口点「＋ 新项目」：新开窗口直接进入新建项目（建项目助手），原窗口不变', async () => {
  const main = app.window
  const before = app.electronApp.windows().length
  const opened = app.electronApp.waitForEvent('window')
  await main.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const newWin: Page = await opened
  await newWin.waitForLoadState('domcontentloaded')
  expect(app.electronApp.windows().length).toBe(before + 1)
  // 渲染端打开表单后会清掉 #new-project（applyStartupIntent），所以以表单可见为准
  // 「＋ 新项目」默认进入建项目助手（TK-472）
  await expect(newWin.getByTestId('setup-assistant')).toBeVisible({ timeout: 30_000 })
  await newWin.screenshot({ path: screenshotPath('60-new-project-window') })
  // 原窗口仍是 Iota 项目，没有被表单替换
  await expect(main.locator('[data-testid="project-switch"]')).toContainText('Iota')
  await expect(main.locator('input[placeholder="例如 Flagship"]')).toHaveCount(0)
  await newWin.close()
})
