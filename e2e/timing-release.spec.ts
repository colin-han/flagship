import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 任务详情「立即开始」（TK-613）：限制提示消失，执行时段保留、只跳过这一次。 */

let app: AppInstance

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

test('时段外的任务点「立即开始」：提示消失，执行时段保留', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Nu', repoPath: app.env.repoPath })
  const tasks = join(app.env.dataDir, 'projects', 'nu', 'tasks')
  mkdirSync(tasks, { recursive: true })
  // 两小时后开始、持续一小时：此刻一定在时段外
  const hour = new Date().getHours()
  const at = (h: number): string => `${String(h % 24).padStart(2, '0')}:00`
  const window = `${at(hour + 2)}-${at(hour + 3)}`
  const task = (id: string, extra: string[]): string =>
    ['---', `id: "${id}"`, `title: "定时任务 ${id}"`, 'priority: "P1"', 'level: 3', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', ...extra, '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')
  // TK-1 依赖挂起中的 TK-2：解除时间限制后也不会被派走，任务文件便于核对
  const file = join(tasks, 'TK-1-timed.md')
  writeFileSync(file, task('TK-1', ['status: "todo"', 'schedule:', `  window: "${window}"`, 'dependsOn:', '  - "TK-2"']))
  writeFileSync(join(tasks, 'TK-2-dep.md'), task('TK-2', ['status: "blocked"', 'blockedOn:', '  reason: "e2e"']))
  await page.reload()

  await page.getByText('定时任务 TK-1').first().click()
  const hold = page.getByTestId('timing-hold')
  await expect(hold).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('timing-release')).toHaveAttribute('title', /只跳过这一次/)
  await page.screenshot({ path: screenshotPath('613-timing-hold'), animations: 'disabled' })

  await page.getByTestId('timing-release').click()
  await expect(hold).toHaveCount(0)
  const saved = readFileSync(file, 'utf8')
  expect(saved).toContain(window)
  expect(saved).toContain('skipUntil')
  await page.screenshot({ path: screenshotPath('613-timing-released'), animations: 'disabled' })
})
