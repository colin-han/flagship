import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, fillNewProjectInWindow, launchApp, type AppInstance, ensureManualNewProjectForm } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 面板分组的展开 / 收起按项目分别存储（TK-436）：A 项目收起「任务」，B 项目仍展开，重载后各自保持。 */

let app: AppInstance

const doc = (meta: Record<string, string | number | string[]>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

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
  await ensureManualNewProjectForm(b)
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

test('右栏页签（TK-31）：看板 / Git / 文件；Git 内容只在 Git 页；页签按项目记忆；角标数字正确', async () => {
  // 左栏「＋ 新项目」开新窗口（建项目助手）→ 切手动表单创建 Taba
  const cOpened = app.electronApp.waitForEvent('window')
  await app.window.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const c = await cOpened
  await ensureManualNewProjectForm(c)
  await fillNewProjectInWindow(c, { name: 'Taba', repoPath: app.env.repoPath })
  await expect(c.getByTestId('project-switch')).toContainText('Taba', { timeout: 30_000 })

  // 三个页签可见（顺序：看板、Git、文件），默认「看板」
  const tabs = c.locator('.right-panel-tabs .right-panel-tab')
  await expect(tabs).toHaveText([/^看板/, /^Git/, /^文件/]) // 页签里还有隐藏的快捷键提示（TK-512），文字只比开头
  await expect(c.getByTestId('panel-tab-board')).toHaveAttribute('aria-selected', 'true')
  await expect(c.getByTestId('right-page-board')).toBeVisible()
  // Git 内容只挂在 Git 页里，看板页看不到
  await expect(c.locator('[data-testid="right-page-git"] .git-body')).toHaveCount(1)
  await expect(c.locator('[data-testid="right-page-board"] .git-body')).toHaveCount(0)

  // 种一条未读讨论：看板页签角标 = 未读讨论数 + 需关注任务数
  const dir = join(app.env.dataDir, 'projects', 'taba', 'discussions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'D-11-seed.md'),
    doc({ id: 'D-11', title: '未读讨论', status: 'discussing', createdBy: 'taba-architect', subscribers: ['taba-architect'], linkedDocs: [], createdAt: '2026-12-15T01:00:00.000Z', updatedAt: '2026-12-15T02:00:00.000Z' }, '问题：未读\n\n## 讨论记录\n\n### 2026-12-15 10:00 · taba-architect\n\nagent 的最新消息')
  )
  await c.reload()
  await expect(c.getByTestId('project-switch')).toContainText('Taba', { timeout: 30_000 })
  await expect(c.getByTestId('panel-tab-board')).toBeVisible()
  const boardBadge = c.getByTestId('panel-tab-board').locator('.badge')
  await expect(boardBadge).toBeVisible()
  const tabBadgeText = await boardBadge.textContent()
  // 角标 = 讨论段角标 + 任务段角标之和（两个段头角标在同一页里）
  const sectionBadges = await c.locator('[data-testid="right-page-board"] .board-section-head .badge').allTextContents()
  const sum = sectionBadges.reduce((acc, t) => acc + Number(t), 0)
  expect(String(sum)).toBe(tabBadgeText)

  // 切到 Git 页：Git 内容可见，看板页隐藏
  await c.getByTestId('panel-tab-git').click()
  await expect(c.getByTestId('panel-tab-git')).toHaveAttribute('aria-selected', 'true')
  await expect(c.getByTestId('right-page-git')).toBeVisible()
  await expect(c.locator('[data-testid="right-page-git"] .git-body')).toBeVisible()
  await expect(c.getByTestId('right-page-board')).toBeHidden()

  // 页签按项目记忆：新项目默认「看板」；Taba 重载后仍在 Git 页
  const dOpened = app.electronApp.waitForEvent('window')
  await c.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const d = await dOpened
  await ensureManualNewProjectForm(d)
  await fillNewProjectInWindow(d, { name: 'Tabb', repoPath: app.env.repoPath })
  await expect(d.getByTestId('project-switch')).toContainText('Tabb', { timeout: 30_000 })
  await expect(d.getByTestId('panel-tab-board')).toHaveAttribute('aria-selected', 'true')
  await c.reload()
  await expect(c.getByTestId('project-switch')).toContainText('Taba', { timeout: 30_000 })
  await expect(c.getByTestId('panel-tab-git')).toHaveAttribute('aria-selected', 'true')
  await c.screenshot({ path: screenshotPath('panel-tabs-git-page') })
  await d.screenshot({ path: screenshotPath('panel-tabs-board-page') })
  // 「文件」页有文件树（TK-32 接入；放最后：切走会改变 Taba 的页签存储）
  await c.getByTestId('panel-tab-files').click()
  await expect(c.getByTestId('file-tree')).toBeVisible({ timeout: 15_000 })
})
