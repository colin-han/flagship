import { expect, test } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 讨论 ↔ 任务双向关联与结论区（D-95 A + B，TK-468）：
 * 任务详情显示「关联讨论」、讨论详情显示「关联任务」与结论卡片，互相可点击跳转；
 * 用户在讨论里回复后，关联任务的进展记录自动多一条「用户在 D-n 回复」。
 */

let app: AppInstance
const SLUG = 'links'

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

/** architect 建的讨论号（新项目自带一个需求讨论，编号由创建结果决定） */
let DID = ''

const drawer = () => app.window.getByTestId('detail-drawer')
const title = () => drawer().locator('.drawer-title')

/** 以 architect 会话的身份直连 MCP 调用工具（同 attention-bar.spec） */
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

test('创建项目，architect 建讨论（带结论段）与关联它的任务', async () => {
  await createProjectViaUi(app.window, { name: 'Links', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Links')
  const d = await callAsArchitect('discussion_create', { title: '导出格式', body: '要支持哪些导出格式。\n\n## 结论\n\n- 先做 CSV\n- JSON 以后再说', needsUser: false })
  expect(d.isError, d.text).toBe(false)
  DID = /D-\d+/.exec(d.text)?.[0] ?? ''
  expect(DID).not.toBe('')
  const t = await callAsArchitect('task_create', { title: '实现 CSV 导出', body: '## 背景\n见讨论\n\n## 要做什么\nCSV\n\n## 验收条件\n能导出', priority: 'P2', level: 4, discussions: [DID] })
  expect(t.isError, t.text).toBe(false)
  expect(t.text).toContain(`关联讨论 ${DID}`)
  await expect(app.window.locator('.task-item', { hasText: 'TK-1' })).toBeVisible({ timeout: 20_000 })
})

test('任务详情显示关联讨论，点击打开讨论：关联任务列表与结论卡片可见，点回任务', async () => {
  const { window } = app
  await window.locator('.task-item', { hasText: 'TK-1' }).first().click()
  await expect(title()).toContainText('TK-1')
  const linked = drawer().getByTestId('task-discussions')
  await expect(linked).toContainText(DID)
  await expect(linked).toContainText('讨论中')
  await window.screenshot({ path: screenshotPath('468-task-linked-discussions') })

  await linked.locator(`a[data-ref="${DID}"]`).click()
  await expect(title()).toContainText(DID)
  const tasks = drawer().getByTestId('discussion-linked-tasks')
  await expect(tasks.getByTestId('linked-task-TK-1')).toContainText('实现 CSV 导出')
  const conclusion = drawer().getByTestId('discussion-conclusion')
  await expect(conclusion).toContainText('结论（草拟，尚未定论）')
  await expect(conclusion).toContainText('先做 CSV')
  await window.screenshot({ path: screenshotPath('468-discussion-linked-tasks') })

  await tasks.locator('a[data-ref="TK-1"]').click()
  await expect(title()).toContainText('TK-1')
})

test('用户在讨论里回复：关联任务的进展记录自动追加「用户在 D-n 回复」；定论后结论卡片变为已定论', async () => {
  const { window } = app
  await drawer().getByTestId('task-discussions').locator(`a[data-ref="${DID}"]`).click()
  await expect(title()).toContainText(DID)
  const reply = drawer().locator('.drawer-reply textarea')
  await reply.fill('JSON 也一起做吧')
  await reply.press('Enter')
  await expect(drawer().locator('.drawer-reply textarea')).toHaveValue('')

  const r = await callAsArchitect('discussion_reply', { id: DID, body: '按用户意见定论', status: 'settled' })
  expect(r.isError, r.text).toBe(false)
  await expect(drawer().getByTestId('discussion-conclusion')).toContainText('✓ 结论')

  await drawer().getByTestId('discussion-linked-tasks').locator('a[data-ref="TK-1"]').click()
  await expect(title()).toContainText('TK-1')
  const body = drawer().getByTestId('task-body')
  await expect(body).toContainText(`用户在 ${DID} 回复`)
  await expect(body).toContainText('JSON 也一起做吧')
  await expect(body).toContainText(`${DID} 已定论，结论`)
  await expect(drawer().getByTestId('task-discussions')).toContainText('已定论')
  await window.screenshot({ path: screenshotPath('468-task-synced-notes') })
})
