import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 左栏分组标题（TK-321）：WORKER / INFRA 标题右侧不再显示“有会话正在忙碌”的黄点，只保留会话数与异常数徽标。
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

test('创建项目 Theta', async () => {
  await createProjectViaUi(app.window, { name: 'Theta', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Theta')
})

test('WORKER / INFRA 分组标题不显示忙碌黄点，保留会话数', async () => {
  const page = app.window
  for (const group of ['worker', 'infra'] as const) {
    const head = page.locator(`[data-testid="group-head-${group}"]`)
    await expect(head).toBeVisible()
    await expect(head.locator('.dot-busy')).toHaveCount(0)
    await expect(head.locator('.count')).toBeVisible()
  }
  await page.locator('.sidebar').screenshot({ path: screenshotPath('88-group-head-no-busy-dot') })
})
