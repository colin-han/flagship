import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, expandAdvancedSettings, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 设置页「实验：Jev 路由离线评测」（TK-432）：key 加密保存且不回显；非 flagship 项目 / 无项目时评测按钮禁用并说明原因。 */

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

test('保存 Jev key 后只显示「已设置」，评测按钮受项目限制', async () => {
  const page = app.window
  await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.send('flagship:push:openSettings'))
  await expandAdvancedSettings(page)
  await page.locator('.settings-nav-item', { hasText: '高级与诊断' }).click()
  const box = page.locator('[data-testid="jev-eval"]')
  await expect(box).toBeVisible()
  await expect(box.locator('[data-testid="jev-key-state"]')).toHaveText('未设置')
  await expect(box.locator('[data-testid="jev-run"]')).toBeDisabled()
  // TK-443：模型多选（Jev / Haiku，默认都选）、重复次数默认 3、样本上限默认 200
  await expect(box.locator('[data-testid="jev-model-jev"]')).toBeChecked()
  await expect(box.locator('[data-testid="jev-model-haiku"]')).toBeChecked()
  await expect(box.locator('[data-testid="jev-rounds"]')).toHaveValue('3')
  await expect(box.locator('[data-testid="jev-max-samples"]')).toHaveValue('200')

  await box.locator('[data-testid="jev-key-input"]').fill('synthetic-test-key')
  await box.locator('[data-testid="jev-key-save"]').click()
  await expect(box).toContainText('已加密保存')
  await expect(box.locator('[data-testid="jev-key-state"]')).toHaveText('已设置')
  await expect(box.locator('[data-testid="jev-key-input"]')).toHaveValue('')
  await expect(page.locator('body')).not.toContainText('synthetic-test-key')
  await page.screenshot({ path: screenshotPath('jev-eval-settings') })
})
