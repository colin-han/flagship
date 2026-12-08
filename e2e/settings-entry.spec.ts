import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 设置入口与分区整理（TK-456）：左栏「设置」按钮、模型页说明与互链、常用 / 高级两级、运行模式表格。 */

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

test('左栏底部「设置」按钮打开全局设置；常用页没有开发者向条目，高级默认折叠', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Entry', repoPath: app.env.repoPath })
  const btn = page.locator('[data-testid="open-settings"]')
  await expect(btn).toBeVisible()
  await expect(btn).toHaveAttribute('aria-label', '设置')
  await page.screenshot({ path: screenshotPath('187-sidebar-footer-settings') })
  await btn.click()
  await expect(page.locator('.settings-panel')).toBeVisible()
  // 高级默认折叠：会话 / 高级与诊断 / 手机远程 不在导航里
  await expect(page.locator('[data-testid="settings-advanced-toggle"]')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.settings-nav-item', { hasText: '高级与诊断' })).toHaveCount(0)
  // 常用页里没有签名 / app 自身项目 / claude 路径
  await page.locator('.settings-nav-item', { hasText: '更新与发布' }).click()
  await expect(page.locator('[data-setting-id="signing"]')).toHaveCount(0)
  await expect(page.locator('[data-setting-id="selfProject"]')).toHaveCount(0)
  await expect(page.locator('[data-setting-id="releaseBranch"]')).toHaveCount(0)
  // 展开高级后能找到它们
  await page.locator('[data-testid="settings-advanced-toggle"]').click()
  await page.locator('.settings-nav-item', { hasText: '高级与诊断' }).click()
  await expect(page.locator('[data-setting-id="signing"]')).toBeVisible()
  await expect(page.locator('[data-setting-id="selfProject"]')).toBeVisible()
  await expect(page.locator('[data-setting-id="claudePath"]')).toBeVisible()
  await page.screenshot({ path: screenshotPath('188-settings-advanced-expanded') })
})

test('运行模式说明是完整的表格（模式 × H / M / L），当前模式高亮', async () => {
  const page = app.window
  await page.locator('.settings-nav-item', { hasText: '任务与巡检' }).click()
  const table = page.locator('[data-testid="run-mode-table"]')
  await expect(table).toBeVisible()
  await expect(table.locator('tbody tr')).toHaveCount(3)
  await expect(table.locator('tr[data-mode="default"]')).toContainText('1–2 级')
  await expect(table.locator('tr[data-mode="poor"]')).toContainText('1 级')
  await expect(table.locator('tr.current')).toHaveAttribute('data-mode', 'default')
  await page.screenshot({ path: screenshotPath('189-settings-run-mode-table') })
})

test('模型页顶部说明与项目设置模型页互相跳转', async () => {
  const page = app.window
  await page.locator('.settings-nav-item', { hasText: '模型' }).click()
  await expect(page.locator('[data-testid="models-note"]')).toContainText('只用官方 Claude 登录时无需配置')
  await page.screenshot({ path: screenshotPath('190-settings-models-note') })
  await page.locator('[data-testid="goto-project-models"]').click()
  const form = page.locator('form.project-settings')
  await expect(form).toBeVisible()
  await expect(form.locator('[data-testid="project-models-note"]')).toBeVisible()
  await page.screenshot({ path: screenshotPath('191-project-settings-models-link') })
  await form.locator('[data-testid="goto-global-models"]').click()
  await expect(page.locator('.settings-panel')).toBeVisible()
  await expect(page.locator('[data-testid="models-tab-profile"]')).toHaveAttribute('aria-selected', 'true')
})
