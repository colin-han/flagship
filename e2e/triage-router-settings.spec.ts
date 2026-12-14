import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, expandAdvancedSettings, launchApp, openSettingsViaPush, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 设置页「triage 路由」（TK-467）：Haiku 会话（默认）/ Jev 二选一与置信度阈值；没有 key 时提示；写入 settings.json。 */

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

const saved = async (): Promise<{ triageRouter?: string; jevConfidence?: number }> => JSON.parse(await readFile(join(app.env.dataDir, 'settings.json'), 'utf8')) as { triageRouter?: string; jevConfidence?: number }

test('triage 路由：默认 Haiku；选 Jev 显示阈值与第三方提示，无 key 时提示；保存写入 settings.json，改回清除', async () => {
  const page = app.window
  await openSettingsViaPush(app)
  await expandAdvancedSettings(page)
  await page.locator('.settings-nav-item', { hasText: '会话' }).click()
  const select = page.locator('[data-testid="settings-triage-router"]')
  await expect(select).toHaveValue('haiku')
  await expect(page.locator('[data-testid="settings-jev-confidence"]')).toBeDisabled()
  await expect(page.locator('[data-testid="settings-triage-router-nokey"]')).toHaveCount(0)

  await select.selectOption('jev')
  await expect(page.locator('[data-testid="settings-jev-confidence"]')).toBeEnabled()
  await expect(page.locator('[data-testid="settings-triage-router-nokey"]')).toBeVisible()
  await expect(page.locator('[data-setting-id="triageRouter"]')).toContainText('TypeSafe')
  await page.locator('[data-testid="settings-jev-confidence"]').fill('0.9')
  await page.screenshot({ path: screenshotPath('192-triage-router-settings') })
  await page.getByRole('button', { name: '保存表单设置' }).click()
  await expect.poll(saved).toMatchObject({ triageRouter: 'jev', jevConfidence: 0.9 })
  await expect(page.getByText('已保存，已生效。')).toBeVisible() // 等界面用保存后的视图刷新表单，再继续编辑

  // 越界阈值被拒
  await page.locator('[data-testid="settings-jev-confidence"]').fill('0.2')
  await page.getByRole('button', { name: '保存表单设置' }).click()
  await expect(page.locator('[data-setting-id="triageRouter"] .field-error')).toContainText('0.5')
  await page.screenshot({ path: screenshotPath('193-triage-router-error') })

  // 改回 Haiku：键被清除
  await page.locator('[data-testid="settings-jev-confidence"]').fill('')
  await select.selectOption('haiku')
  await page.getByRole('button', { name: '保存表单设置' }).click()
  await expect.poll(saved).not.toHaveProperty('triageRouter')
  await expect.poll(saved).not.toHaveProperty('jevConfidence')
})
