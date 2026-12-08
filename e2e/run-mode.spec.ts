import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 运行模式（TK-365）：左栏底部与设置页「任务与巡检」各有一个三选一（默认 / 贫穷 / 效率），两处同步，写入 settings.json。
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

const savedMode = async (): Promise<string | undefined> => {
  const raw = JSON.parse(await readFile(join(app.env.dataDir, 'settings.json'), 'utf8')) as { runMode?: string }
  return raw.runMode
}

test('左栏切换运行模式：写入 settings.json，设置页同步显示；设置页修改后左栏同步', async () => {
  const page = app.window
  const sidebarSwitch = page.locator('[data-testid="run-mode-switch"]')
  await expect(sidebarSwitch).toHaveValue('default')
  await sidebarSwitch.selectOption('poor')
  await expect(sidebarSwitch).toHaveValue('poor')
  await expect.poll(savedMode).toBe('poor')
  await page.screenshot({ path: screenshotPath('80-run-mode-sidebar') })

  await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.send('flagship:push:openSettings'))
  await expect(page.locator('.settings-panel')).toBeVisible()
  await page.locator('.settings-nav-item', { hasText: '任务与巡检' }).click()
  const settingsSelect = page.locator('[data-testid="settings-run-mode"]')
  await expect(settingsSelect).toHaveValue('poor')
  await expect(page.locator('[data-testid="run-mode-table"] tr.current')).toHaveAttribute('data-mode', 'poor')
  await settingsSelect.selectOption('efficiency')
  await page.getByRole('button', { name: '保存表单设置' }).click()
  await expect(sidebarSwitch).toHaveValue('efficiency')
  await expect.poll(savedMode).toBe('efficiency')
  await page.screenshot({ path: screenshotPath('81-run-mode-settings') })

  // 改回默认：settings.json 里不再保留该键
  await sidebarSwitch.selectOption('default')
  await expect.poll(savedMode).toBeUndefined()
})
