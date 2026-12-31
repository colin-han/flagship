import { expect, test } from '@playwright/test'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, openNewProjectAdvanced, type AppInstance, ensureManualNewProjectForm } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 新建项目预检探测的是所选模型 Profile 实际用到的 Model Provider，不再写死 claude-official：
 * 只配了第三方 provider、没有官方登录的用户也能创建项目。
 * 表单默认选中第一个 Profile（没有手动选过时 modelProfile 是空串），预检请求必须带上这个默认值——
 * 否则按"未引用 Profile"回退到 claude-official。
 * stub claude：对 claude-official 的探测失败（临时 HOME 里的 marker 文件），对自定义 provider 的探测成功。
 */
let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp({
    beforeLaunch: async (env) => {
      const file = join(env.dataDir, 'settings.json')
      const settings = JSON.parse(await fs.readFile(file, 'utf8')) as { modelProviders?: unknown; modelProfiles?: unknown }
      const slot = { model: 'glm-4.7', modelProvider: 'glm' }
      settings.modelProviders = { glm: { set: { ANTHROPIC_BASE_URL: 'https://glm.example.invalid/api/anthropic' }, clear: [], secretKeys: [] } }
      settings.modelProfiles = { GLM: { plan: slot, triage: slot, reviewer: slot, 'worker-high': slot, 'worker-middle': slot, 'worker-low': slot } }
      await fs.writeFile(file, JSON.stringify(settings))
      await fs.writeFile(join(env.home, '.claude-stub-official-ping-fails'), '')
    }
  })
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('只有第三方 provider、没有官方登录：预检按默认 Profile 的 provider 探测并通过，可以创建项目', async () => {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await ensureManualNewProjectForm(page)
  await openNewProjectAdvanced(page.locator('form.new-project'))
  await expect(page.locator('[data-testid="new-project-model-profile"]')).toHaveValue('GLM')
  await page.locator('input[placeholder="例如 Flagship"]').fill('GlmOnly')
  await page.locator('input[placeholder="~/projects/demo"]').fill(app.env.repoPath)
  const panel = page.locator('[data-testid="preflight"]')
  await expect(panel).toContainText('glm 凭据有效', { timeout: 20_000 })
  await expect(panel).not.toContainText('claude-official')
  await expect(panel).not.toContainText('凭据无效')
  await page.screenshot({ path: screenshotPath('70-preflight-provider-probe') })
  await page.getByTestId('new-check-merge').uncheck()
  await page.getByRole('button', { name: '创建项目' }).click()
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('GlmOnly', { timeout: 90_000 })
  await page.screenshot({ path: screenshotPath('71-preflight-provider-probe-created') })
})
