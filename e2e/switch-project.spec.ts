import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, fillNewProjectInWindow, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 左上角切换项目（TK-253）：选中的项目没在任何窗口打开 → 新开窗口打开它，当前窗口项目不变；
 * 已在另一个窗口打开 → 聚焦那个窗口，不再新开。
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

test('选择没打开的项目：新开窗口打开，原窗口项目不变；再选已打开的项目：不再新开窗口', async () => {
  const { window, electronApp } = app
  // Sigma 先建（在 window 里）；再从 window 的左栏「＋ 新项目」新开窗口建 Tau（TK-299）。
  // 此时 Sigma 在列表里，但没有任何窗口打开它。main = 建 Tau 的窗口（当前打开 Tau）。
  await createProjectViaUi(window, { name: 'Sigma', repoPath: app.env.repoPath })
  const tauOpened = electronApp.waitForEvent('window')
  await window.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const main = await tauOpened
  await expect(main.locator('form.new-project')).toBeVisible({ timeout: 30_000 })
  await fillNewProjectInWindow(main, { name: 'Tau', repoPath: app.env.repoPath })
  const switcher = main.locator('[data-testid="project-switch"]')
  await expect(switcher).toContainText('Tau')
  // 关掉 Sigma 所在的窗口：此后 Sigma 没有任何窗口打开，选它才会新开窗口（与用例前提一致）
  await window.close()
  await expect.poll(() => electronApp.windows().length, { timeout: 10_000 }).toBe(1)
  const before = electronApp.windows().length

  // 从 main 选没打开的 Sigma：新开窗口打开它，main 仍是 Tau
  const winPromise = electronApp.waitForEvent('window')
  await switcher.click()
  await main.locator('[data-testid="project-item-sigma"]').click()
  const win2 = await winPromise
  await win2.waitForLoadState('domcontentloaded')
  await expect(win2.locator('[data-testid="project-switch"]')).toContainText('Sigma', { timeout: 30_000 })
  await expect(switcher).toContainText('Tau')
  expect(electronApp.windows()).toHaveLength(before + 1)
  await win2.screenshot({ path: screenshotPath('30-switch-project-new-window') })

  // Sigma 已在 win2 打开：再从 main 选它，聚焦那个窗口，不再新开
  await switcher.click()
  await main.locator('[data-testid="project-item-sigma"]').click()
  await expect(switcher).toContainText('Tau')
  expect(electronApp.windows()).toHaveLength(before + 1)
})
