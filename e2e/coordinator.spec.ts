import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 跨项目协调者（docs/requirements/coordinator.md）：总开关、总览与项目窗口两处对话、编号跳转、草稿不丢、memory。claude 用 stub。 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
  const dir = join(app.env.dataDir, 'projects', 'kappa', 'tasks')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'TK-1-seed.md'),
    ['---', 'id: "TK-1"', 'title: "导出报表"', 'status: "review"', 'priority: "P2"', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')
  )
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const openOverview = async (): Promise<Page> => {
  const opened = app.electronApp.waitForEvent('window')
  await app.electronApp.evaluate(({ Menu }) => {
    const item = (Menu.getApplicationMenu()?.items ?? []).flatMap((i) => i.submenu?.items ?? []).find((i) => i.label === '总览')
    if (!item) throw new Error('找不到菜单项 总览')
    item.click()
  })
  const page = await opened
  await expect(page.getByTestId('overview')).toBeVisible({ timeout: 30_000 })
  return page
}

const ask = async (page: Page, text: string): Promise<void> => {
  await page.getByTestId('coordinator-input').fill(text)
  await page.getByTestId('coordinator-input').press('Enter')
}

test('默认关闭：两处都没有入口', async () => {
  await createProjectViaUi(app.window, { name: 'Kappa', repoPath: app.env.repoPath })
  await expect(app.window.getByTestId('open-overview')).toBeVisible()
  await expect(app.window.getByTestId('open-coordinator')).toHaveCount(0)
  const overview = await openOverview()
  await expect(overview.locator('[data-testid="overview-project-kappa"]')).toBeVisible({ timeout: 30_000 })
  await overview.keyboard.press('Meta+Shift+KeyE')
  await expect(overview.getByTestId('coordinator')).toHaveCount(0)
  await expect(overview.getByTestId('overview-open-coordinator')).toHaveCount(0)
  await overview.close()
})

test('打开开关 → 在总览里提问 → 收到回答 → 点编号跳到项目', async () => {
  const main = app.window
  await main.getByTestId('open-settings').click()
  const byCoordinator = main.locator('[data-setting-id="coordinatorResources"] input')
  await expect(byCoordinator).toBeDisabled() // 要先打开协调者
  await main.locator('[data-setting-id="coordinator"] input').check()
  await expect(byCoordinator).toBeEnabled()
  await expect(byCoordinator).not.toBeChecked()
  await main.screenshot({ path: 'test-results/screenshots/coordinator-resources-setting.png' })
  await main.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect.poll(() => main.evaluate(async () => (await (globalThis as unknown as { flagship: { getSettings(): Promise<{ settings: { coordinator?: boolean } }> } }).flagship.getSettings()).settings.coordinator)).toBe(true)

  const overview = await openOverview()
  await expect(overview.getByTestId('coordinator')).toBeVisible()
  await overview.getByTestId('coordinator-close').click()
  await expect(overview.getByTestId('coordinator')).toHaveCount(0)
  await overview.keyboard.press('Meta+Shift+KeyE')
  await expect(overview.getByTestId('coordinator-input')).toBeFocused()
  await ask(overview, '/tool task_get {"project":"kappa","id":"TK-1"}')
  await expect(overview.getByTestId('coordinator-input')).toHaveValue('')
  const link = overview.locator('[data-testid="coordinator-msg-assistant"] a[data-ref="kappa/TK-1"]')
  await expect(link).toBeVisible({ timeout: 30_000 })
  await overview.screenshot({ path: screenshotPath('630-coordinator-overview') })

  // 没发出去的草稿在总览自动关闭后还在
  await overview.getByTestId('coordinator-input').fill('没写完的问题')
  const closed = overview.waitForEvent('close')
  await link.click().catch(() => undefined)
  await closed
  await expect(main.getByTestId('detail-drawer')).toContainText('导出报表', { timeout: 30_000 })
})

test('项目窗口左栏底部也能打开：同一段对话、草稿还在、点编号不会关掉面板', async () => {
  const main = app.window
  await main.keyboard.press('Meta+Shift+KeyE')
  await expect(main.getByTestId('coordinator-input')).toBeFocused()
  await main.getByTestId('coordinator-close').click()
  await expect(main.getByTestId('coordinator-pane')).toHaveCount(0)
  await main.getByTestId('open-coordinator').click()
  await expect(main.getByTestId('coordinator-pane')).toBeVisible()
  await expect(main.getByTestId('coordinator-input')).toHaveValue('没写完的问题')
  await expect(main.locator('[data-testid="coordinator-msg-assistant"] a[data-ref="kappa/TK-1"]')).toBeVisible()
  await ask(main, '你好')
  await expect(main.getByTestId('coordinator-msg-assistant').last()).toContainText('收到：你好', { timeout: 30_000 })
  await main.getByTestId('coordinator-input').fill('又一句草稿')
  await main.locator('[data-testid="coordinator-msg-assistant"] a[data-ref="kappa/TK-1"]').click()
  await expect(main.getByTestId('coordinator-input')).toHaveValue('又一句草稿')
  await main.screenshot({ path: screenshotPath('630-coordinator-project') })
})

test('能看和改 memory 与模型', async () => {
  const main = app.window
  await main.getByTestId('coordinator-config-toggle').click()
  await expect(main.getByTestId('coordinator-slot')).toHaveValue('worker-middle')
  await main.getByTestId('coordinator-slot').selectOption('worker-low')
  await main.getByTestId('coordinator-memory-edit').click()
  await main.getByTestId('coordinator-memory-editor').fill('回答先说结论')
  await main.getByTestId('coordinator-memory-save').click()
  await expect(main.getByTestId('coordinator-memory')).toContainText('回答先说结论')
  await expect.poll(() => main.evaluate(async () => (await (globalThis as unknown as { flagship: { getSettings(): Promise<{ settings: { coordinatorSlot?: string } }> } }).flagship.getSettings()).settings.coordinatorSlot)).toBe('worker-low')
  await main.screenshot({ path: screenshotPath('630-coordinator-config') })
  await main.getByTestId('coordinator-config-toggle').click()
  await ask(main, '/tool memory_get {}')
  await expect(main.getByTestId('coordinator-msg-assistant').last()).toContainText('version:', { timeout: 30_000 })
})

test('关掉开关：入口和面板都消失，重新打开后对话还在', async () => {
  const main = app.window
  const set = (v: boolean | null): Promise<unknown> => main.evaluate((x) => (globalThis as unknown as { flagship: { updateSettings(p: unknown): Promise<unknown> } }).flagship.updateSettings({ coordinator: x }), v)
  await set(null)
  await expect(main.getByTestId('coordinator-pane')).toHaveCount(0)
  await expect(main.getByTestId('open-coordinator')).toHaveCount(0)
  await set(true)
  await main.getByTestId('open-coordinator').click()
  await expect(main.getByTestId('coordinator-msg-user').first()).toContainText('/tool task_get')
})
