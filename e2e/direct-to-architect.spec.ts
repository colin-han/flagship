import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 消息直达 Architect（TK-555）：打开开关 → 左栏不再显示 triage / task-manager → 发消息 → 时间线显示送给 Architect。 */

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

test('打开开关后停用两个角色，消息由 app 直接送给 Architect；关闭后恢复', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Delta', repoPath: app.env.repoPath })
  const rowOf = (role: string) => page.locator('.session-row').filter({ has: page.locator(`[data-role="${role}"]`) })
  const infra = page.getByTestId('group-head-infra')
  await expect(infra).toBeVisible({ timeout: 30_000 })
  if ((await infra.getAttribute('aria-expanded')) !== 'true') await infra.click()
  await expect(rowOf('triage')).toBeVisible({ timeout: 30_000 })
  await expect(rowOf('task-manager')).toBeVisible()

  const toggle = async (on: boolean): Promise<void> => {
    await page.getByRole('button', { name: '项目菜单' }).click()
    await page.getByText('项目设置', { exact: true }).click()
    const form = page.locator('form.project-settings')
    await form.locator('[data-testid="project-nav-sleep"]').click()
    await form.getByTestId('setting-direct-to-architect').setChecked(on)
    if (on) await page.screenshot({ path: screenshotPath('555-direct-setting') })
    await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
    await expect(form.locator('.settings-savebar')).toContainText('✓ 已保存')
    await page.getByRole('button', { name: '返回' }).click()
    await expect(form).toHaveCount(0)
  }

  await toggle(true)
  await expect(rowOf('triage')).toHaveCount(0)
  await expect(rowOf('task-manager')).toHaveCount(0)
  await expect(rowOf('reviewer')).toBeVisible()
  await expect(page.getByTestId('group-subtitle-infra')).toHaveText('合并')

  const box = page.locator('.composer textarea')
  await box.fill('把按钮改成蓝色')
  await box.press('Meta+Enter')
  const row = page.locator('.event.ev-user', { hasText: '把按钮改成蓝色' })
  await expect(row.locator('.route-badges')).toContainText('→ architect', { timeout: 30_000 })
  await expect(row.locator('[data-testid="input-status"]')).toContainText('architect')
  await page.screenshot({ path: screenshotPath('555-direct-timeline') })

  await toggle(false)
  await expect(rowOf('triage')).toBeVisible()
  await expect(rowOf('task-manager')).toBeVisible()
})
