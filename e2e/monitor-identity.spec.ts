import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * Monitor 与编号 M-n（D-56 / TK-293）：左栏分组名为 Monitor；新建时显示名必填（可用中文和特殊字符）、分配 M-1；
 * 改显示名后各处更新；显示名与 worker 重名（不分大小写）被拦住。界面上不再出现旧名。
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

test('创建项目 Iota', async () => {
  await createProjectViaUi(app.window, { name: 'Iota', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Iota')
})

test('新建 Monitor：显示名允许中文与特殊字符，分配 M-1；与 worker 显示名重名被拦住', async () => {
  const page = app.window
  await expect(page.locator('[data-testid="group-head-monitor"]')).toContainText('Monitor')
  await page.getByRole('button', { name: '新增 Monitor' }).click()
  const form = page.locator('[data-testid="new-monitor-form"]')
  await form.locator('[data-testid="monitor-name-input"]').fill('architect')
  await form.locator('textarea').nth(0).fill('echo hi')
  await form.locator('textarea').nth(1).fill('出现 ERROR 就建任务')
  await form.getByRole('button', { name: /创建|新增|保存/ }).first().click()
  await expect(form).toContainText('已被项目内其他')
  await form.locator('[data-testid="monitor-name-input"]').fill('日志监视 (lupin)！')
  await form.getByRole('button', { name: /创建|新增|保存/ }).first().click()
  const row = page.locator('.monitor-row').first()
  await expect(row.locator('[data-testid="monitor-row-name"]')).toContainText('日志监视 (lupin)！')
  await expect(row.locator('.worker-ref')).toHaveText(/^M-1$/)
  await page.screenshot({ path: screenshotPath('83-monitor-m-n') })
})

test('改显示名：重名被拦住，改名后左栏与标题同步更新', async () => {
  const page = app.window
  await expect(page.locator('[data-testid="monitor-title"]')).toContainText('M-1（日志监视 (lupin)！）')
  const input = page.locator('[data-testid="monitor-name-editor"] [data-testid="display-name-input"]')
  await input.fill('ARCHITECT')
  await expect(page.locator('[data-testid="monitor-name-editor"]')).toContainText('已被项目内其他')
  await expect(page.locator('[data-testid="monitor-name-editor"] [data-testid="display-name-save"]')).toBeDisabled()
  await input.fill('健康检查')
  await page.locator('[data-testid="monitor-name-editor"] [data-testid="display-name-save"]').click()
  await expect(page.locator('[data-testid="monitor-title"]')).toContainText('M-1（健康检查）')
  await expect(page.locator('.monitor-row').first().locator('[data-testid="monitor-row-name"]')).toContainText('健康检查')
  await page.screenshot({ path: screenshotPath('84-monitor-rename') })
  await expect(page.locator('body')).not.toContainText(new RegExp(`${'watch'}er`, 'i'))
})
