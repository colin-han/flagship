import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { attachFailureScreenshots, closeApp, ensureManualNewProjectForm, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 主工作分支不存在时，「从哪个分支创建」不再写死 main（TK-519）：
 * 测试仓库只有 master（没有 main），表单里填一个不存在的主工作分支，确认框默认选建议基线 master，创建成功后新分支指向 master 的提交。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
  // 仓库只保留 master：把默认的 main 改名
  execFileSync('git', ['branch', '-m', 'main', 'master'], { cwd: app.env.repoPath, stdio: 'ignore' })
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('只有 master 的仓库：不存在的主工作分支从 master 创建，项目创建成功', async () => {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await ensureManualNewProjectForm(page)
  await page.locator('input[placeholder="例如 Flagship"]').fill('Delta')
  await page.locator('input[placeholder="~/projects/demo"]').fill(app.env.repoPath)
  await page.locator('label', { hasText: '主工作分支' }).locator('input').fill('feature/demo')
  await page.getByTestId('new-check-merge').uncheck()
  await page.getByRole('button', { name: '创建项目' }).click()

  const confirm = page.getByTestId('base-branch-confirm')
  await expect(confirm).toContainText('feature/demo')
  // 默认选中建议基线 master（仓库里没有 main）
  await expect(page.getByTestId('base-branch-select')).toHaveValue('master')
  await expect(page.getByTestId('base-branch-select').locator('option')).toHaveText(['master'])
  await page.screenshot({ path: screenshotPath('98-new-project-base-branch') })

  await page.getByTestId('base-branch-create').click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })

  const rev = (ref: string): string => execFileSync('git', ['rev-parse', ref], { cwd: app.env.repoPath, encoding: 'utf8' }).trim()
  expect(rev('feature/demo')).toBe(rev('master'))
})
