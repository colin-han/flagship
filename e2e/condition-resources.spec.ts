import { expect, test } from '@playwright/test'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { attachFailureScreenshots, closeApp, createProjectViaUi, expandAdvancedSettings, launchApp, openSettingsViaPush, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 条件资源界面（D-136，docs/requirements/condition-resources.md §5）：设置页新建与试运行 → Architect 提交脚本修改、用户批准
 * → 条件不可用时任务自动挂起，任务详情显示在等什么。
 */

let app: AppInstance

const projectDir = (): string => join(app.env.dataDir, 'projects', 'sigma')
const downFlag = (): string => join(app.env.root, 'vpn-down')
const script = (): string => `if [ -f "${downFlag()}" ]; then echo "连不上 192.0.2.1"; exit 1; fi`

async function architectCall(tool: string, args: Record<string, unknown>): Promise<string> {
  const dir = join(projectDir(), 'mcp')
  const find = (): string | undefined => (existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith('architect.json')) : undefined)
  // 会话的 MCP 配置在项目创建后才写出
  await expect.poll(find, { timeout: 60_000 }).toBeTruthy()
  const config = JSON.parse(readFileSync(join(dir, find() ?? ''), 'utf8')) as { mcpServers: { flagship: { url: string; headers: Record<string, string> } } }
  const { url, headers } = config.mcpServers.flagship
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  try {
    const res = await client.callTool({ name: tool, arguments: args })
    const text = (res.content as { text?: string }[]).map((c) => c.text ?? '').join('\n')
    if (res.isError) throw new Error(text)
    return text
  } finally {
    await client.close()
  }
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  app = await launchApp()
  await createProjectViaUi(app.window, { name: 'Sigma', repoPath: app.env.repoPath })
  await expect.poll(() => existsSync(join(projectDir(), 'project.json')), { timeout: 60_000 }).toBe(true)
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('新建、试运行、批准脚本修改，任务挂起后详情显示在等什么', async () => {
  const page = app.window
  await openSettingsViaPush(app)
  await expandAdvancedSettings(page)
  await page.locator('.settings-nav-item', { hasText: '资源' }).click()
  const section = page.getByTestId('condition-settings')
  await section.scrollIntoViewIfNeeded()
  await section.getByTestId('condition-new').click()
  const form = page.getByTestId('condition-create')
  await form.getByTestId('condition-name').fill('VPN')
  await form.getByTestId('condition-script').fill(script())
  await form.getByTestId('condition-test').click()
  await expect(form.getByTestId('condition-test-result')).toContainText('可用', { timeout: 30_000 })
  await form.getByTestId('condition-create-save').click()
  const card = page.getByTestId('condition-card')
  await expect(card).toHaveCount(1)
  const vpnCard = page.locator('[data-testid="condition-card"][data-resource="CD-1"]')

  // 只改「什么任务需要它」：保存即生效
  await expect(vpnCard.getByTestId('condition-usage')).toHaveAttribute('placeholder', '没有填写')
  await vpnCard.getByTestId('condition-usage').fill('要访问 192.0.2.1 的任务')
  await vpnCard.getByTestId('condition-save').click()
  await expect(vpnCard.getByTestId('condition-save')).toBeDisabled()

  writeFileSync(downFlag(), '')
  await architectCall('resource_condition_submit', { id: 'CD-1', name: 'VPN', script: `${script()}\n# v2`, intervalSec: 30 })
  await expect(vpnCard.getByTestId('condition-pending-script')).toContainText('# v2')
  await vpnCard.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('condition-settings-pending') })
  await vpnCard.getByTestId('condition-approve').click()
  await expect(vpnCard.getByTestId('condition-pending')).toHaveCount(0)
  await expect(vpnCard.getByTestId('condition-usage')).toHaveValue('要访问 192.0.2.1 的任务')

  // 还没批准脚本的新资源也能补写说明
  await architectCall('resource_condition_submit', { name: '内网服务', script: 'true' })
  const unapproved = page.locator('[data-testid="condition-card"][data-resource="CD-2"]')
  await unapproved.getByTestId('condition-usage').fill('访问内网服务的任务')
  await unapproved.getByTestId('condition-save').click()
  await expect(unapproved.getByTestId('condition-save')).toBeDisabled()
  await expect(unapproved.getByTestId('condition-pending-script')).toHaveText('true')

  const created = await architectCall('task_create', { title: '没声明依赖的任务', body: '示例', priority: 'P2', level: 3 })
  expect(created).toContain('CD-1 VPN：要访问 192.0.2.1 的任务')

  await architectCall('task_create', { title: '要连 VPN 的任务', body: '示例', priority: 'P1', level: 3, resources: [{ resource: 'CD-1' }] })
  await expect(vpnCard.getByTestId('condition-status')).toHaveText('不可用', { timeout: 60_000 })
  await expect(vpnCard.getByTestId('condition-waiting')).toContainText('TK-2')
  await vpnCard.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('condition-settings-waiting') })

  await page.locator('.settings-panel').getByRole('button', { name: '返回' }).first().click()
  await page.getByText('要连 VPN 的任务').first().click()
  await expect(page.getByTestId('task-condition-waiting')).toContainText('等VPN恢复', { timeout: 60_000 })
  await page.screenshot({ path: screenshotPath('condition-task-detail'), animations: 'disabled' })
})
