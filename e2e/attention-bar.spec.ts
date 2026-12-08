import { expect, test } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 主入口「待你处理」摘要条（TK-457 / onboarding O-6）：
 * 讨论等你回答、Monitor 待批准、配置变更待确认分类计数；点击打开对应详情；处理完自动消失。
 */

let app: AppInstance
const SLUG = 'attn'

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

const doc = (meta: Record<string, string | number | string[]>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

function seedDiscussion(id: string, title: string, status: string): void {
  const dir = join(app.env.dataDir, 'projects', SLUG, 'discussions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${id}-seed.md`),
    doc({ id, title, status, createdBy: `${SLUG}-architect`, subscribers: [`${SLUG}-architect`], linkedDocs: [], createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T02:00:00.000Z' }, `问题：${title}\n\n## 讨论记录\n\n### 2026-12-01 10:00 · ${SLUG}-architect\n\n请回答`)
  )
}

/** 以 architect 会话的身份直连 MCP 调用工具（同 agent-control.spec） */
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

test('创建项目 Attn：没有待处理事项时不显示摘要条', async () => {
  await createProjectViaUi(app.window, { name: 'Attn', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Attn')
  await expect(app.window.locator('[data-testid="timeline"]')).toBeVisible()
  await expect(app.window.locator('[data-testid="attention-bar"]')).toHaveCount(0)
})

test('讨论与 Monitor：分类计数，点击打开详情；处理完自动消失', async () => {
  const page = app.window
  seedDiscussion('D-31', '要不要加深色主题', 'needs-user')
  seedDiscussion('D-32', '默认端口用哪个', 'needs-user')
  seedDiscussion('D-33', '已在讨论的话题', 'discussing')
  const mon = await callAsArchitect('monitor_create', { name: '日志巡检', script: 'sleep 600', instructions: '出现 ERROR 就建任务' })
  expect(mon.isError, mon.text).toBe(false)
  await page.reload()

  const bar = page.locator('[data-testid="attention-bar"]')
  await expect(bar).toBeVisible({ timeout: 30_000 })
  await expect(bar.locator('[data-testid="attention-discussion"]')).toHaveText('2 个讨论等你回答')
  await expect(bar.locator('[data-testid="attention-monitor"]')).toHaveText('1 个 Monitor 待批准')
  await page.screenshot({ path: screenshotPath('200-attention-bar') })

  // 讨论：点击打开等你回答的讨论
  await bar.locator('[data-testid="attention-discussion"]').click()
  const drawer = page.locator('[data-testid="detail-drawer"], .detail-drawer').first()
  await expect(drawer).toContainText(/要不要加深色主题|默认端口用哪个/)
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()

  // Monitor：点击打开详情，批准后这一类消失
  await bar.locator('[data-testid="attention-monitor"]').click()
  const approve = page.locator('[data-testid="monitor-approve"]')
  await expect(approve).toBeVisible()
  await page.screenshot({ path: screenshotPath('201-attention-monitor-detail') })
  await approve.getByRole('button', { name: '批准并启动' }).click()
  await expect(bar.locator('[data-testid="attention-monitor"]')).toHaveCount(0)
  await expect(bar.locator('[data-testid="attention-discussion"]')).toHaveText('2 个讨论等你回答')

  // 讨论都不再等待回答：摘要条整体消失
  for (const id of ['D-31', 'D-32']) seedDiscussion(id, `已处理 ${id}`, 'settled')
  await page.reload()
  await expect(page.locator('[data-testid="timeline"]')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-testid="attention-bar"]')).toHaveCount(0)
})

test('配置变更待确认：摘要条计数，确认弹窗处理后消失', async () => {
  const page = app.window
  const r = await callAsArchitect('flagship_session_update', { session: 'W-1', displayName: '前端组', reason: '按职责统一命名' })
  expect(r.isError, r.text).toBe(false)
  const bar = page.locator('[data-testid="attention-bar"]')
  await expect(bar.locator('[data-testid="attention-agent"]')).toHaveText('1 个配置变更待确认')
  const dialog = page.locator('[data-testid="agent-confirm"]')
  await expect(dialog).toBeVisible()
  await dialog.locator('[data-testid="agent-approve"]').click()
  await expect(dialog).toBeHidden()
  await expect(page.locator('[data-testid="attention-bar"]')).toHaveCount(0)
})
