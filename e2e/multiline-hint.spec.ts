import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 多行模式提示（TK-286）：输入框从单行第一次按 Shift+Enter 切入多行时，左上角浮出提示，约 2 秒后自动消失；
 * 点「不再显示」后，之后再切入多行也不再提示。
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

test('创建项目 Zeta', async () => {
  await createProjectViaUi(app.window, { name: 'Zeta', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Zeta')
})

test('第一次 Shift+Enter 切入多行时提示出现，约 2 秒后自动消失', async () => {
  const { window } = app
  const ta = window.locator('.composer textarea')
  const hint = window.locator('[data-testid="multiline-hint"]')
  await ta.fill('第一行')
  await ta.click()
  await ta.press('Shift+Enter')
  await expect(hint).toBeVisible()
  await expect(hint).toContainText('进入多行模式，↵ 输入回车')
  await expect(hint).toContainText('提交')
  await expect(hint).toContainText('不再显示')
  await window.screenshot({ path: screenshotPath('40-multiline-hint-shown') })
  // 2 秒后自动淡出
  await expect(hint).toHaveCount(0, { timeout: 10_000 })
  // 已处于多行模式时再按 Shift+Enter 不重复提示
  await ta.press('Shift+Enter')
  await expect.poll(() => ta.inputValue()).toContain('\n\n')
  await expect(hint).toHaveCount(0)
  await ta.fill('')
})

test('点「不再显示」后，之后切入多行都不再提示', async () => {
  const { window } = app
  const ta = window.locator('.composer textarea')
  const hint = window.locator('[data-testid="multiline-hint"]')
  await ta.fill('第一行')
  await ta.click()
  await ta.press('Shift+Enter')
  await expect(hint).toBeVisible()
  await hint.getByRole('button', { name: '不再显示' }).click()
  await expect(hint).toHaveCount(0)
  // 清空后重新切入多行：不再提示
  await ta.fill('')
  await ta.click()
  await ta.press('Shift+Enter')
  await expect.poll(() => ta.inputValue()).toContain('\n')
  await expect(hint).toHaveCount(0)
  await window.screenshot({ path: screenshotPath('41-multiline-hint-dismissed') })
  await ta.fill('')
})
