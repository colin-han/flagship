import { expect, test } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { mkdirSync, writeFileSync } from 'node:fs'
import { waitForMcpConfig } from './helpers/mcpConfig'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 主入口输入框上方的「等你回答」提醒条（TK-457 / TK-464 / TK-648）：只显示等待回答（needs-user）且有未读 agent 消息的讨论；
 * 点击打开第一项，打开即已读，条目随之消失；已读但仍等你回答的讨论不在这里；进行中的讨论、任务留言与 Monitor 待批准、配置变更都不在这里。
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
  const { url, headers } = await waitForMcpConfig(dir, (n) => n === `${SLUG}-architect.json` || n === `${SLUG}-dev-architect.json`, 30_000)
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: headers ?? {} } }))
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean }
    return { text: r.content.map((x) => x.text).join('\n'), isError: r.isError === true }
  } finally {
    await client.close()
  }
}

test('创建项目 Attn：没有未读事项时不显示摘要条', async () => {
  await createProjectViaUi(app.window, { name: 'Attn', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Attn')
  await expect(app.window.locator('[data-testid="timeline"]')).toBeVisible()
  await expect(app.window.locator('[data-testid="attention-bar"]')).toHaveCount(0)
})

test('Monitor 待批准与配置变更待确认不在摘要条里（它们有各自的入口）', async () => {
  const page = app.window
  const mon = await callAsArchitect('monitor_create', { name: '日志巡检', script: 'sleep 600', instructions: '出现 ERROR 就建任务' })
  expect(mon.isError, mon.text).toBe(false)
  const r = await callAsArchitect('flagship_session_update', { session: 'W-1', displayName: '前端组', reason: '按职责统一命名' })
  expect(r.isError, r.text).toBe(false)

  // 配置变更的确认弹窗照常出现（不靠摘要条）
  const dialog = page.locator('[data-testid="agent-confirm"]')
  await expect(dialog).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-testid="attention-bar"]')).toHaveCount(0)
  await dialog.locator('[data-testid="agent-approve"]').click()
  await expect(dialog).toBeHidden()
  await expect(page.locator('[data-testid="attention-bar"]')).toHaveCount(0)
})

test('未读的等待回答讨论：计数、点击打开即已读、条目消失；已读但仍等你回答的讨论不显示', async () => {
  const page = app.window
  seedDiscussion('D-31', '要不要加深色主题', 'needs-user')
  seedDiscussion('D-32', '默认端口用哪个', 'needs-user')
  seedDiscussion('D-33', '已在讨论的话题', 'discussing')
  await page.reload()

  const bar = page.locator('[data-testid="attention-bar"]')
  await expect(bar).toBeVisible({ timeout: 30_000 })
  // 三个讨论都有未读 agent 消息（不论状态）
  // 只有两个等待回答的讨论计入（D-33 进行中不提醒）
  const chip = bar.locator('[data-testid="attention-discussion"]')
  await expect(chip).toHaveText('2 个讨论')
  await page.screenshot({ path: screenshotPath('200-attention-bar') })

  // 点击打开第一项：打开即已读，剩一个时直接显示编号和标题
  await chip.click()
  await expect(page.locator('[data-testid="detail-drawer"], .detail-drawer').first()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(chip).toHaveText(/^D-3[12] /)

  await chip.click()
  await page.keyboard.press('Escape')
  // 全部已读：摘要条消失，但 D-31 / D-32 仍是 needs-user（等你回答），不在这里显示
  await expect(page.locator('[data-testid="attention-bar"]')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('[data-testid="timeline"]')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-testid="attention-bar"]')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('201-attention-after-read') })
})

test('⌘D 逐个打开等你回答的讨论；提醒栏上一直显示 ⌘D 提示', async () => {
  const page = app.window
  seedDiscussion('D-34', '第三个问题：是否保留旧接口', 'needs-user')
  seedDiscussion('D-35', '第四个问题：日志保留几天', 'needs-user')
  await page.reload()

  const bar = page.locator('[data-testid="attention-bar"]')
  await expect(bar).toBeVisible({ timeout: 30_000 })
  // 提示不随按键：没有按住 ⌘ 也显示
  await expect(bar.locator('[data-testid="kbd-hint"]')).toHaveText('⌘D')
  await expect(bar.locator('[data-testid="attention-discussion"]')).toHaveText('2 个讨论')
  await page.screenshot({ path: screenshotPath('202-attention-question-cycle') })

  const drawer = page.locator('[data-testid="detail-drawer"], .detail-drawer').first()
  // 第一次按 ⌘D：两个都没看过，先打开其中一个（按顺序）
  await page.keyboard.press('Meta+KeyD')
  await expect(drawer).toBeVisible()
  const firstTitle = /第三个问题/.test((await drawer.textContent()) ?? '') ? '第三个问题' : '第四个问题'
  const secondTitle = firstTitle === '第三个问题' ? '第四个问题' : '第三个问题'
  await expect(drawer).toContainText(firstTitle)
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()

  // 关闭后再按一次：接着走到下一个（它未读，打开即已读）
  await page.keyboard.press('Meta+KeyD')
  await expect(drawer).toBeVisible()
  await expect(drawer).toContainText(secondTitle)
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-testid="attention-bar"]')).toHaveCount(0)
})
