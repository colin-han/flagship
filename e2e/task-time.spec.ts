import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 右栏待发布 / 已完成分组的任务行固定显示时间（TK-379）：合并时间 / 完成时间在状态标签之后，不进 chip 折叠。 */

let app: AppInstance

const doc = (meta: Record<string, unknown>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

const pad = (n: number): string => String(n).padStart(2, '0')
/** 今天的 HH:mm（本地时间），与界面显示的格式一致。 */
const todayHm = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}`
/** 今年里一个不是今天的时刻（界面跨年会带上年份，日期不能写死）。 */
const now = new Date()
const DONE_AT = new Date(now.getFullYear(), 0, now.getMonth() === 0 && now.getDate() === 1 ? 2 : 1, 9, 5)
const DONE_MD = `01-${pad(DONE_AT.getDate())}`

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

test('创建项目，在项目设置里选发布分支并保存，播种待发布与已完成任务', async () => {
  const { window } = app
  // 发布分支必须是仓库里存在的分支（设置里的下拉只列出仓库分支）
  execFileSync('git', ['branch', 'release'], { cwd: app.env.repoPath, stdio: 'ignore' })
  await createProjectViaUi(window, { name: 'Epsilon', repoPath: app.env.repoPath })
  await window.getByRole('button', { name: '项目菜单' }).click()
  await window.getByText('项目设置', { exact: true }).click()
  await window.locator('select[aria-label="发布分支"]').selectOption('release')
  await window.locator('form.project-settings').getByRole('button', { name: '保存', exact: true }).click()
  await expect(window.locator('.settings-savebar')).toContainText('已保存')
  await window.locator('.settings-head').getByRole('button', { name: '返回', exact: true }).click()
  await expect(window.locator('form.project-settings')).toHaveCount(0)

  const root = join(app.env.dataDir, 'projects', 'epsilon')
  mkdirSync(join(root, 'tasks'), { recursive: true })
  const mergedAt = new Date().toISOString()
  const doneAt = DONE_AT.toISOString()
  writeFileSync(
    join(root, 'tasks', 'TK-1-merged-seed.md'),
    doc({ id: 'TK-1', title: '待发布的播种任务', status: 'merged', priority: 'P1', createdBy: 'e2e', branch: 'task/TK-1-seed', mergeCommit: 'abcdef1234567', mergedAt, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: mergedAt }, '## 背景\n\ne2e。\n\n## 进展记录\n')
  )
  writeFileSync(
    join(root, 'tasks', 'TK-2-done-seed.md'),
    doc({ id: 'TK-2', title: '已完成的播种任务', status: 'done', priority: 'P2', createdBy: 'e2e', branch: 'task/TK-2-seed', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: doneAt }, '## 背景\n\ne2e。\n\n## 进展记录\n')
  )
  await window.reload()
  await expect(window.locator('[data-testid="pending-group"] .task-item', { hasText: 'TK-1' })).toBeVisible({ timeout: 30_000 })
})

test('待发布：合并时间固定显示在状态标签之后，悬停显示完整时间，merge chip 只剩提交号', async () => {
  const { window } = app
  const row = window.locator('[data-testid="pending-group"] .task-item', { hasText: 'TK-1' })
  const time = row.locator('[data-testid="task-time"]')
  await expect(time).toHaveText(todayHm(new Date()))
  await expect(time).toHaveAttribute('title', /^合并于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  // 时间紧跟在状态标签之后（task-meta 的第二个子元素）
  const order = await row.locator('.task-meta > *').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid') ?? el.className))
  expect(order.indexOf('task-time')).toBe(1)
  // merge chip 不再重复时间：只有提交号
  const chips = await row.locator('.chip').allTextContents()
  expect(chips.some((c) => c.includes('abcdef1'))).toBe(true)
  expect(chips.some((c) => /\d{2}:\d{2}/.test(c))).toBe(false)
  await window.screenshot({ path: screenshotPath('170-task-time-pending') })
})

test('已完成：完成时间显示为 MM-DD HH:mm（非今天），悬停显示完整时间', async () => {
  const { window } = app
  const group = window.locator('[data-testid="done-group"]')
  if (await group.evaluate((el) => el.classList.contains('collapsed'))) await group.locator('.group-head').first().click()
  const row = group.locator('.task-item', { hasText: 'TK-2' })
  const time = row.locator('[data-testid="task-time"]')
  await expect(time).toHaveText(`${DONE_MD} 09:05`)
  await expect(time).toHaveAttribute('title', `完成于 ${DONE_AT.getFullYear()}-${DONE_MD} 09:05:00`)
  await window.screenshot({ path: screenshotPath('171-task-time-done') })
})
