import { expect, test } from '@playwright/test'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 状态窗口记录 Jev 调用成本（TK-485）：Jev 是 HTTP 接口、没有 transcript，调用记在项目数据目录的 jev-usage.jsonl，
 * 评测功能已删除（TK-486），它留下的历史记录在数据目录 cost/jev-eval-usage.jsonl，仍要显示。这里播种两类记录（合成数据），打开状态窗口 `#cost`，
 * 断言项目下出现「Jev（分诊）」行、「未归属」下出现「Jev（评测）」行，且金额按 jev-latest 输入价（0.042 美元 / 百万 token）计。
 * 真实调用路径（分诊 / 评测各种结果写记录）由 vitest 的 userInputJev / jevUsage 用例覆盖：e2e 的 app 不能注入假的 Jev fetch。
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

test('状态窗口显示「Jev（分诊）」与「Jev（评测）」', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Nu', repoPath: app.env.repoPath })
  const projectDir = join(app.env.dataDir, 'projects', 'nu')
  await expect.poll(() => existsSync(join(projectDir, 'project.json')), { timeout: 60_000 }).toBe(true)
  const t = new Date().toISOString()
  appendFileSync(join(projectDir, 'jev-usage.jsonl'), `${JSON.stringify({ t, slug: 'nu', purpose: 'triage', model: 'jev-latest', inputTokens: 100_000_000, costUsd: 4.2, result: 'direct', inputSeq: 1 })}\n`)
  mkdirSync(join(app.env.dataDir, 'cost'), { recursive: true })
  appendFileSync(join(app.env.dataDir, 'cost', 'jev-eval-usage.jsonl'), `${JSON.stringify({ t, purpose: 'eval', model: 'jev-latest', inputTokens: 50_000_000, costUsd: 2.1, result: 'ok' })}\n`)

  await page.goto(`${page.url().split('#')[0]}#cost`)
  await page.reload()
  await expect(page.getByTestId('cost-app')).toBeVisible({ timeout: 30_000 })
  await page.getByRole('tab', { name: /agent|项目/ }).first().click().catch(() => undefined)
  const project = page.locator('.cost-project-row', { hasText: 'Nu' })
  await expect(project).toBeVisible({ timeout: 30_000 })
  await expect(project).toContainText('$4.2')
  await project.click() // 展开项目看 agent 行
  const unowned = page.locator('.cost-project-row', { hasText: '未归属' })
  await expect(unowned).toContainText('$2.1')
  await unowned.click()
  const table = page.getByTestId('cost-app')
  await expect(table.getByText('Jev（分诊）')).toBeVisible()
  await expect(table.getByText('Jev（评测）')).toBeVisible()
  await page.screenshot({ path: screenshotPath('485-cost-jev') })
})
