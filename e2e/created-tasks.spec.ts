import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * Monitor 设置页「概览」的「创建的任务」列表（TK-304）；scheduler 的生成任务以「运行记录」为唯一入口（TK-309）：
 * 概览只放一行入口，运行记录表的「已生成」行带任务标题与优先级 / 级别。
 */

let app: AppInstance
const projectDir = (): string => join(app.env.dataDir, 'projects', 'mu')

const task = (id: string, title: string, createdBy: string, createdAt: string): string =>
  ['---', `id: "${id}"`, `title: "${title}"`, 'status: "blocked"', 'priority: "P1"', 'level: 3', `createdBy: "${createdBy}"`, `createdAt: "${createdAt}"`, `updatedAt: "${createdAt}"`, 'blockedOn:', '  reason: "e2e"', '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')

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

test('创建项目 Mu，新建 Monitor，播种 scheduler 与任务', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Mu', repoPath: app.env.repoPath })
  await page.getByRole('button', { name: '新增 Monitor' }).click()
  const form = page.locator('[data-testid="new-monitor-form"]')
  await form.locator('[data-testid="monitor-name-input"]').fill('日志监视')
  await form.locator('textarea').nth(0).fill('echo hi')
  await form.locator('textarea').nth(1).fill('出现 ERROR 就建任务')
  await form.getByRole('button', { name: /创建|新增|保存/ }).first().click()
  await expect(page.locator('.monitor-row').first()).toBeVisible()
  const monitorSession = await page.evaluate(async () => {
    const api = (globalThis as unknown as { flagship: { listMonitors(): Promise<Array<{ sessionName: string }>> } }).flagship
    return (await api.listMonitors())[0]?.sessionName ?? ''
  })
  expect(monitorSession).not.toBe('')

  mkdirSync(join(projectDir(), 'schedulers'), { recursive: true })
  mkdirSync(join(projectDir(), 'tasks'), { recursive: true })
  writeFileSync(
    join(projectDir(), 'schedulers', 'S-1-weekly.md'),
    ['---', 'id: "S-1"', 'name: "weekly"', 'title: "每周报告"', 'enabled: false', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', 'cron: "0 4 * * 0"', 'task:', '  title: "每周报告"', '  priority: "P2"', 'skipIfOpen: true', '---', '', '生成报告。', '', '## 运行记录', '- 2026-02-01 04:00 · 触发：生成 TK-11', '- 2026-03-01 04:00 · 触发：生成 TK-12', '- 2026-03-08 04:00 · 触发：跳过（上次未结束）', ''].join('\n')
  )
  writeFileSync(join(projectDir(), 'tasks', 'TK-11-from-scheduler-old.md'), task('TK-11', '计划任务生成的旧任务', 'scheduler:S-1', '2026-02-01T00:00:00.000Z'))
  writeFileSync(join(projectDir(), 'tasks', 'TK-12-from-scheduler-new.md'), task('TK-12', '计划任务生成的新任务', 'scheduler:S-1', '2026-03-01T00:00:00.000Z'))
  writeFileSync(join(projectDir(), 'tasks', 'TK-13-from-monitor.md'), task('TK-13', 'Monitor 发现的问题', monitorSession, '2026-03-02T00:00:00.000Z'))
  writeFileSync(join(projectDir(), 'tasks', 'TK-14-other.md'), task('TK-14', '别人建的任务', 'someone-else', '2026-03-03T00:00:00.000Z'))
  await page.reload()
  await expect(page.locator('.scheduler-row').first()).toBeVisible({ timeout: 30_000 })
})

test('scheduler 概览：只放生成任务的入口行；点「查看运行记录」切到运行记录', async () => {
  const page = app.window
  await page.locator('.scheduler-row').first().click()
  const entry = page.locator('[data-testid="scheduler-created-entry"]')
  await expect(entry).toBeVisible({ timeout: 15_000 })
  await expect(entry).toContainText('已生成 2 个任务')
  await expect(entry).toContainText('TK-12')
  await expect(page.locator('[data-testid="scheduler-created-tasks"]')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('94-scheduler-overview-entry') })
  await page.locator('[data-testid="scheduler-to-runs"]').click()
  await expect(page.locator('[data-testid="scheduler-log"]')).toBeVisible()
})

test('scheduler 运行记录：已生成行显示任务号、标题、状态与优先级 / 级别，点击打开任务详情', async () => {
  const page = app.window
  const log = page.locator('[data-testid="scheduler-log"]')
  await expect(log).toBeVisible({ timeout: 15_000 })
  const runTask = log.locator('[data-testid="scheduler-run-task"]')
  await expect(runTask).toHaveCount(2)
  await expect(log).toContainText('计划任务生成的新任务')
  await expect(log).toContainText('计划任务生成的旧任务')
  await expect(log).not.toContainText('Monitor 发现的问题')
  await expect(log.locator('.sch-task-title').first()).toHaveAttribute('title', '计划任务生成的新任务')
  await expect(log).toContainText('P1 · L3')
  await expect(log).toContainText('跳过')
  await page.screenshot({ path: screenshotPath('95-scheduler-runs-tasks') })
  await runTask.first().click()
  await expect(page.locator('[data-testid="detail-drawer"]')).toContainText('TK-12')
})

test('Monitor 概览：列出该 Monitor 创建的任务；没有时显示空状态文案', async () => {
  const page = app.window
  await page.locator('.monitor-row').first().click()
  const section = page.locator('[data-testid="monitor-created-tasks"]')
  await expect(section).toBeVisible({ timeout: 15_000 })
  const rows = section.locator('[data-testid="created-task"]')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('TK-13')
  await expect(section).not.toContainText('TK-14')
  await page.screenshot({ path: screenshotPath('95-monitor-created-tasks') })
})
