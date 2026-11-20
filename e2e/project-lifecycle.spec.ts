import { expect, test } from '@playwright/test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 项目的关闭、归档与删除（TK-209 / E1）：⚙ 项目菜单 → 关闭 / 归档 / 删除；切换菜单的"显示已归档"开关。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
  // stub 会话可能处于忙碌状态：关闭 / 归档 / 删除前主进程会弹原生确认框，Playwright 点不到，这里直接确认
  await app.electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = () => Promise.resolve({ response: 0, checkboxChecked: false })
  })
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const projectMenu = async (item: string): Promise<void> => {
  await app.window.getByRole('button', { name: '项目菜单' }).click()
  await app.window.locator(`[data-testid="${item}"]`).click()
}

test('创建项目 Omega', async () => {
  await createProjectViaUi(app.window, { name: 'Omega', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Omega')
})

test('关闭项目：回到未打开项目，从切换菜单重新打开', async () => {
  const page = app.window
  await projectMenu('project-close')
  await expect(page.locator('.empty-state')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('选择项目')
  await page.screenshot({ path: screenshotPath('40-project-closed'), fullPage: true })
  await page.locator('[data-testid="project-switch"]').click()
  await page.locator('[data-testid="project-item-omega"]').click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Omega')
})

test('归档项目：列表默认隐藏，打开"显示已归档"可见，点击即取消归档并打开', async () => {
  const page = app.window
  await projectMenu('project-archive')
  await expect(page.locator('.empty-state')).toBeVisible({ timeout: 30_000 })
  await page.locator('[data-testid="project-switch"]').click()
  await expect(page.locator('[data-testid="project-item-omega"]')).toHaveCount(0)
  await page.locator('[data-testid="toggle-archived"]').click()
  await expect(page.locator('[data-testid="project-item-omega"]')).toContainText('已归档')
  await page.screenshot({ path: screenshotPath('41-project-archived'), fullPage: true })
  await page.locator('[data-testid="project-item-omega"]').click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 60_000 })
  await page.locator('[data-testid="project-switch"]').click()
  await expect(page.locator('[data-testid="project-item-omega"]')).not.toContainText('已归档')
  await expect(page.locator('[data-testid="toggle-archived"]')).toHaveCount(0)
  await page.keyboard.press('Escape')
})

test('删除项目：输入项目名确认后删除数据，显示结果汇总；主仓库不受影响', async () => {
  const page = app.window
  await projectMenu('project-delete')
  const dialog = page.locator('[data-testid="delete-project-dialog"]')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('checkbox', { name: '删除各 agent 的 worktree' })).not.toBeChecked()
  await expect(dialog.getByRole('checkbox', { name: '删除已合入的 task 分支' })).not.toBeChecked()
  const confirm = page.locator('[data-testid="delete-project-confirm"]')
  await expect(confirm).toBeDisabled()
  await page.locator('[data-testid="delete-project-name"]').fill('omega')
  await expect(confirm).toBeDisabled()
  await page.locator('[data-testid="delete-project-name"]').fill('Omega')
  await page.screenshot({ path: screenshotPath('42-project-delete-confirm'), fullPage: true })
  await confirm.click()
  const result = page.locator('[data-testid="delete-project-result"]')
  await expect(result).toContainText('已删除项目 Omega', { timeout: 30_000 })
  await expect(result).toContainText('数据目录')
  await page.screenshot({ path: screenshotPath('43-project-delete-result'), fullPage: true })
  await result.getByRole('button', { name: '完成' }).click()
  await expect(page.locator('.empty-state')).toBeVisible()
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('暂无项目')
  expect(existsSync(join(app.env.dataDir, 'projects', 'omega'))).toBe(false)
  expect(existsSync(join(app.env.repoPath, '.git'))).toBe(true)
})
