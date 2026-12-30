import { expect, test, type Page } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 等待中与「现在就做」（D-150 / TK-646）：直接跳过时段、确认后跳过写明的原因、前面的任务没完成时不能跳过，
 * 以及独占批准后列表与详情实时更新。worker 全部禁用，开始后停在待派单，便于核对。
 */

let app: AppInstance
const tasks = (): string => join(app.env.dataDir, 'projects', 'nu', 'tasks')
const file = (id: string): string => join(tasks(), `${id}-seed.md`)
const seed = (id: string, title: string, status: string, extra: string[] = []): void =>
  writeFileSync(
    file(id),
    ['---', `id: "${id}"`, `title: "${title}"`, `status: "${status}"`, 'priority: "P1"', 'level: 1', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', ...extra, '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')
  )
const row = (page: Page, id: string): ReturnType<Page['getByTestId']> => page.getByTestId(`task-row-${id}`)
const hm = (ms: number): string => `${String(new Date(ms).getHours()).padStart(2, '0')}:${String(new Date(ms).getMinutes()).padStart(2, '0')}`
/** 两小时后开始、持续一小时：此刻一定在时段外 */
const later = { start: hm(Date.now() + 2 * 3600_000), end: hm(Date.now() + 3 * 3600_000) }

test.beforeAll(async () => {
  app = await launchApp()
  await createProjectViaUi(app.window, { name: 'Nu', repoPath: app.env.repoPath })
  await expect.poll(() => existsSync(join(app.env.dataDir, 'projects', 'nu', 'project.json')), { timeout: 60_000 }).toBe(true)
  await app.window.evaluate(async () => {
    const project = await window.flagship.getCurrentProject()
    for (const s of project?.sessions ?? []) if (s.role.startsWith('worker')) await window.flagship.setWorkerDisabled(s.role, { disabled: true })
  })
  mkdirSync(tasks(), { recursive: true })
  seed('TK-1', '晚上才做', 'todo', ['schedule:', `  window: "${later.start}-${later.end}"`])
  seed('TK-2', '等外部结论', 'blocked', ['blockedOn:', '  reason: "等外部结论"'])
  seed('TK-3', '等前面的任务', 'blocked', ['dependsOn:', '  - "TK-2"'])
  seed('TK-4', '要独占本机', 'todo', ['resources:', '  - resource: "local:compute"', '    mode: "exclusive"'])
  await app.window.reload()
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('每天的时段：直接开始，时段保留、只跳过这一次', async () => {
  const page = app.window
  await expect(row(page, 'TK-1').getByTestId('task-status')).toContainText('等待中', { timeout: 30_000 })
  await expect(row(page, 'TK-1').getByTestId('task-wait')).toContainText(`每天时段 ${later.start}–${later.end}`)
  await row(page, 'TK-1').click()
  await expect(page.getByTestId('task-wait-card')).toContainText(`每天时段 ${later.start}–${later.end}`)
  await page.screenshot({ path: screenshotPath('646-waiting-schedule'), animations: 'disabled' })
  await page.getByTestId('start-now').click()
  await expect(page.getByTestId('task-wait-card')).toHaveCount(0)
  await expect(row(page, 'TK-1').getByTestId('task-status')).toHaveText('待派单')
  await expect(page.getByTestId('task-queue')).toContainText('都已禁用', { timeout: 30_000 })
  const saved = readFileSync(file('TK-1'), 'utf8')
  expect(saved).toContain(`${later.start}-${later.end}`)
  expect(saved).toContain('skipUntil')
  expect(saved).toContain('用户要求现在就做，跳过了：')
  await page.screenshot({ path: screenshotPath('646-started'), animations: 'disabled' })
})

test('前面的任务没完成：不能跳过，写明在等哪个并能打开', async () => {
  const page = app.window
  await row(page, 'TK-3').click()
  await expect(page.getByTestId('start-now')).toBeDisabled()
  await expect(page.getByTestId('start-now-blocked')).toHaveText('不能跳过：等 TK-2 合并')
  await page.screenshot({ path: screenshotPath('646-cannot-skip'), animations: 'disabled' })
  await page.getByTestId('wait-open-TK-2').click()
  await expect(page.getByTestId('wait-item')).toHaveText('等外部结论')
})

test('写明的原因：先提示还没满足什么，确认后开始', async () => {
  const page = app.window
  await row(page, 'TK-2').click()
  await page.getByTestId('start-now').click()
  await expect(page.getByTestId('start-now-confirm')).toContainText('还没满足：等外部结论')
  await page.screenshot({ path: screenshotPath('646-confirm'), animations: 'disabled' })
  expect(readFileSync(file('TK-2'), 'utf8')).toContain('status: "blocked"')
  await page.getByTestId('start-now-ok').click()
  await expect(page.getByTestId('task-wait-card')).toHaveCount(0)
  await expect(row(page, 'TK-2').getByTestId('task-status')).toHaveText('待派单')
  expect(readFileSync(file('TK-2'), 'utf8')).toMatch(/^status: "?todo"?/m)
})

test('独占：等你批准时排最前、颜色醒目；批准后列表和详情立即更新', async () => {
  const page = app.window
  await row(page, 'TK-4').click()
  await expect(page.getByTestId('wait-item')).toHaveText('独占申请还没提交，等 Architect 处理')
  const at = new Date(Date.now() - 60_000).toISOString()
  const request = { id: 'XR-1', resource: 'local:compute', project: 'nu', task: 'TK-4', order: 0, batch: 'XR-1', reason: '性能测量', status: 'pending', requestedAt: at }
  writeFileSync(join(app.env.dataDir, 'resource-locks.json'), JSON.stringify({ version: 1, nextRequestId: 10, requests: [request], states: [], history: [] }))
  // 可独占期还没到：批准后仍在等，但不再需要用户处理
  await page.evaluate((w) => window.flagship.resourceUpdateDef('local:compute', { exclusiveWindows: [w] }), later)
  await expect(row(page, 'TK-4').getByTestId('task-wait')).toHaveText('等你批准独占（XR-1）', { timeout: 30_000 })
  await expect(row(page, 'TK-4')).toHaveClass(/attention/)
  await expect(page.locator('.task-item').first()).toHaveAttribute('data-testid', 'task-row-TK-4')
  await expect(page.getByTestId('wait-item')).toHaveText('等你批准独占（XR-1）')
  await expect(page.getByTestId('start-now')).toBeDisabled()
  await page.screenshot({ path: screenshotPath('646-needs-user'), animations: 'disabled' })
  await page.getByTestId('resource-approve').click()
  await expect(page.getByTestId('wait-item')).toContainText('XR-1 已批准')
  await expect(row(page, 'TK-4').getByTestId('task-wait')).toContainText('XR-1 已批准')
  await expect(row(page, 'TK-4')).not.toHaveClass(/attention/)
  await page.screenshot({ path: screenshotPath('646-approved'), animations: 'disabled' })
})

test('先等着…：说明与还要等的事分开填写和显示；等到某时间两种设置切换', async () => {
  const page = app.window
  seed('TK-5', '先放一放', 'todo')
  await page.reload()
  await row(page, 'TK-5').click()
  await page.getByTestId('task-adjust-toggle').click()
  await page.getByTestId('block-open').click()
  await page.getByTestId('block-note').fill('排在后面做')
  await expect(page.getByTestId('block-submit')).toBeDisabled()
  await page.getByTestId('block-reason').fill('等对方接口上线')
  await page.screenshot({ path: screenshotPath('647-block-editor'), animations: 'disabled' })
  await page.getByTestId('block-submit').click()
  await expect(page.getByTestId('task-wait-card')).toContainText('等对方接口上线')
  await expect(page.getByTestId('wait-note')).toHaveText('说明：排在后面做')
  await page.screenshot({ path: screenshotPath('647-wait-note'), animations: 'disabled' })

  // 时间设置：每天某时段 → 某个时间之后，旧的那种随之清除
  await row(page, 'TK-1').click()
  await page.getByTestId('task-adjust-toggle').click()
  await expect(page.getByTestId('timing-mode')).toHaveValue('daily')
  await page.getByTestId('timing-mode').selectOption('after')
  await expect(page.getByTestId('timing-window')).toHaveCount(0)
  await page.getByTestId('timing-notbefore').fill('2030-01-01T09:00')
  await page.screenshot({ path: screenshotPath('647-timing-after'), animations: 'disabled' })
  await page.getByTestId('timing-save').click()
  await expect.poll(() => readFileSync(file('TK-1'), 'utf8')).toContain('notBefore')
  expect(readFileSync(file('TK-1'), 'utf8')).not.toContain('schedule:')
})
