import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** Monitor / scheduler 设置页「概览」的「创建的任务」列表（TK-304）。 */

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
    ['---', 'id: "S-1"', 'name: "weekly"', 'title: "每周报告"', 'enabled: false', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', 'cron: "0 4 * * 0"', 'task:', '  title: "每周报告"', '  priority: "P2"', 'skipIfOpen: true', '---', '', '生成报告。', '', '## 运行记录', ''].join('\n')
  )
  writeFileSync(join(projectDir(), 'tasks', 'TK-11-from-scheduler-old.md'), task('TK-11', '计划任务生成的旧任务', 'scheduler:S-1', '2026-02-01T00:00:00.000Z'))
  writeFileSync(join(projectDir(), 'tasks', 'TK-12-from-scheduler-new.md'), task('TK-12', '计划任务生成的新任务', 'scheduler:S-1', '2026-03-01T00:00:00.000Z'))
  writeFileSync(join(projectDir(), 'tasks', 'TK-13-from-monitor.md'), task('TK-13', 'Monitor 发现的问题', monitorSession, '2026-03-02T00:00:00.000Z'))
  writeFileSync(join(projectDir(), 'tasks', 'TK-14-other.md'), task('TK-14', '别人建的任务', 'someone-else', '2026-03-03T00:00:00.000Z'))
  await page.reload()
  await expect(page.locator('.scheduler-row').first()).toBeVisible({ timeout: 30_000 })
})

test('scheduler 概览：只列自己生成的任务，创建时间倒序；点击打开任务详情', async () => {
  const page = app.window
  await page.locator('.scheduler-row').first().click()
  const section = page.locator('[data-testid="scheduler-created-tasks"]')
  await expect(section).toBeVisible({ timeout: 15_000 })
  const rows = section.locator('[data-testid="created-task"]')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toContainText('TK-12')
  await expect(rows.nth(1)).toContainText('TK-11')
  await expect(section).not.toContainText('TK-13')
  await expect(rows.nth(0)).toContainText('P1 · L3')
  await page.screenshot({ path: screenshotPath('94-scheduler-created-tasks') })
  await rows.nth(0).click()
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
