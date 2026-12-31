import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, ensureManualNewProjectForm, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 新建项目时选择各档 worker 的数量（TK-619）：默认 1 / 2 / 2，可以全部为 0，建好后仍能添加。 */

let app: AppInstance

test.beforeEach(async () => {
  app = await launchApp()
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
  await closeApp(app)
})

async function createWithCounts(name: string, counts: { H: string; M: string; L: string }, warning: string | null, shot: string): Promise<string[]> {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await ensureManualNewProjectForm(page)
  const form = page.locator('form.new-project')
  await expect(form.getByTestId('worker-count-M')).toHaveValue('2')
  await form.locator('input[placeholder="例如 Flagship"]').fill(name)
  await form.locator('input[placeholder="~/projects/demo"]').fill(app.env.repoPath)
  for (const [tier, n] of Object.entries(counts)) await form.getByTestId(`worker-count-${tier}`).fill(n)
  if (warning === null) await expect(form.getByTestId('worker-counts-warning')).toHaveCount(0)
  else await expect(form.getByTestId('worker-counts-warning')).toContainText(warning)
  await page.screenshot({ path: screenshotPath(shot), fullPage: true })
  await form.getByTestId('new-check-merge').uncheck()
  await form.getByRole('button', { name: '创建项目' }).click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
  const cfg = JSON.parse(readFileSync(join(app.env.dataDir, 'projects', name.toLowerCase(), 'project.json'), 'utf8')) as { sessions: Array<{ role: string; displayName?: string; profileSlot?: string }> }
  return cfg.sessions.filter((s) => s.role.startsWith('worker-')).map((s) => `${s.role}=${s.displayName}:${s.profileSlot}`)
}

const workerRows = () => app.window.locator('.session-row').filter({ has: app.window.locator('[data-role^="worker-"], [data-role^="w-"]') })

test('改数量后创建：左栏的 worker 与所选一致', async () => {
  const workers = await createWithCounts('Kappa', { H: '2', M: '0', L: '1' }, '3 级任务没有 worker 能做', '100-new-project-worker-counts')
  expect(workers).toEqual(['worker-1=W-H-1:worker-high', 'worker-2=W-H-2:worker-high', 'worker-3=W-L-1:worker-low'])
  await expect(workerRows()).toHaveCount(3)
  await app.window.screenshot({ path: screenshotPath('101-new-project-worker-counts-sidebar') })
})

test('0 个 worker：能创建和打开，建好后可以添加', async () => {
  const workers = await createWithCounts('Lambda', { H: '0', M: '0', L: '0' }, '没有 worker，任务不会被执行', '102-new-project-no-worker')
  expect(workers).toEqual([])
  const page = app.window
  await expect(page.locator('[data-testid="group-head-worker"]')).toBeVisible()
  await expect(workerRows()).toHaveCount(0)
  await page.locator('[data-testid="add-worker"]').click()
  await page.locator('[data-testid="detail-drawer"]').getByRole('button', { name: '新增并启动' }).click()
  await expect(workerRows()).toHaveCount(1)
  await page.screenshot({ path: screenshotPath('103-new-project-no-worker-added') })
})
