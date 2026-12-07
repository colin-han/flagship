import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, fillNewProjectInWindow, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 面板分组的展开 / 收起按项目分别存储（TK-436）：A 项目收起「任务」，B 项目仍展开，重载后各自保持。 */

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

test('同一分组在两个项目里各自保持展开 / 收起', async () => {
  const { window: a, electronApp } = app
  await createProjectViaUi(a, { name: 'Pa', repoPath: app.env.repoPath })
  const bOpened = electronApp.waitForEvent('window')
  await a.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const b = await bOpened
  await expect(b.locator('form.new-project')).toBeVisible({ timeout: 30_000 })
  await fillNewProjectInWindow(b, { name: 'Pb', repoPath: app.env.repoPath })
  await expect(b.locator('[data-testid="project-switch"]')).toContainText('Pb')

  const tasksHead = (p: typeof a) => p.locator('.board-section-head', { has: p.locator('.board-section-title', { hasText: /^任务$/ }) })
  await expect(tasksHead(a)).toHaveAttribute('aria-expanded', 'true')
  await expect(tasksHead(b)).toHaveAttribute('aria-expanded', 'true')

  await tasksHead(a).click()
  await expect(tasksHead(a)).toHaveAttribute('aria-expanded', 'false')
  await expect(tasksHead(b)).toHaveAttribute('aria-expanded', 'true')

  await a.reload()
  await expect(a.locator('[data-testid="project-switch"]')).toContainText('Pa', { timeout: 30_000 })
  await expect(tasksHead(a)).toHaveAttribute('aria-expanded', 'false')
  await b.reload()
  await expect(b.locator('[data-testid="project-switch"]')).toContainText('Pb', { timeout: 30_000 })
  await expect(tasksHead(b)).toHaveAttribute('aria-expanded', 'true')
  await a.screenshot({ path: screenshotPath('panel-state-a-collapsed') })
  await b.screenshot({ path: screenshotPath('panel-state-b-expanded') })
})
