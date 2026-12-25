import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 项目设置页重构（TK-328）：左侧分区导航、底部固定保存栏（未保存计数）、独立的危险操作区。 */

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

test('分区导航切换、保存栏未保存计数、危险操作区独立', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Lambda', repoPath: app.env.repoPath })
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  const form = page.locator('form.project-settings')
  await expect(form).toBeVisible()
  const bar = form.locator('.settings-savebar')
  await expect(bar).toContainText('✓ 已保存')
  await expect(bar).not.toContainText('未保存')
  await expect(bar.getByRole('button', { name: '保存' })).toBeDisabled()
  // 主工作分支（TK-479）：只读显示，不是输入框
  await expect(form.getByTestId('project-main-branch')).toHaveText('main')
  await expect(form.locator('.project-main-branch input')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('100-project-settings-basic') })

  // 修改两个字段（不同分区）→ 计数 2，对应导航出现未保存圆点
  await form.getByLabel('名称').fill('Lambda2')
  await form.locator('[data-testid="project-nav-sleep"]').click()
  await form.getByRole('checkbox', { name: /项目空闲自动休眠/ }).uncheck()
  await expect(bar).toContainText('● 2 项未保存')
  await expect(form.locator('[data-testid="project-nav-sleep"] .settings-nav-dot')).toBeVisible()

  // 附加提示词：页签标记与预览入口
  await form.locator('[data-testid="project-nav-prompts"]').click()
  await form.locator('textarea').fill('约定 A')
  await expect(form.getByRole('tab', { name: /通用/ })).toContainText('•')
  await form.locator('[data-testid="extra-preview-toggle"]').click()
  await expect(form.locator('.goal-preview')).toContainText('约定 A')
  await page.screenshot({ path: screenshotPath('101-project-settings-prompts') })

  // 危险操作：单独分区，不进入保存栏计数
  await form.locator('[data-testid="project-nav-danger"]').click()
  const danger = form.locator('[data-testid="project-danger-zone"]')
  await expect(danger).toBeVisible()
  await expect(danger.getByRole('button', { name: '删除项目…' })).toBeVisible()
  await page.screenshot({ path: screenshotPath('102-project-settings-danger') })

  // 保存 → 计数清零
  await bar.getByRole('button', { name: '保存' }).click()
  await expect(bar).toContainText('✓ 已保存')
  await expect(bar).not.toContainText('项未保存')
  await expect(bar.getByRole('button', { name: '保存' })).toBeDisabled()
})
