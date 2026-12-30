import { writeFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance, openSettingsViaPush } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 智能 Profile（TK-333）：设置页新建智能 Profile 并编辑映射 → 项目引用它 → 按当前网关弹出确认框（已有映射形态）→ 确认后会话恢复；
 * 网关变化（模拟：改 FLAGSHIP_GATEWAY_FILE）→ 会话暂停、左栏显示「等待网络确认」→ 没有映射的形态里选静态 Profile → 确认后保存映射。
 */

let app: AppInstance
const gatewayFile = (): string => app.env.launchEnv.FLAGSHIP_GATEWAY_FILE as string
const setGateway = async (gw: { ip: string; mac?: string; interface?: string } | null): Promise<void> => writeFile(gatewayFile(), JSON.stringify(gw))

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

// 网络确认时若没有可见窗口会打开总览窗口：按 URL 找到主窗口再发（不能取第一个窗口）
const openSettings = (): Promise<void> => openSettingsViaPush(app)

test('预置：项目 Xi、第二个静态 Profile「家里」、当前网关 10.0.0.1', async () => {
  const page = app.window
  await setGateway({ ip: '10.0.0.1', mac: '02:00:5e:10:00:f9', interface: 'en0' })
  await createProjectViaUi(page, { name: 'Xi', repoPath: app.env.repoPath })
  await page.evaluate(async () => {
    const api = (window as unknown as { flagship: { updateSettings(p: unknown): Promise<unknown>; getSettings(): Promise<{ settings: { modelProfiles: Record<string, unknown> } }> } }).flagship
    const cur = (await api.getSettings()).settings.modelProfiles
    const home = Object.fromEntries(['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'].map((s) => [s, { model: 'haiku', modelProvider: 'claude-official' }]))
    await api.updateSettings({ modelProfiles: { ...cur, 家里: home } })
  })
})

test('设置页：新建 Profile → 智能 Profile，填映射（IP + MAC → 静态 Profile）并保存', async () => {
  const page = app.window
  await openSettings()
  await page.locator('.settings-nav-item', { hasText: '模型' }).click()
  await page.locator('[data-testid="models-tab-profile"]').click()
  // PopMenu 遇滚动即关闭：先把按钮滚进视野，再点开菜单（点击自带的滚动事件晚到会关掉菜单）
  const add = page.locator('[data-testid="profile-add"]')
  await add.scrollIntoViewIfNeeded()
  await expect(async () => {
    await add.click()
    await page.locator('[data-testid="profile-add-smart"]').click({ timeout: 2000 })
  }).toPass({ timeout: 15_000 })
  const editor = page.locator('[data-testid="smart-profile-editor"]')
  await expect(editor).toBeVisible()
  await editor.getByLabel('智能 Profile 名').fill('通勤')
  const row = editor.locator('[data-testid="smart-rules"] tbody tr').first()
  await row.getByLabel('网关 IP').fill('10.0.0.1')
  await row.getByLabel('网关 MAC').fill('02:00:5E:10:00:F9')
  await row.getByLabel('静态 Profile').selectOption('Claude Official')
  await page.screenshot({ path: screenshotPath('120-smart-profile-editor') })
  await editor.locator('[data-testid="smart-save"]').click()
  await expect(page.locator('[data-testid="smart-profiles-msg"]')).toContainText('已保存智能 Profile 通勤')
  const card = page.locator('[data-testid="smart-profile-通勤"]')
  await expect(card.locator('[data-testid="smart-rules"]')).toContainText('02:00:5e:10:00:f9')
  await expect(card.locator('[data-testid="smart-current"]')).toContainText('还没有项目使用它')
  await page.getByRole('button', { name: '返回' }).click()
})

test('项目引用智能 Profile：下拉带「智能」标识；按当前网关弹出已有映射的确认框，确认后会话恢复', async () => {
  const page = app.window
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  await page.locator('[data-testid="project-nav-model"]').click()
  const select = page.locator('[data-testid="project-model-profile"]')
  await expect(select.locator('option', { hasText: '通勤（智能）' })).toHaveCount(1)
  await select.selectOption('通勤')
  await page.locator('form.project-settings').getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.locator('.settings-savebar')).toContainText('已保存')
  await page.getByRole('button', { name: '返回' }).click()

  const dialog = page.locator('[data-testid="network-confirm"]')
  await expect(dialog).toBeVisible({ timeout: 20_000 })
  await expect(dialog).toHaveAttribute('data-mode', 'mapped')
  await expect(dialog.locator('[data-testid="network-gateway"]')).toContainText('10.0.0.1')
  await expect(dialog.locator('[data-testid="network-gateway"]')).toContainText('02:00:5e:10:00:f9')
  await expect(dialog.locator('[data-testid="network-slots"] tbody tr')).toHaveCount(6)
  await expect(page.locator('[data-testid="network-hold"]').first()).toBeVisible()
  await page.screenshot({ path: screenshotPath('121-network-confirm-mapped') })
  await dialog.locator('[data-testid="network-confirm-ok"]').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('[data-testid="network-hold"]')).toHaveCount(0)
})

