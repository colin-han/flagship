import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 默认 Model Provider 与默认 Profile（TK-332）：设默认 provider、Profile 槽位选「默认 provider」、
 * 设默认 Profile、项目选「默认 Profile」、删除被引用的 Profile 时一键迁移。
 * 内置 claude-official 与种子 Profile「Claude Official」都已存在；自定义 provider 与第二个 Profile 经 IPC 预置。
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

test('预置：创建项目 Nu、自定义 provider claude-through-proxy 与第二个 Profile', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Nu', repoPath: app.env.repoPath })
  await page.evaluate(async () => {
    const api = (window as unknown as { flagship: { updateSettings(p: unknown): Promise<unknown>; getSettings(): Promise<{ settings: { modelProfiles: Record<string, unknown> } }> } }).flagship
    const cur = (await api.getSettings()).settings.modelProfiles
    const slot = (model: string, provider: string): { model: string; modelProvider: string } => ({ model, modelProvider: provider })
    const second = Object.fromEntries(['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'].map((s) => [s, slot('sonnet', 'claude-official')]))
    await api.updateSettings({
      modelProviders: { 'claude-through-proxy': { set: { HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890' }, clear: [], secretKeys: [] } },
      modelProfiles: { ...cur, 'Claude through proxy': second }
    })
  })
})

test('Provider 页：内置 claude-official 默认标「默认」；把 claude-through-proxy 设为默认，徽标随之移动', async () => {
  const page = app.window
  await openSettings()
  await page.locator('.settings-nav-item', { hasText: '模型' }).click()
  await page.locator('[data-testid="models-tab-provider"]').click()
  const official = page.locator('[data-testid="provider-card-claude-official"]')
  const proxy = page.locator('[data-testid="provider-card-claude-through-proxy"]')
  await expect(official.locator('[data-testid="default-provider-badge"]')).toBeVisible()
  await expect(proxy.getByRole('button', { name: '删除' })).toBeEnabled()
  await proxy.locator('[data-testid="provider-set-default"]').click()
  await expect(proxy.locator('[data-testid="default-provider-badge"]')).toBeVisible()
  await expect(official.locator('[data-testid="default-provider-badge"]')).toHaveCount(0)
  await expect(proxy.getByRole('button', { name: '删除' })).toBeDisabled() // 默认 provider 不能删除
  await page.screenshot({ path: screenshotPath('110-default-provider') })
})

test('Profile 页：槽位 provider 第一项是「默认 provider（当前：…）」；设为默认 Profile 出现徽标', async () => {
  const page = app.window
  await page.locator('[data-testid="models-tab-profile"]').click()
  const card = page.locator('[data-testid="model-profile-Claude through proxy"]')
  await card.getByRole('button', { name: '编辑' }).click()
  const editor = page.locator('[data-testid="model-profile-editor"]')
  const mid = editor.locator('tr[data-slot="worker-middle"]')
  const providerSelect = mid.getByLabel('worker-middle 的 Model Provider')
  await expect(providerSelect.locator('option').first()).toHaveText('默认 provider（当前：claude-through-proxy）')
  await providerSelect.selectOption('@default')
  await editor.getByRole('button', { name: '保存' }).click()
  await expect(page.locator('[data-testid="model-profiles-msg"]')).toContainText('已保存 Claude through proxy')
  await expect(card.locator('tr[data-slot="worker-middle"]')).toContainText('默认 provider（当前：claude-through-proxy）')
  // 设为默认 Profile
  await card.getByRole('button', { name: 'Claude through proxy 的更多操作' }).click()
  await page.locator('[data-testid="profile-set-default"]').click()
  await expect(card.locator('[data-testid="default-profile-badge"]')).toBeVisible()
  await page.screenshot({ path: screenshotPath('111-default-profile') })
  await page.getByRole('button', { name: '返回' }).click()
})

test('项目设置：Profile 下拉第一项之一是「默认 Profile（当前：…）」，选它并保存', async () => {
  const page = app.window
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  await page.locator('[data-testid="project-nav-model"]').click()
  const select = page.locator('[data-testid="project-model-profile"]')
  await expect(select.locator('option', { hasText: '默认 Profile（当前：Claude through proxy）' })).toHaveCount(1)
  await select.selectOption('@default')
  await page.locator('form.project-settings').getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.locator('.settings-savebar')).toContainText('已保存')
  await page.screenshot({ path: screenshotPath('112-project-default-profile') })
  await page.keyboard.press('Escape')
})

test('删除被引用的 Profile：默认 Profile 不可删；另一个 Profile 被引用时可一键迁移到默认 Profile', async () => {
  const page = app.window
  // 让项目引用 Claude Official，再把默认 Profile 保持为 Claude through proxy
  await page.evaluate(async () => {
    const api = (window as unknown as { flagship: { updateProjectSettings(p: unknown): Promise<unknown> } }).flagship
    await api.updateProjectSettings({ modelProfile: 'Claude Official' })
  })
  await openSettings()
  await page.locator('.settings-nav-item', { hasText: '模型' }).click()
  await page.locator('[data-testid="models-tab-profile"]').click()
  // 默认 Profile 删除被拒
  await page.locator('[data-testid="model-profile-Claude through proxy"]').getByRole('button', { name: 'Claude through proxy 的更多操作' }).click()
  await page.locator('[data-testid="profile-delete"]').click()
  await expect(page.locator('[data-testid="model-profiles-msg"]')).toContainText('是默认 Profile，不能删除')
  // 被项目引用的 Claude Official：出确认面板，一键迁移后删除
  const official = page.locator('[data-testid="model-profile-Claude Official"]')
  await expect(official.locator('[data-testid="profile-usage"]')).toContainText('被项目 nu 引用')
  await official.getByRole('button', { name: 'Claude Official 的更多操作' }).click()
  await page.locator('[data-testid="profile-delete"]').click()
  const confirm = page.locator('[data-testid="profile-delete-confirm"]')
  await expect(confirm).toContainText('正被项目 nu 引用')
  await page.screenshot({ path: screenshotPath('113-profile-delete-migrate') })
  await confirm.locator('[data-testid="profile-delete-migrate"]').click()
  await expect(page.locator('[data-testid="model-profiles-msg"]')).toContainText('已删除 Claude Official，引用它的项目已改为使用默认 Profile')
  await expect(page.locator('[data-testid="model-profile-Claude Official"]')).toHaveCount(0)
})
