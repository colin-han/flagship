import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, expandAdvancedSettings, launchApp, type AppInstance, openSettingsViaPush } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 设置页「Jev API key」（triage 路由用）：key 加密保存且不回显；评测入口已删除（TK-486）。 */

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

test('保存 Jev key 后只显示「已设置」，没有评测入口', async () => {
  const page = app.window
  await openSettingsViaPush(app)
  await expandAdvancedSettings(page)
  await page.locator('.settings-nav-item', { hasText: '高级与诊断' }).click()
  const box = page.locator('[data-testid="jev-key"]')
  await expect(box).toBeVisible()
  await expect(box.locator('[data-testid="jev-key-state"]')).toHaveText('未设置')
  await expect(page.locator('[data-testid="jev-run"]')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText('离线评测')

  await box.locator('[data-testid="jev-key-input"]').fill('synthetic-test-key')
  await box.locator('[data-testid="jev-key-save"]').click()
  await expect(box).toContainText('已加密保存')
  await expect(box.locator('[data-testid="jev-key-state"]')).toHaveText('已设置')
  await expect(box.locator('[data-testid="jev-key-input"]')).toHaveValue('')
  await expect(page.locator('body')).not.toContainText('synthetic-test-key')
  await page.screenshot({ path: screenshotPath('486-jev-key-settings') })
})
