import { expect, test } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * agent 操控 R2 写入工具（D-67 / TK-358）的确认路径：
 * - flagship_model_upsert：红色 R2 弹窗，Provider base URL 变更醒目标出；允许后写入 settings.json；
 * - flagship_project_create：R2 弹窗展示新项目的初始配置；允许后在后台建好项目（不占用窗口）。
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

const SLUG = 'omega'

async function callAsArchitect(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const dir = join(app.env.dataDir, 'projects', SLUG, 'mcp')
  const candidates = [`${SLUG}-architect.json`, `${SLUG}-dev-architect.json`].map((f) => join(dir, f))
  await expect.poll(() => candidates.some((f) => existsSync(f)), { timeout: 30_000 }).toBe(true)
  const file = candidates.find((f) => existsSync(f)) as string
  const cfg = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: { flagship: { url: string; headers?: Record<string, string> } } }
  const { url, headers } = cfg.mcpServers.flagship
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: headers ?? {} } }))
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean }
    return { text: r.content.map((x) => x.text).join('\n'), isError: r.isError === true }
  } finally {
    await client.close()
  }
}

const readSettings = (): Record<string, unknown> => {
  const f = join(app.env.dataDir, 'settings.json')
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>) : {}
}

test('创建项目 Omega', async () => {
  await createProjectViaUi(app.window, { name: 'Omega', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Omega')
})

test('flagship_model_upsert：R2 红色弹窗标出 base URL，允许后写入 settings', async () => {
  const page = app.window
  const r = await callAsArchitect('flagship_model_upsert', {
    providers: { 'e2e-gw': { set: { ANTHROPIC_BASE_URL: 'https://gateway.example.invalid/api' }, secretKeys: ['E2E_GW_TOKEN'] } },
    reason: '接入新的网关'
  })
  expect(r.isError).toBe(false)
  expect(r.text).toMatch(/已提交 C-\d+（flagship_model_upsert，R2）/)
  const dialog = page.locator('[data-testid="agent-confirm"]')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute('data-level', 'R2')
  const warn = dialog.locator('[data-testid="agent-diff"] [data-testid="agent-change"][data-warn="true"]')
  await expect(warn).toHaveCount(1)
  await expect(warn).toContainText('https://gateway.example.invalid/api')
  // R2 不提供「30 分钟免确认」
  await expect(dialog.locator('[data-testid="agent-grant"]')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('173-agent-model-upsert-confirm') })
  await dialog.locator('[data-testid="agent-approve"]').click()
  await expect(dialog).toBeHidden()
  await expect
    .poll(() => JSON.stringify((readSettings().modelProviders as Record<string, unknown> | undefined) ?? {}), { timeout: 15_000 })
    .toContain('https://gateway.example.invalid/api')
  const card = page.locator('[data-testid="agent-card"][data-status="approved"]').first()
  await expect(card).toBeVisible()
  await page.screenshot({ path: screenshotPath('174-agent-model-upsert-done') })
})

test('flagship_project_create：R2 弹窗展示初始配置，允许后在后台建好项目', async () => {
  const page = app.window
  const r = await callAsArchitect('flagship_project_create', {
    slug: 'nu',
    name: 'Nu',
    repoPath: app.env.repoPath,
    mainBranch: 'main',
    goal: '由 agent 创建的测试项目',
    worktreeRoot: join(app.env.root, 'worktrees-nu'),
    reason: '需要一个独立的实验项目'
  })
  expect(r.isError).toBe(false)
  expect(r.text).toMatch(/已提交 C-\d+（flagship_project_create，R2）/)
  const dialog = page.locator('[data-testid="agent-confirm"]')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute('data-level', 'R2')
  await expect(dialog).toContainText('新项目 Nu')
  await expect(dialog).toContainText('由 agent 创建的测试项目')
  await expect(dialog).toContainText(app.env.repoPath)
  await page.screenshot({ path: screenshotPath('175-agent-project-create-confirm') })
  await dialog.locator('[data-testid="agent-approve"]').click()
  await expect(dialog).toBeHidden()
  // 项目落盘；当前窗口仍然是 Omega（不被新项目占用）
  await expect.poll(() => existsSync(join(app.env.dataDir, 'projects', 'nu', 'project.json')), { timeout: 60_000 }).toBe(true)
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Omega')
  await expect(page.locator('[data-testid="agent-card"][data-status="approved"]')).toHaveCount(2, { timeout: 60_000 })
  await page.screenshot({ path: screenshotPath('176-agent-project-create-done') })
})
