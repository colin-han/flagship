import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 详情面板与右栏列表的右键菜单（TK-302）：讨论记录、话题行、任务行、任务分支名。 */

let app: AppInstance

const doc = (meta: Record<string, unknown>, body: string): string =>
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

// 话题的 updatedAt 用「刚刚」：被 Pin 且最后活动满 24 小时的话题会折入「收藏」（TK-474），不再显示在置顶区
test('创建项目并播种话题与任务', async () => {
  await createProjectViaUi(app.window, { name: 'Lambda', repoPath: app.env.repoPath })
  const root = join(app.env.dataDir, 'projects', 'lambda')
  mkdirSync(join(root, 'discussions'), { recursive: true })
  mkdirSync(join(root, 'tasks'), { recursive: true })
  writeFileSync(
    join(root, 'discussions', 'D-9-menu-seed.md'),
    doc({ id: 'D-9', title: '右键菜单播种讨论', status: 'discussing', createdBy: 'lambda-architect', subscribers: ['lambda-architect'], linkedDocs: [], createdAt: '2026-11-24T01:00:00.000Z', updatedAt: new Date(Date.now() - 5 * 60_000).toISOString() }, '方案是否可行？\n\n## 讨论记录\n\n### 2026-11-24 10:10 · user\n\n我觉得可行。')
  )
  writeFileSync(
    join(root, 'tasks', 'TK-7-blocked-seed.md'),
    doc({ id: 'TK-7', title: '被挂起的播种任务', status: 'blocked', priority: 'P2', createdBy: 'e2e', branch: 'task/TK-7-seed', blockedOn: { reason: '等外部结论' }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }, '## 背景\n\ne2e。\n\n## 进展记录\n')
  )
  await app.window.reload()
  await expect(app.window.locator('.discussion-item', { hasText: '右键菜单播种讨论' })).toBeVisible({ timeout: 30_000 })
  await expect(app.window.locator('.task-item', { hasText: 'TK-7' })).toBeVisible({ timeout: 30_000 })
})

test('讨论记录右键：拷贝 / 引用回复把引用写进回复框', async () => {
  const { window } = app
  await window.locator('.discussion-item', { hasText: '右键菜单播种讨论' }).click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible()
  await drawer.locator('[data-testid="entry-card"]', { hasText: '我觉得可行' }).click({ button: 'right' })
  const menu = window.locator('[data-testid="pop-menu"]')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '拷贝文字' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '拷贝为 Markdown' })).toBeVisible()
  await window.screenshot({ path: screenshotPath('91-discussion-entry-menu') })
  await menu.getByRole('menuitem', { name: '引用回复' }).click()
  await expect(drawer.locator('.drawer-reply textarea')).toHaveValue('> 我觉得可行。\n\n')
  await window.keyboard.press('Escape')
})

test('右栏话题行右键：Pin 与改状态', async () => {
  const { window } = app
  const row = window.locator('.discussion-item', { hasText: '右键菜单播种讨论' })
  await row.click({ button: 'right' })
  const menu = window.locator('[data-testid="pop-menu"]')
  await expect(menu.getByRole('menuitem', { name: '打开' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '改状态：讨论中' })).toHaveCount(0) // 当前状态不列
  await window.screenshot({ path: screenshotPath('92-discussion-row-menu') })
  await menu.getByRole('menuitem', { name: /^Pin/ }).click()
  await expect(row).toHaveClass(/pinned/)
  await row.click({ button: 'right' })
  await window.locator('[data-testid="pop-menu"]').getByRole('menuitem', { name: '改状态：已定论' }).click()
  await expect(row.locator('.tag')).toHaveText('已定论')
})

test('右栏任务行右键：等待中的任务可以「现在就做」；详情里分支名可拷贝', async () => {
  const { window } = app
  const row = window.locator('.task-item', { hasText: 'TK-7' })
  await row.click({ button: 'right' })
  const menu = window.locator('[data-testid="pop-menu"]')
  await expect(menu.getByRole('menuitem', { name: '拷贝编号与标题' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '现在就做' })).toBeVisible()
  await window.screenshot({ path: screenshotPath('93-task-row-menu') })
  await menu.getByRole('menuitem', { name: '打开' }).click()
  const drawer = window.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible()
  // 分支名收在默认折叠的「更多信息」里（TK-408）
  await drawer.locator('[data-testid="task-more-toggle"]').click()
  await drawer.locator('.mono', { hasText: 'task/TK-7-seed' }).click({ button: 'right' })
  await expect(window.locator('[data-testid="pop-menu"]').getByRole('menuitem', { name: '拷贝分支名' })).toBeVisible()
  await window.keyboard.press('Escape')
})
