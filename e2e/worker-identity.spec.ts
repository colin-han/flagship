import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * Worker 编号 W-n 与显示名（D-56 / TK-291）：左栏显示名 + W-n 弱标签；概览里改显示名（项目内唯一）后各处更新；
 * 新增 worker 表单名字留空时预览自动命名，创建出的名字与预览一致。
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

const rowOf = (role: string) => app.window.locator('.session-row').filter({ has: app.window.locator(`[data-role="${role}"]`) })

test('创建项目 Theta', async () => {
  await createProjectViaUi(app.window, { name: 'Theta', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Theta')
})

test('左栏：显示名为主、W-n 为弱标签', async () => {
  const row = rowOf('worker-1')
  await expect(row.locator('.worker-ref')).toHaveText(/^W-1$/)
  await expect(rowOf('architect')).toContainText('Architect')
  await app.window.screenshot({ path: screenshotPath('80-sidebar-worker-names') })
})

test('概览里改显示名：重名被拦住，改名后左栏立即更新', async () => {
  const page = app.window
  await rowOf('worker-1').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '设置…' }).click()
  const drawer = page.locator('[data-testid="detail-drawer"]')
  await expect(drawer.locator('[data-testid="worker-ref"]')).toHaveText('W-1')
  const input = drawer.locator('[data-testid="display-name-input"]')
  await input.fill('Architect')
  await expect(drawer.locator('[data-testid="display-name-save"]')).toBeDisabled()
  await expect(drawer).toContainText('已被项目内其他会话使用')
  await input.fill('界面组')
  await drawer.locator('[data-testid="display-name-save"]').click()
  await expect(rowOf('worker-1')).toContainText('界面组')
  await expect(rowOf('worker-1').locator('.worker-ref')).toHaveText(/^W-1$/)
  await page.screenshot({ path: screenshotPath('81-display-name-edit') })
  await page.keyboard.press('Escape')
})

test('新增 worker：名字留空时预览自动命名，创建结果与预览一致', async () => {
  const page = app.window
  await page.locator('[data-testid="add-worker"]').click()
  const drawer = page.locator('[data-testid="detail-drawer"]')
  const preview = drawer.locator('[data-testid="worker-name-preview"] b')
  await expect(preview).toBeVisible()
  const auto = (await preview.textContent()) ?? ''
  expect(auto).toMatch(/^W-.+-\d+$/)
  await page.screenshot({ path: screenshotPath('82-add-worker-name-preview') })
  await drawer.getByRole('button', { name: '新增并启动' }).click()
  await expect(page.locator('.session-row', { hasText: auto })).toHaveCount(1)
})
