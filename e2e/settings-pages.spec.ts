import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 设置页分页与模型页重组（D-53 / TK-284）：一次只显示一个分区；搜索跨页并注明所属页、点击跳页；
 * 未保存改动切页后仍提示；模型页两个标签（Model Provider 卡片 / Model Profile）；新增 provider 后卡片带 context 与价格。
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

const openSettings = async (): Promise<void> => {
  await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.send('flagship:push:openSettings'))
}

test('分页：一次只显示一个分区，导航切页', async () => {
  const page = app.window
  await openSettings()
  await expect(page.locator('.settings-panel')).toBeVisible()
  await expect(page.locator('.settings-section')).toHaveCount(1)
  await expect(page.locator('.settings-section h3')).toHaveText('通用')
  await page.screenshot({ path: screenshotPath('70-settings-page-general') })
  await page.locator('.settings-nav-item', { hasText: '高级与诊断' }).click()
  await expect(page.locator('.settings-section')).toHaveCount(1)
  await expect(page.locator('.settings-section h3')).toHaveText('高级与诊断')
  await expect(page.getByText('MCP 端口').first()).toBeVisible()
  await page.screenshot({ path: screenshotPath('71-settings-page-advanced') })
})

test('未保存改动切页后仍提示（导航圆点 + 保存栏计数）', async () => {
  const page = app.window
  await page.locator('.settings-nav-item', { hasText: '高级与诊断' }).click()
  await page.locator('.settings-row', { hasText: 'MCP 端口' }).locator('input').fill('4999')
  await page.locator('.settings-nav-item', { hasText: '外观' }).click()
  await expect(page.locator('.settings-section h3')).toHaveText('外观')
  await expect(page.locator('.settings-nav-item', { hasText: '高级与诊断' }).locator('.settings-nav-dot')).toHaveCount(1)
  await expect(page.locator('.settings-savebar-state')).toContainText('1')
  await page.getByRole('button', { name: '放弃' }).click()
  await expect(page.locator('.settings-nav-dot')).toHaveCount(0)
})

test('搜索跨页：结果注明所属页，点击跳到该页', async () => {
  const page = app.window
  await page.locator('.settings-nav-item', { hasText: '通用' }).click()
  await page.getByLabel('搜索设置项').fill('端口')
  const hit = page.locator('[data-testid="settings-result"]', { hasText: 'MCP 端口' })
  await expect(hit).toContainText('高级与诊断')
  await page.screenshot({ path: screenshotPath('72-settings-search') })
  await hit.click()
  await expect(page.locator('.settings-section h3')).toHaveText('高级与诊断')
  await expect(page.getByLabel('搜索设置项')).toHaveValue('')
  await expect(page.locator('.settings-row', { hasText: 'MCP 端口' })).toBeVisible()
})

test('模型页：Model Provider 卡片（套用 GLM 模板新增，带 context 与价格）与 Model Profile 标签', async () => {
  const page = app.window
  await page.locator('.settings-nav-item', { hasText: '模型' }).click()
  await page.locator('[data-testid="models-tab-provider"]').click()
  await page.getByRole('button', { name: /套用 GLM 模板/ }).first().click()
  const card = page.locator('[data-testid="provider-new-card"]')
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: '添加 provider' }).click()
  const saved = page.locator('[data-testid="provider-card-glm"]')
  await expect(saved).toBeVisible()
  await expect(saved.getByText('context 上限与价格')).toBeVisible()
  await expect(saved.locator('textarea.mono').first()).toHaveValue(/glm-4\.7/)
  await page.screenshot({ path: screenshotPath('73-settings-models-provider') })
  await page.locator('[data-testid="models-tab-profile"]').click()
  await expect(page.locator('[data-testid="model-profiles"]')).toBeVisible()
  await expect(page.getByText('默认模型').first()).toBeVisible()
  await page.screenshot({ path: screenshotPath('74-settings-models-profile') })
  // 离开再打开：记住在模型页
  await page.getByRole('button', { name: '返回' }).click()
  await openSettings()
  await expect(page.locator('.settings-section h3')).toHaveText('模型')
  await expect(page.locator('[data-testid="models-tab-profile"]')).toHaveAttribute('aria-selected', 'true')
})
