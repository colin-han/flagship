import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * Monitor 详情的「会话」分区（TK-292）：Monitor 的会话名是 `<项目 slug>-<内部名>`，角色名是内部名（m-<n>），
 * 两者不同。分区必须按角色名查配置与保存，否则会显示「会话不存在或已停止」，模型配置表单出不来。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目 Theta', async () => {
  await createProjectViaUi(app.window, { name: 'Theta', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Theta')
})

test('新建 Monitor 后「会话」分区显示模型配置表单（会话名与角色名不同）', async () => {
  const { window } = app
  await window.getByLabel('新增 Monitor').click()
  await window.locator('[data-testid="monitor-name-input"]').fill('日志监视')
  await window.locator('textarea.memory-editor.mono').first().fill('sleep 600')
  await window.getByPlaceholder('收到一批日志后').fill('收到输出时：什么都不做')
  await window.getByRole('button', { name: '创建并启动' }).click()

  await window.getByRole('tab', { name: '会话' }).click()
  await expect(window.getByText('Monitor 的会话不存在或已停止')).toHaveCount(0)
  await expect(window.getByRole('radiogroup', { name: '模型配置方式' })).toBeVisible({ timeout: 30_000 })
  await window.screenshot({ path: screenshotPath('50-monitor-session-config') })
})

test('「Memory」分区可以查看和编辑 Monitor 的 memory（D-140）', async () => {
  const { window } = app
  await window.getByRole('tab', { name: 'Memory' }).click()
  await expect(window.getByText('memory 还是空的')).toBeVisible()
  await window.getByRole('button', { name: '编辑' }).click()
  await window.getByLabel('memory 内容').fill('- 签名表：示例告警已处理，忽略')
  await window.getByRole('button', { name: '保存', exact: true }).click()
  await expect(window.locator('.drawer-scroll').getByText('签名表：示例告警已处理，忽略')).toBeVisible()
  await window.screenshot({ path: screenshotPath('50-monitor-memory') })
})
