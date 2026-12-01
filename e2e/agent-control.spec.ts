import { expect, test } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * agent 操控 Flagship（D-67 / TK-356）：architect 经 MCP 调用 R1 工具 flagship_session_update →
 * 项目窗口弹出确认框（调用者 / 工具 / 级别 / 逐字段 diff / 理由）→ 允许 → app 执行、左栏生效、时间线卡片显示已执行；
 * 再发一个请求 → 拒绝（附备注）→ 不生效、卡片显示已拒绝。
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

const SLUG = 'kappa'
const rowOf = (role: string) => app.window.locator('.session-row').filter({ has: app.window.locator(`[data-role="${role}"]`) })

/** 以 architect 会话的身份（app 写在项目数据目录 mcp/ 下的配置）直连 MCP 调用工具，返回文本结果 */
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

test('创建项目 Kappa', async () => {
  await createProjectViaUi(app.window, { name: 'Kappa', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Kappa')
})

test('architect 请求改 worker 显示名：弹窗显示 diff 与理由，允许后生效', async () => {
  const page = app.window
  const r = await callAsArchitect('flagship_session_update', { session: 'W-1', displayName: '前端组', reason: '按职责统一命名' })
  expect(r.isError).toBe(false)
  expect(r.text).toMatch(/^已提交 C-1（flagship_session_update，R1）/)
  const dialog = page.locator('[data-testid="agent-confirm"]')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute('data-level', 'R1')
  await expect(dialog).toContainText('W-0（Architect）')
  await expect(dialog).toContainText('flagship_session_update')
  await expect(dialog.locator('[data-testid="agent-reason"]')).toHaveText('按职责统一命名')
  const diff = dialog.locator('[data-testid="agent-diff"] tbody tr')
  await expect(diff).toHaveCount(1)
  await expect(diff.first()).toContainText('显示名')
  await expect(diff.first().locator('.agent-diff-after')).toHaveText('前端组')
  await page.screenshot({ path: screenshotPath('170-agent-confirm-dialog') })
  await dialog.locator('[data-testid="agent-approve"]').click()
  await expect(dialog).toBeHidden()
  await expect(rowOf('worker-1')).toContainText('前端组')
  const card = page.locator('[data-testid="agent-card"]').first()
  await expect(card).toHaveAttribute('data-status', 'approved')
  await expect(card.locator('[data-testid="agent-card-status"]')).toHaveText('已允许并执行')
  await page.screenshot({ path: screenshotPath('171-agent-card-approved') })
})

test('拒绝：附备注，不生效，卡片显示已拒绝', async () => {
  const page = app.window
  const r = await callAsArchitect('flagship_session_update', { session: 'W-1', displayName: '后端组', reason: '试试另一个名字' })
  expect(r.text).toMatch(/^已提交 C-2/)
  const dialog = page.locator('[data-testid="agent-confirm"]')
  await expect(dialog).toBeVisible()
  await dialog.locator('[data-testid="agent-note"]').fill('保持现在的名字')
  await dialog.locator('[data-testid="agent-reject"]').click()
  await expect(dialog).toBeHidden()
  await expect(rowOf('worker-1')).toContainText('前端组')
  const card = page.locator('[data-testid="agent-card"][data-status="rejected"]')
  await expect(card).toHaveCount(1)
  await expect(card).toContainText('备注：保持现在的名字')
  await page.screenshot({ path: screenshotPath('172-agent-card-rejected') })
})

test('跨项目调用被直接拒绝，不进入确认', async () => {
  const cross = await callAsArchitect('flagship_session_update', { session: 'W-1', displayName: 'X', reason: 'r', project: 'other' })
  expect(cross.isError).toBe(true)
  expect(cross.text).toContain('只能修改你所在的项目')
  await expect(app.window.locator('[data-testid="agent-confirm"]')).toBeHidden()
})
