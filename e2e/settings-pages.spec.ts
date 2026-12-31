import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, expandAdvancedSettings, launchApp, type AppInstance, openSettingsViaPush } from './helpers/app'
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

const openSettings = (): Promise<void> => openSettingsViaPush(app)

test('分页：一次只显示一个分区，导航切页；设置页不显示右栏', async () => {
  const page = app.window
  await openSettings()
  await expect(page.locator('.settings-panel')).toBeVisible()
  // 右栏（话题 / 任务 / Git）隐藏，内容区占满（TK-327）
  await expect(page.locator('[data-testid="board-slot"]')).toHaveCount(0)
  // 说明不再重复「留空 = 2；留空 = 2」
  await expect(page.locator('[data-setting-id="sleepGuardNotBeforeHours"]')).not.toContainText('留空 = 2；留空 = 2')
  // 已删除的设置项（D-151）
  await expect(page.locator('[data-setting-id="theme"]')).toHaveCount(0)
  await expect(page.locator('.settings-section')).toHaveCount(1)
  await expect(page.locator('.settings-section h3')).toHaveText('通用')
  await page.screenshot({ path: screenshotPath('70-settings-page-general') })
  await page.locator('.settings-nav-item', { hasText: '更新与发布' }).click()
  await expect(page.locator('[data-setting-id="autoUpdate"]')).toBeVisible()
  await expect(page.locator('[data-setting-id="hotUpdate"]')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('639-settings-release') })
  await expandAdvancedSettings(page)
  await page.locator('.settings-nav-item', { hasText: '高级与诊断' }).click()
  await expect(page.locator('.settings-section')).toHaveCount(1)
  await expect(page.locator('.settings-section h3')).toHaveText('高级与诊断')
  await expect(page.getByText('MCP 端口').first()).toBeVisible()
  await expect(page.locator('[data-setting-id="releaseBranch"]')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('71-settings-page-advanced') })
})

test('未保存改动切页后仍提示（导航圆点 + 保存栏计数）', async () => {
  const page = app.window
  await expandAdvancedSettings(page)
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

test('模型页：Model Provider 卡片（列表在前、新增表单默认收起、键值表格、密钥只出现一处、显示引用方）与 Model Profile 卡片', async () => {
  const page = app.window
  await page.locator('.settings-nav-item', { hasText: '模型' }).click()
  await page.locator('[data-testid="models-tab-provider"]').click()
  // 首屏是已有 provider（内置只读）；新增表单默认收起；没有「独立保存」标签；本页底部保存栏只说明在卡片内保存
  await expect(page.locator('[data-testid="provider-card-claude-official"]')).toContainText('内置 · 只读')
  await expect(page.locator('[data-testid="provider-new-card"]')).toHaveCount(0)
  await expect(page.getByText('独立保存')).toHaveCount(0)
  await expect(page.locator('.settings-savebar')).toContainText('在各卡片内保存')
  await page.getByRole('button', { name: /套用 GLM 模板/ }).first().click()
  const card = page.locator('[data-testid="provider-new-card"]')
  await expect(card).toBeVisible()
  // 设置值是键值表格；密钥变量逐行
  await expect(card.locator('[data-testid="kv-table"] tbody tr').first().locator('input').first()).toHaveValue('ANTHROPIC_BASE_URL')
  await expect(card.locator('[data-testid="secret-edit-ANTHROPIC_AUTH_TOKEN"]')).toHaveCount(1)
  await page.screenshot({ path: screenshotPath('75-settings-provider-new') })
  await card.getByRole('button', { name: '添加 provider' }).click()
  const saved = page.locator('[data-testid="provider-card-glm"]')
  await expect(saved).toBeVisible()
  await expect(saved.locator('[data-testid="provider-health"]')).toHaveText('缺少密钥')
  await expect(saved.locator('[data-testid="provider-usage"]')).toHaveText('未被使用')
  // 每个密钥只出现一处
  await expect(page.getByText('ANTHROPIC_AUTH_TOKEN', { exact: true })).toHaveCount(1)
  await saved.locator('[data-testid="model-limits-glm"] summary').click()
  await expect(saved.locator('[data-testid="model-limits-glm"] textarea.mono').first()).toHaveValue(/glm-4\.7/)
  // 编辑：结构化表单在卡片内展开
  await saved.getByRole('button', { name: '编辑' }).click()
  await expect(saved.locator('[data-testid="provider-editor-glm"] [data-testid="chip-input"]')).toContainText('ANTHROPIC_API_KEY')
  await page.screenshot({ path: screenshotPath('73-settings-models-provider') })
  await saved.getByRole('button', { name: '取消' }).click()
  await page.locator('[data-testid="models-tab-profile"]').click()
  await expect(page.locator('[data-testid="model-profiles"]')).toBeVisible()
  await expect(page.locator('[data-testid="model-profile-Claude Official"] tr[data-slot="worker-middle"]')).toContainText('M 档 worker')
  await page.screenshot({ path: screenshotPath('74-settings-models-profile') })
  // 默认模型移到会话页
  await expandAdvancedSettings(page)
  await page.locator('.settings-nav-item', { hasText: '会话' }).click()
  await expect(page.locator('[data-setting-id="defaultModel"]')).toBeVisible()
  await page.locator('.settings-nav-item', { hasText: '模型' }).click()
  // 离开再打开：记住在模型页
  await page.getByRole('button', { name: '返回' }).click()
  await openSettings()
  await expect(page.locator('.settings-section h3')).toHaveText('模型')
  await expect(page.locator('[data-testid="models-tab-profile"]')).toHaveAttribute('aria-selected', 'true')
})
