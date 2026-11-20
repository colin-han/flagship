import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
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
  // Sigma 先建、再在同一窗口建 Tau：此时 Sigma 在列表里，但没有任何窗口打开它
  await createProjectViaUi(window, { name: 'Sigma', repoPath: app.env.repoPath })
  await createProjectViaUi(window, { name: 'Tau', repoPath: app.env.repoPath })
  const switcher = window.locator('[data-testid="project-switch"]')
  await expect(switcher).toContainText('Tau')

  const winPromise = electronApp.waitForEvent('window')
  await switcher.click()
  await window.locator('[data-testid="project-item-sigma"]').click()
  const win2 = await winPromise
  await win2.waitForLoadState('domcontentloaded')
  await expect(win2.locator('[data-testid="project-switch"]')).toContainText('Sigma', { timeout: 30_000 })
  // 原窗口保持 Tau
  await expect(switcher).toContainText('Tau')
  expect(electronApp.windows()).toHaveLength(2)
  await win2.screenshot({ path: screenshotPath('30-switch-project-new-window') })

  // Sigma 已在 win2 打开：再从原窗口选它，聚焦那个窗口，不再新开
  await switcher.click()
  await window.locator('[data-testid="project-item-sigma"]').click()
  await expect(switcher).toContainText('Tau')
  expect(electronApp.windows()).toHaveLength(2)
})
