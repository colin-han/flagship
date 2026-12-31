import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, openNewProjectAdvanced, type AppInstance, ensureManualNewProjectForm } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 新建项目不再逐个选会话模型（TK-298）：表单只有一个必选的「模型 Profile」（默认 Claude Official），
 * 建好的项目引用它，所有会话按角色绑定槽位，默认 5 个 worker（1H/2M/2L，TK-367），显示名为 W-H-1 / W-M-1 / W-M-2 / W-L-1 / W-L-2。
 */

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

test('新项目表单：没有逐个会话的模型选择，只有一个默认 Claude Official 的模型 Profile 下拉', async () => {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await ensureManualNewProjectForm(page)
  const form = page.locator('form.new-project')
  await expect(form.getByText('会话模型')).toHaveCount(0)
  await expect(form.locator('.model-row')).toHaveCount(0)
  const select = form.locator('[data-testid="new-project-model-profile"]')
  // 模型 Profile 在「高级选项」里，默认折叠（新人引导 T4）
  await expect(select).toBeHidden()
  await openNewProjectAdvanced(form)
  await expect(select).toHaveValue('Claude Official')
  await expect(select).toBeEnabled()
  await expect(form).toContainText('决定每个角色用哪个模型，保持默认即可')
  // 槽位映射的细节放在提示的 tooltip 里
  await expect(form.locator('em[title*="对应槽位"]')).toHaveCount(1)
  await page.screenshot({ path: screenshotPath('95-new-project-profile'), fullPage: true })
})

test('创建项目后：引用所选 Profile，会话按角色绑定槽位，显示名正确', async () => {
  const page = app.window
  await page.locator('input[placeholder="例如 Flagship"]').fill('Sigma')
  await page.locator('input[placeholder="~/projects/demo"]').fill(app.env.repoPath)
  await page.getByTestId('new-check-merge').uncheck()
  await page.getByRole('button', { name: '创建项目' }).click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Sigma')

  const cfg = JSON.parse(readFileSync(join(app.env.dataDir, 'projects', 'sigma', 'project.json'), 'utf8')) as {
    modelProfile?: string
    sessions: Array<{ role: string; profileSlot?: string; displayName?: string; workerId?: number }>
  }
  expect(cfg.modelProfile).toBe('Claude Official')
  expect(Object.fromEntries(cfg.sessions.map((s) => [s.role, s.profileSlot]))).toEqual({
    triage: 'triage',
    architect: 'plan',
    'worker-1': 'worker-high',
    'worker-2': 'worker-middle',
    'worker-3': 'worker-middle',
    'worker-4': 'worker-low',
    'worker-5': 'worker-low',
    reviewer: 'reviewer',
    'task-manager': 'triage'
  })
  expect(cfg.sessions.filter((s) => s.displayName).map((s) => `${s.role}=${s.displayName}`)).toEqual(['architect=Architect', 'worker-1=W-H-1', 'worker-2=W-M-1', 'worker-3=W-M-2', 'worker-4=W-L-1', 'worker-5=W-L-2'])
  const row = (role: string) => page.locator('.session-row').filter({ has: page.locator(`[data-role="${role}"]`) })
  await expect(row('worker-1')).toContainText('W-H-1')
  await expect(row('worker-4')).toContainText('W-L-1')
  await expect(row('worker-5')).toContainText('W-L-2')
  // 默认 5 个 worker 都在左栏列出
  await expect(page.locator('.session-row').filter({ has: page.locator('[data-role^="worker-"]') })).toHaveCount(5)
  await page.screenshot({ path: screenshotPath('96-new-project-slots') })
})