test('网关变化（未取到 MAC 的新网络）：会话暂停，选择静态 Profile 确认后保存映射并恢复', async () => {
  const page = app.window
  await setGateway({ ip: '192.168.1.1', interface: 'en0' })
  const dialog = page.locator('[data-testid="network-confirm"]')
  await expect(dialog).toBeVisible({ timeout: 20_000 })
  await expect(dialog).toHaveAttribute('data-mode', 'choose')
  await expect(dialog.locator('[data-testid="network-gateway"]')).toContainText('192.168.1.1')
  await expect(dialog.locator('[data-testid="network-gateway"]')).toContainText('未取到 MAC')
  await expect(dialog.locator('[data-testid="network-gateway"]')).toContainText('Claude Official') // 之前使用
  await expect(page.locator('[data-testid="network-hold"]').first()).toBeVisible()
  await dialog.locator('[data-testid="network-choice"]').selectOption('家里')
  await expect(dialog.locator('[data-testid="network-slots"]')).toContainText('haiku')
  await page.screenshot({ path: screenshotPath('122-network-confirm-choose') })
  await dialog.locator('[data-testid="network-confirm-ok"]').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('[data-testid="network-hold"]')).toHaveCount(0)

  // 映射已保存，卡片显示当前网络与已确认的静态 Profile
  await openSettings()
  await page.locator('.settings-nav-item', { hasText: '模型' }).click()
  await page.locator('[data-testid="models-tab-profile"]').click()
  const card = page.locator('[data-testid="smart-profile-通勤"]')
  await expect(card.locator('[data-testid="smart-rules"]')).toContainText('192.168.1.1')
  await expect(card.locator('[data-testid="smart-rules"]')).toContainText('家里')
  await expect(card.locator('[data-testid="smart-current"]')).toContainText('已确认使用 家里')
  await card.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('123-smart-profile-card') })
  // 网关没取到 MAC（本地网络权限未授权的表现）：卡片提示只能按 IP 识别，并给出跳转系统设置的入口（TK-334；e2e 下点击不会真打开）
  await expect(page.locator('[data-testid="local-network-hint"]')).toContainText('未获本地网络权限')
  await expect(page.locator('[data-testid="open-local-network-settings"]')).toBeVisible()
  await page.screenshot({ path: screenshotPath('124-local-network-hint') })
  await page.getByRole('button', { name: '返回' }).click()
})

test('确认过的两个带 MAC 的网络之间来回切换：自动换 Profile，不弹框（D-148）', async () => {
  const page = app.window
  const dialog = page.locator('[data-testid="network-confirm"]')
  const current = (): Promise<string> =>
    page.evaluate(async () => {
      const api = (window as unknown as { flagship: { networkState(): Promise<{ gateway?: { ip: string }; confirmed: Record<string, { staticProfile: string }>; pending: unknown[] }> } }).flagship
      const s = await api.networkState()
      return `${s.gateway?.ip} ${s.confirmed['通勤']?.staticProfile} ${s.pending.length}`
    })
  const home = { ip: '10.0.1.1', mac: '02:00:5e:10:00:a1', interface: 'en0' }

  // 第二个带 MAC 的网络第一次遇到：仍要确认
  await setGateway(home)
  await expect(dialog).toBeVisible({ timeout: 20_000 })
  await dialog.locator('[data-testid="network-choice"]').selectOption('家里')
  await dialog.locator('[data-testid="network-confirm-ok"]').click()
  await expect(dialog).toHaveCount(0)

  await setGateway({ ip: '10.0.0.1', mac: '02:00:5e:10:00:f9', interface: 'en0' })
  await expect.poll(current, { timeout: 20_000 }).toBe('10.0.0.1 Claude Official 0')
  await expect(dialog).toHaveCount(0)
  await setGateway(home)
  await expect.poll(current, { timeout: 20_000 }).toBe('10.0.1.1 家里 0')
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('[data-testid="network-hold"]')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('125-network-auto-switch') })
})
