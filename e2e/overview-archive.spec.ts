import { expect, test, type Page } from '@playwright/test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'
import { settleArchivePlan } from './helpers/archive'

/**
 * 总览窗口的「归档」按钮（TK-521）：点项目卡片上的「归档」→ 归档请求（§11：模拟 architect 提交清单并定论）→ 清单确认框（未提交改动列在打包清单里）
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
  await expect(overview.locator('[data-testid="archive-request-dialog"]')).toBeVisible({ timeout: 60_000 })
  // 有进行中的请求：卡片上显示状态徽标，按钮变成「继续归档」
  await expect(overview.locator('[data-testid="archive-request-badge-sigma"]')).toContainText('归档沟通中')
  await expect(overview.locator('[data-testid="overview-card-archive-sigma"]')).toContainText('继续归档')
  await settleArchivePlan(app, 'sigma')
  // 确认框在发起窗口（总览）弹出
  const dialog = overview.locator('[data-testid="archive-plan-dialog"]')
  await expect(dialog).toBeVisible({ timeout: 60_000 })
  await expect(dialog).toContainText('Sigma')
  await expect(overview.locator('[data-testid="archive-plan-include"]')).toContainText('的未提交改动', { timeout: 30_000 })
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

test('总览「已归档」分组：显示刚归档的项目 → 点「恢复」并确认 → 项目自动打开，回到运行中卡片，worktree 目录重新出现（TK-523）', async () => {
  const archivedPaths = (await app.window.evaluate(() => window.flagship.archiveInfo('sigma')))?.worktreeCount ?? 0
  expect(archivedPaths).toBeGreaterThan(0)
  await expect(overview.locator('[data-testid="overview-archived"]')).toContainText('已归档')
  // 默认折叠：展开后才看到该行
  await expect(overview.locator('[data-testid="overview-archived-sigma"]')).toHaveCount(0)
  await overview.locator('[data-testid="overview-archived-toggle"]').click()
  const row = overview.locator('[data-testid="overview-archived-sigma"]')
  await expect(row).toContainText('Sigma')
  await expect(row).toContainText('归档于')
  await expect(row).toContainText('压缩包')
  await overview.screenshot({ path: screenshotPath('182-overview-archived-group') })

  await row.locator('[data-testid="overview-archived-restore-sigma"]').click()
  const dialog = overview.locator('[data-testid="restore-dialog"]')
  await expect(dialog).toBeVisible()
  await expect(overview.locator('[data-testid="restore-open-hint"]')).toContainText('恢复后会打开项目')
  await expect(overview.locator('[data-testid="overview-archived-restore-sigma"]')).toBeDisabled() // 弹窗期间不能重复点
  // 恢复完成后会打开项目窗口（总览是过渡窗口，可能随之自动关闭），所以点确认后改看主进程状态
  await overview.locator('[data-testid="restore-confirm"]').click()
  await expect
    .poll(async () => (await app.window.evaluate(() => window.flagship.listProjects())).find((p) => p.slug === 'sigma')?.archived, { timeout: 90_000 })
    .toBeFalsy()
  await expect
    .poll(() => app.electronApp.windows().some((w) => !w.url().endsWith('#overview') && w !== app.window), { timeout: 60_000 })
    .toBe(true)
  const opened = app.electronApp.windows().find((w) => !w.url().endsWith('#overview') && w !== app.window)
  if (!opened) throw new Error('恢复后没有打开项目窗口')
  await expect(opened.locator('[data-testid="project-switch"]')).toContainText('Sigma', { timeout: 60_000 })
  const preview = await app.window.evaluate(() => window.flagship.archivePreview('sigma'))
  expect(preview.worktrees.some((w) => w.exists)).toBe(true) // worktree 目录重新出现
  await opened.screenshot({ path: screenshotPath('183-overview-restore-opened') })
})
