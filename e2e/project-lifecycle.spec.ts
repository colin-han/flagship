import { expect, test } from '@playwright/test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'
import { settleArchivePlan } from './helpers/archive'

/**
 * 项目的关闭、归档与删除（TK-209 / E1）：⚙ 项目菜单 → 关闭 / 归档 / 删除；切换菜单的"显示已归档"开关。
 * 项目有 Architect：归档先走归档前沟通（§11），用 e2e/helpers/archive.ts 模拟 Architect 提交空清单并定论，再在清单确认框里确认。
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

/** 停止项目会关掉它的窗口：停止后通过菜单打开总览，从总览把项目重新打开。 */
const stopAndReopen = async (trigger: () => Promise<void>): Promise<void> => {
  const closed = app.window.waitForEvent('close', { timeout: 30_000 })
  await trigger()
  await closed
  // 总览是过渡窗口（项目窗口一聚焦就自动关闭），所以等项目窗口关掉之后再开
  const overviewOpened = app.electronApp.waitForEvent('window', { timeout: 30_000 })
  await app.electronApp.evaluate(({ Menu }) => {
    const item = (Menu.getApplicationMenu()?.items ?? []).flatMap((i) => i.submenu?.items ?? []).find((i) => i.label === '总览')
    if (!item) throw new Error('找不到菜单项 总览')
    item.click()
  })
  const overview = await overviewOpened
  await expect(overview.locator('[data-testid="overview"]')).toBeVisible({ timeout: 30_000 })
  const opened = app.electronApp.waitForEvent('window', { timeout: 30_000 })
  // 项目窗口一打开总览就自动关闭，这次调用可能等不到返回
  void overview.evaluate(() => (window as unknown as { flagship: { overviewJump(slug: string, ref: string): Promise<unknown> } }).flagship.overviewJump('omega', 'project')).catch(() => undefined)
  app.window = await opened
  await expect(app.window.locator('.composer textarea')).toBeVisible({ timeout: 60_000 })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Omega')
}

test('停止项目（⚙ 菜单）：窗口一起关闭，重新打开后接着做', async () => {
  await stopAndReopen(async () => {
    await app.window.getByRole('button', { name: '项目菜单' }).click()
    await expect(app.window.locator('[data-testid="project-close"]')).toHaveCount(0)
    await expect(app.window.locator('[data-testid="project-stop-close"]')).toHaveText('停止项目')
    await app.window.screenshot({ path: screenshotPath('40-project-menu-stop'), fullPage: true })
    await app.window.locator('[data-testid="project-stop-close"]').click()
  })
})

test('停止项目（项目设置页）：窗口一起关闭', async () => {
  await stopAndReopen(async () => {
    await app.window.getByRole('button', { name: '项目菜单' }).click()
    await app.window.getByText('项目设置', { exact: true }).click()
    await app.window.locator('[data-testid="project-nav-danger"]').click()
    const stop = app.window.locator('[data-testid="project-danger-zone"]').getByRole('button', { name: '停止项目' })
    await expect(stop).toBeVisible()
    await app.window.screenshot({ path: screenshotPath('45-project-settings-stop'), fullPage: true })
    await stop.click()
  })
})

