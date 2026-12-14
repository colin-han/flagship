import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 新建项目页隐藏左右侧边栏（TK-480）：左栏与右栏完全不渲染，中栏占满窗口；
 * 取消 / 返回回到有侧边栏的布局，创建成功后进入新项目时侧边栏照常显示。
 */

let app: AppInstance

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

test('创建第一个项目后侧边栏与右栏照常显示', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Wide', repoPath: app.env.repoPath })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Wide')
  await expect(page.locator('[data-testid="sidebar"]')).toBeVisible()
  await expect(page.locator('[data-testid="board-slot"]')).toBeVisible()
})

test('新建项目页（独立窗口）：左右栏不渲染，中栏占满窗口；主窗口不受影响', async () => {
  const page = app.window
  await expect(page.locator('[data-testid="board-slot"]')).toBeVisible()
  // 已有项目时「新项目」在新窗口打开（Sidebar 的 openNewProjectWindow）
  const opened = app.electronApp.waitForEvent('window')
  await page.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const form = await opened
  await form.waitForLoadState()

  // 左右两栏完全不存在（不是收起、不留把手）
  await expect(form.locator('[data-testid="sidebar"]')).toHaveCount(0)
  await expect(form.locator('[data-testid="board-slot"]')).toHaveCount(0)
  await expect(form.locator('.sidebar-resizer')).toHaveCount(0)
  // 中栏占满窗口宽度
  const width = await form.evaluate(() => window.innerWidth)
  const centerBox = await form.locator('main.center').boundingBox()
  expect(centerBox?.width ?? 0).toBeGreaterThan(width - 4)
  await form.screenshot({ path: screenshotPath('220-new-project-fullwidth') })

  // 主窗口的布局不变
  await expect(page.locator('[data-testid="sidebar"]')).toBeVisible()
  await expect(page.locator('[data-testid="board-slot"]')).toBeVisible()
  await form.close()
})
