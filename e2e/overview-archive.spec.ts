import { expect, test, type Page } from '@playwright/test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 总览窗口的「归档」按钮（TK-521）：点项目卡片上的「归档」→ 与侧栏入口相同的确认弹窗（预检，未提交改动「打包保存」）
 * → 确认 → 项目被归档（从总览消失）、worktree 目录删除；不打开 / 切换项目主窗口。
 */

let app: AppInstance
let overview: Page

test.beforeAll(async () => {
  app = await launchApp()
  // stub 会话可能处于忙碌状态：归档前主进程会弹原生确认框，Playwright 点不到，这里直接确认
  await app.electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = () => Promise.resolve({ response: 0, checkboxChecked: false })
  })
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目 Sigma，在一个 worktree 里放未提交文件', async () => {
  await createProjectViaUi(app.window, { name: 'Sigma', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Sigma')
  const preview = await app.window.evaluate(() => window.flagship.archivePreview('sigma'))
  const target = preview.worktrees.find((w) => w.exists)
  expect(target, '项目应已建好 worktree').toBeDefined()
  writeFileSync(join(target?.path ?? '', 'e2e-uncommitted.txt'), 'dirty\n')
})

test('总览窗口：卡片上点「归档」→ 确认弹窗 → 归档，worktree 目录删除、项目从总览消失', async () => {
  const preview = await app.window.evaluate(() => window.flagship.archivePreview('sigma'))
  const paths = preview.worktrees.filter((w) => w.exists).map((w) => w.path)
  expect(paths.length).toBeGreaterThan(0)

  const opened = app.electronApp.waitForEvent('window')
  await app.electronApp.evaluate(({ Menu }, label) => {
    const all = (Menu.getApplicationMenu()?.items ?? []).flatMap((i) => i.submenu?.items ?? [])
    const item = all.find((i) => i.label === label)
    if (!item) throw new Error(`找不到菜单项 ${label}`)
    item.click()
  }, '总览')
  overview = await opened
  await overview.waitForLoadState('domcontentloaded')
  await expect(overview.locator('[data-testid="overview-project-sigma"]')).toBeVisible({ timeout: 30_000 })

  await overview.locator('[data-testid="overview-card-archive-sigma"]').click()
  const dialog = overview.locator('[data-testid="archive-dialog"]')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Sigma')
  const warning = overview.locator('[data-testid="archive-dirty-warning"]')
  await expect(warning).toContainText('打包保存', { timeout: 30_000 })
  await expect(overview.locator('[data-testid="archive-path"]')).toContainText('.tar.gz')
  await overview.screenshot({ path: screenshotPath('180-overview-archive-confirm') })

  await overview.locator('[data-testid="archive-confirm"]').click()
  await expect(overview.locator('[data-testid="archive-result"]')).toBeVisible({ timeout: 90_000 })
  await overview.screenshot({ path: screenshotPath('181-overview-archive-result') })
  await overview.locator('[data-testid="archive-result"]').getByRole('button', { name: '完成' }).click()

  await expect(overview.locator('[data-testid="overview-project-sigma"]')).toHaveCount(0, { timeout: 30_000 })
  for (const p of paths) expect(existsSync(p), `${p} 应已删除`).toBe(false)
  const projects = await overview.evaluate(() => window.flagship.listProjects())
  expect(projects.find((p) => p.slug === 'sigma')?.archived).toBe(true)
})