test('归档项目：归档请求 → 清单定论 → 确认弹窗 → 归档；列表默认隐藏，"显示已归档"可见；点击打开恢复弹窗并恢复', async () => {
  const page = app.window
  await projectMenu('project-archive')
  await expect(page.locator('[data-testid="archive-request-dialog"]')).toBeVisible({ timeout: 60_000 })
  await settleArchivePlan(app, 'omega')
  const dialog = page.locator('[data-testid="archive-plan-dialog"]')
  await expect(dialog).toBeVisible({ timeout: 60_000 })
  // 预检结果：压缩包位置、预计释放空间
  await expect(page.locator('[data-testid="archive-path"]')).toContainText('.tar.gz', { timeout: 30_000 })
  await expect(page.locator('[data-testid="archive-freed"]')).toBeVisible()
  await expect(page.locator('[data-testid="archive-confirm"]')).toBeEnabled()
  await page.screenshot({ path: screenshotPath('41-project-archive-confirm'), fullPage: true })
  await page.locator('[data-testid="archive-confirm"]').click()
  const result = page.locator('[data-testid="archive-result"]')
  await expect(result).toContainText('已归档项目 Omega', { timeout: 60_000 })
  await expect(result).toContainText('压缩包：')
  await page.screenshot({ path: screenshotPath('42-project-archive-result'), fullPage: true })
  await result.getByRole('button', { name: '完成' }).click()
  await expect(page.locator('.empty-state')).toBeVisible({ timeout: 30_000 })

  await page.locator('[data-testid="project-switch"]').click()
  await expect(page.locator('[data-testid="project-item-omega"]')).toHaveCount(0)
  await page.locator('[data-testid="toggle-archived"]').click()
  await expect(page.locator('[data-testid="project-item-omega"]')).toContainText('已归档')
  await page.locator('[data-testid="project-item-omega"]').click()
  // 已归档项目：弹出恢复弹窗，显示归档时间与释放空间
  await expect(page.locator('[data-testid="restore-info"]')).toContainText('释放约')
  await page.screenshot({ path: screenshotPath('43-project-restore-confirm'), fullPage: true })
  await page.locator('[data-testid="restore-confirm"]').click()
  const restored = page.locator('[data-testid="restore-result"]')
  await expect(restored).toContainText('已恢复项目 Omega', { timeout: 60_000 })
  await expect(restored).toContainText('压缩包已保留为')
  await page.screenshot({ path: screenshotPath('44-project-restore-result'), fullPage: true })
  await restored.getByRole('button', { name: '完成' }).click()

  await page.locator('[data-testid="project-switch"]').click()
  await expect(page.locator('[data-testid="project-item-omega"]')).not.toContainText('已归档')
  await expect(page.locator('[data-testid="toggle-archived"]')).toHaveCount(0)
  await page.locator('[data-testid="project-item-omega"]').click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 60_000 })
})

test('清单确认框：有未提交改动的 worktree 列在打包清单里（恢复时放回）；放弃归档不做任何事', async () => {
  const page = app.window
  // 找一个存在的 worktree，往里放一个未提交文件
  const preview = await page.evaluate(() => window.flagship.archivePreview('omega'))
  const target = preview.worktrees.find((w) => w.exists)
  test.skip(target === undefined, '该项目当前没有已建好的 worktree')
  if (!target) return
  writeFileSync(join(target.path, 'e2e-uncommitted.txt'), 'dirty\n')
  await projectMenu('project-archive')
  await expect(page.locator('[data-testid="archive-request-dialog"]')).toBeVisible({ timeout: 60_000 })
  await settleArchivePlan(app, 'omega')
  const include = page.locator('[data-testid="archive-plan-include"]')
  await expect(include).toContainText(`${target.label} 的未提交改动`, { timeout: 30_000 })
  await expect(include).toContainText('恢复时放回')
  await page.screenshot({ path: screenshotPath('45-project-archive-dirty'), fullPage: true })
  await page.locator('[data-testid="archive-request-cancel"]').click()
  await expect(page.locator('[data-testid="archive-plan-dialog"]')).toHaveCount(0)
  expect(await page.evaluate(() => window.flagship.listArchiveRequests())).toEqual([])
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Omega')
  rmSync(join(target.path, 'e2e-uncommitted.txt'), { force: true })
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
  await page.screenshot({ path: screenshotPath('46-project-delete-confirm'), fullPage: true })
  await confirm.click()
  const result = page.locator('[data-testid="delete-project-result"]')
  await expect(result).toContainText('已删除项目 Omega', { timeout: 30_000 })
  await expect(result).toContainText('数据目录')
  await page.screenshot({ path: screenshotPath('47-project-delete-result'), fullPage: true })
  await result.getByRole('button', { name: '完成' }).click()
  await expect(page.locator('.empty-state')).toBeVisible()
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('暂无项目')
  expect(existsSync(join(app.env.dataDir, 'projects', 'omega'))).toBe(false)
  expect(existsSync(join(app.env.repoPath, '.git'))).toBe(true)
})
