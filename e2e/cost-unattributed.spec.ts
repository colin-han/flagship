import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 成本面板「未归属」行（TK-475）：建项目助手没建成项目时留下的会话费用，在「全部项目」视图里单独成行。
 * 播种助手会话登记（<数据目录>/cost/setup-sessions.json）与它在临时 HOME 里的 transcript，打开成本面板 `#cost`。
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

test('没建成项目的助手会话费用显示在「未归属」行', async () => {
  const sessionName = 'flagship-dev-setup-e2e-1'
  const repo = app.env.repoPath
  mkdirSync(join(app.env.dataDir, 'cost'), { recursive: true })
  writeFileSync(join(app.env.dataDir, 'cost', 'setup-sessions.json'), JSON.stringify([{ sessionName, repoPath: repo }]))
  const dir = join(app.env.home, '.claude', 'projects', repo.replace(/[^A-Za-z0-9]/g, '-'))
  mkdirSync(dir, { recursive: true })
  const line = JSON.stringify({ type: 'assistant', sessionId: 'su1', timestamp: new Date().toISOString(), message: { id: 'm1', model: 'claude-sonnet-5-5', usage: { input_tokens: 0, output_tokens: 1_000_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })
  writeFileSync(join(dir, 'su1.jsonl'), `${JSON.stringify({ type: 'agent-name', agentName: sessionName, sessionId: 'su1' })}\n${line}\n`)

  const page = app.window
  await createProjectViaUi(page, { name: 'Nu', repoPath: repo })
  await page.goto(`${page.url().split('#')[0]}#cost`)
  await page.reload()
  await expect(page.getByTestId('cost-app')).toBeVisible({ timeout: 30_000 })
  await page.getByRole('tab', { name: /agent|项目/ }).first().click().catch(() => undefined)
  const row = page.locator('.cost-project-row', { hasText: '未归属' })
  await expect(row).toBeVisible({ timeout: 30_000 })
  await expect(row).toContainText('$10')
  await page.screenshot({ path: screenshotPath('475-cost-unattributed-row') })
})
