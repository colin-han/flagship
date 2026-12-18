import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { architectCall, settleArchivePlan } from './helpers/archive'
import { screenshotPath } from './helpers/env'

/**
 * 归档前沟通（本机看板 TK-524，docs/requirements/project-archive.md §11）：
 * 点「归档」→ 项目里出现「归档准备」讨论（沟通中视图、侧栏提示）→ 模拟 architect 提交清单并定论
 * → 发起窗口弹出清单确认框（额外打包 / 清理项与大小）→ 确认后项目归档，压缩包里有 extra/，清理项被删除。
 * claude 是 stub：architect 的动作用它的 MCP 配置直接调工具（e2e/helpers/archive.ts）。
 */

let app: AppInstance
const SLUG = 'tau'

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

const projectMenu = async (item: string): Promise<void> => {
  await app.window.getByRole('button', { name: '项目菜单' }).click()
  await app.window.locator(`[data-testid="${item}"]`).click()
}

test('创建项目 Tau，仓库里放一份被忽略的运行日志', async () => {
  await createProjectViaUi(app.window, { name: 'Tau', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Tau')
  appendFileSync(join(app.env.repoPath, '.git', 'info', 'exclude'), '\ne2e-logs/\n')
  mkdirSync(join(app.env.repoPath, 'e2e-logs'), { recursive: true })
  writeFileSync(join(app.env.repoPath, 'e2e-logs', 'run.log'), 'synthetic run log\n')
})

test('点「归档」：不直接归档，建归档请求与「归档准备」讨论，弹窗显示沟通中；关掉后侧栏提示「归档沟通中」', async () => {
  const page = app.window
  await projectMenu('project-archive')
  const dialog = page.locator('[data-testid="archive-request-dialog"]')
  await expect(dialog).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('[data-testid="archive-request-discussing"]')).toContainText('D-', { timeout: 30_000 })
  await page.screenshot({ path: screenshotPath('190-archive-request-discussing') })

  // 讨论在项目看板上、需要用户回答，主题里有默认清单
  const list = await page.evaluate(() => window.flagship.listArchiveRequests())
  const req = list.find((r) => r.slug === SLUG)
  expect(req?.status).toBe('discussing')
  const disc = await architectCall(app, SLUG, 'discussion_get', { id: req?.discussionId })
  expect(disc).toContain('归档准备：Tau')
  expect(disc).toContain('默认清理')

  await page.locator('[data-testid="archive-cancel"]').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('[data-testid="sidebar-archive-banner"]')).toContainText('归档沟通中')
  await page.screenshot({ path: screenshotPath('191-archive-request-sidebar') })
})

test('不合格的清单被拒绝（清理已跟踪文件）', async () => {
  const req = (await app.window.evaluate(() => window.flagship.listArchiveRequests())).find((r) => r.slug === SLUG)
  await expect(architectCall(app, SLUG, 'archive_plan_set', { requestId: req?.id, include: [], cleanup: [{ path: join(app.env.repoPath, 'README.md'), reason: 'x' }] })).rejects.toThrow('没有被 .gitignore 忽略')
})

test('architect 提交清单并定论 → 发起窗口弹出清单确认框 → 确认后归档，压缩包里有 extra/，清理项被删除', async () => {
  const page = app.window
  const logs = join(app.env.repoPath, 'e2e-logs')
  await settleArchivePlan(app, SLUG, { include: [{ path: logs, reason: '运行日志' }], cleanup: [{ path: logs, reason: '已打包，释放空间' }] })

  const dialog = page.locator('[data-testid="archive-plan-dialog"]')
  await expect(dialog).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('[data-testid="archive-plan-include"]')).toContainText('e2e-logs', { timeout: 30_000 })
  await expect(page.locator('[data-testid="archive-plan-include"]')).toContainText('运行日志')
  await expect(page.locator('[data-testid="archive-plan-cleanup"]')).toContainText('e2e-logs')
  await expect(page.locator('[data-testid="archive-path"]')).toContainText('.tar.gz')
  await expect(page.locator('[data-testid="archive-plan-size"]')).toBeVisible()
  await page.screenshot({ path: screenshotPath('192-archive-plan-confirm') })

  await page.locator('[data-testid="archive-confirm"]').click()
  const result = page.locator('[data-testid="archive-result"]')
  await expect(result).toContainText('已归档项目 Tau', { timeout: 90_000 })
  await expect(result).toContainText('按清单额外打包 1 项')
  await page.screenshot({ path: screenshotPath('193-archive-plan-result') })

  const projects = await page.evaluate(() => window.flagship.listProjects())
  expect(projects.find((p) => p.slug === SLUG)?.archived).toBe(true)
  expect(existsSync(logs)).toBe(false)
  const info = await page.evaluate((slug) => window.flagship.archiveInfo(slug), SLUG)
  const entries = execFileSync('tar', ['-tzf', info?.archivePath ?? '']).toString()
  expect(entries).toMatch(/extra\/0-e2e-logs\/run\.log/)
  expect(await page.evaluate(() => window.flagship.listArchiveRequests())).toEqual([])
  await result.getByRole('button', { name: '完成' }).click()
})
