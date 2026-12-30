import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { expect, test, type Locator } from '@playwright/test'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, expandAdvancedSettings, launchApp, openSettingsViaPush, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'
import { waitForMcpConfig } from './helpers/mcpConfig'

/**
 * 互斥资源界面（D-119，TK-545，docs/requirements/mutex-resources.md §5）：设置页新建 → 编辑 → 试运行 → 删除，
 * 以及一次完整流程：任务甲占用 → 任务乙申请后挂起、界面显示在等 → 甲释放 → 乙自动恢复并派单、显示正在使用。
 *
 * 会话是 claude 桩；worker / architect 调用 MCP 工具由测试用各会话的 --mcp-config 直接连 app 的 MCP 服务来代替。
 */

let app: AppInstance

const projectDir = (): string => join(app.env.dataDir, 'projects', 'rho')
/** 占用检查命令读的标记文件：存在 = 占用 */
const busyFlag = (): string => join(app.env.root, 'stack-busy')
const checkCommand = (): string => `if [ -f "${busyFlag()}" ]; then echo "端口 3000 被占用"; exit 1; fi`

async function mcp(session: string, tool: string, args: Record<string, unknown>): Promise<string> {
  const { url, headers } = await waitForMcpConfig(join(projectDir(), 'mcp'), (f) => f === `${session}.json`)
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

/** architect 的会话名（取它的 MCP 配置文件名）；配置随会话启动写出，等它出现 */
async function architect(): Promise<string> {
  const dir = join(projectDir(), 'mcp')
  const find = (): string | undefined => (existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith('architect.json')) : undefined)
  await expect.poll(find, { message: '会话的 MCP 配置应已写出', timeout: 60_000 }).toBeTruthy()
  return (find() ?? '').replace(/\.json$/, '')
}

function taskMeta(id: string): { status: string; assignee: string } {
  const dir = join(projectDir(), 'tasks')
  const file = existsSync(dir) ? readdirSync(dir).find((f) => f.startsWith(`${id}-`)) : undefined
  const text = file ? readFileSync(join(dir, file), 'utf8') : ''
  const field = (k: string): string => new RegExp(`^${k}: "?([^"\\n]*)"?$`, 'm').exec(text)?.[1] ?? ''
  return { status: field('status'), assignee: field('assignee') }
}

/** 等 app 把任务派给某个 worker，并以它的身份确认接受 */
async function claim(id: string): Promise<string> {
  await expect.poll(() => taskMeta(id), { timeout: 60_000 }).toMatchObject({ status: 'in_progress', assignee: expect.stringMatching(/.+/) })
  const worker = taskMeta(id).assignee
  // 休眠的 worker 派单时才唤醒，MCP 配置随启动写出
  await expect.poll(() => existsSync(join(projectDir(), 'mcp', `${worker}.json`)), { timeout: 60_000 }).toBe(true)
  await mcp(worker, 'task_claim', { id })
  return worker
}

async function openResourceSettings(): Promise<Locator> {
  const page = app.window
  await openSettingsViaPush(app)
  await expandAdvancedSettings(page)
  await page.locator('.settings-nav-item', { hasText: '资源' }).click()
  const section = page.getByTestId('mutex-settings')
  await section.scrollIntoViewIfNeeded()
  return section
}

async function closeSettings(): Promise<void> {
  const panel = app.window.locator('.settings-panel')
  if ((await panel.count()) === 0) return
  await panel.getByRole('button', { name: '返回' }).first().click()
  await expect(panel).toHaveCount(0)
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  app = await launchApp()
  await createProjectViaUi(app.window, { name: 'Rho', repoPath: app.env.repoPath })
  await expect.poll(() => existsSync(join(projectDir(), 'project.json')), { timeout: 60_000 }).toBe(true)
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('设置 → 资源：空状态、新建、试运行、编辑、删除', async () => {
  const page = app.window
  const section = await openResourceSettings()
  await expect(page.getByTestId('mutex-empty')).toBeVisible()
  await page.screenshot({ path: screenshotPath('545-settings-empty') })

  await page.getByTestId('mutex-new').click()
  const form = page.getByTestId('mutex-create')
  await form.getByTestId('mutex-create-save').click()
  await expect(form.getByTestId('mutex-error')).toHaveText('请填写名称')
  await form.getByTestId('mutex-name').fill('本地栈')
  await form.getByTestId('mutex-usage').fill('启动：make up；关闭：make down')
  await form.getByTestId('mutex-command').fill(checkCommand())
  await form.getByTestId('mutex-test').click()
  await expect(form.getByTestId('mutex-test-result')).toContainText('空闲', { timeout: 30_000 })
  writeFileSync(busyFlag(), '')
  await form.getByTestId('mutex-test').click()
  await expect(form.getByTestId('mutex-test-result')).toContainText('占用：端口 3000 被占用', { timeout: 30_000 })
  await form.getByTestId('mutex-test-result').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('545-settings-check-busy') })
  rmSync(busyFlag())
  await form.getByTestId('mutex-create-save').click()
  const card = section.getByTestId('mutex-card')
  await expect(card).toHaveCount(1)
  await expect(card.getByTestId('mutex-status')).toHaveText('空闲')

  await expect(card.getByTestId('mutex-save')).toBeDisabled()
  await card.getByTestId('mutex-remind').fill('45')
  await card.getByTestId('mutex-save').click()
  await expect(card.getByTestId('mutex-save')).toBeDisabled()
  await expect.poll(() => readFileSync(join(app.env.dataDir, 'resources.json'), 'utf8')).toContain('"remindAfterMin": 45')

  // 另建一个再删掉
  await page.getByTestId('mutex-new').click()
  await page.getByTestId('mutex-create').getByTestId('mutex-name').fill('临时资源')
  await page.getByTestId('mutex-create-save').click()
  const temp = section.getByTestId('mutex-card').filter({ hasText: '临时资源' })
  await temp.getByTestId('mutex-delete').click()
  await temp.getByTestId('mutex-delete-yes').click()
  await expect(card).toHaveCount(1)
})

test('占用 → 挂起排队 → 释放 → 自动恢复派单；强制释放', async () => {
  const page = app.window
  await closeSettings()
  const create = async (title: string, extra: Record<string, unknown> = {}): Promise<void> => {
    const out = await mcp(await architect(), 'task_create', { title, body: '## 背景\n\ne2e', priority: 'P1', level: 3, ...extra })
    // 建任务本身不立即触发派单检查（等定时轮询）；补一条进展让它马上检查
    await mcp(await architect(), 'task_update', { id: /TK-\d+/.exec(out)?.[0], note: 'e2e：触发派单检查' })
  }
  await create('任务甲：占用本地栈')
  const workerA = await claim('TK-1')
  expect(await mcp(workerA, 'resource_acquire', { taskId: 'TK-1', resource: 'MX-1' })).toContain('已拿到')

  await create('任务乙：也要本地栈')
  const workerB = await claim('TK-2')
  expect(await mcp(workerB, 'resource_acquire', { taskId: 'TK-2', resource: 'MX-1' })).toContain('没有拿到')
  await create('任务丙：开工前就要', { resources: [{ resource: 'MX-1' }] })

  // 挂起列表与任务行
  const rowA = page.locator('.task-item', { hasText: '任务甲' })
  const rowB = page.locator('.task-item', { hasText: '任务乙' })
  await expect(rowA.getByTestId('mutex-holding')).toContainText('本地栈', { timeout: 30_000 })
  await expect(rowB.getByTestId('blocked-reason')).toHaveText('等本地栈：TK-1 正在使用', { timeout: 30_000 })
  await rowB.click()
  await expect(page.getByTestId('task-mutex-waiting')).toHaveText('等本地栈：TK-1 正在使用')
  await page.getByTestId('task-mutex-waiting').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('545-task-waiting'), animations: 'disabled' })

  // 设置页：使用者、两个排队、不能删除；调整顺序后任务上的文字跟着变
  const section = await openResourceSettings()
  const card = section.getByTestId('mutex-card')
  await expect(card.getByTestId('mutex-holder')).toContainText('TK-1 正在使用')
  const items = card.getByTestId('mutex-queue-item')
  await expect(items).toHaveText([/TK-2/, /TK-3/], { timeout: 30_000 })
  await expect(card.getByTestId('mutex-delete')).toBeDisabled()
  await expect(card.getByTestId('mutex-delete-blocked')).toContainText('TK-1')
  await card.getByTestId('mutex-status').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('545-settings-in-use-queued') })

  const original = await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getSize() ?? [1280, 800])
  await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(760, 700))
  await card.getByTestId('mutex-status').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('545-settings-narrow') })
  await app.electronApp.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0]?.setSize(s[0] ?? 1280, s[1] ?? 800), original)

  await items.first().getByRole('button', { name: '下移 TK-2' }).click()
  await expect(items).toHaveText([/TK-3/, /TK-2/])
  await closeSettings()
  await expect(rowB.getByTestId('blocked-reason')).toContainText('前面还有 1 个')
  await openResourceSettings()
  await items.first().getByRole('button', { name: '下移 TK-3' }).click()
  await expect(items).toHaveText([/TK-2/, /TK-3/])
  await closeSettings()

  // 甲释放 → 乙自动恢复、派单并取得
  await mcp(workerA, 'resource_release', { taskId: 'TK-1', resource: 'MX-1' })
  await expect.poll(() => taskMeta('TK-2').status, { timeout: 60_000 }).toBe('in_progress')
  await claim('TK-2')
  await expect(rowB.getByTestId('mutex-holding')).toContainText('本地栈', { timeout: 30_000 })
  await expect(rowA.getByTestId('mutex-holding')).toHaveCount(0)
  await rowB.click()
  await expect(page.getByTestId('task-mutex-holding')).toContainText('正在使用：本地栈')
  await page.getByTestId('task-mutex-holding').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('545-task-holding'), animations: 'disabled' })

  // 强制释放：二次确认并说明不会关掉服务
  await openResourceSettings()
  await expect(card.getByTestId('mutex-holder')).toContainText('TK-2 正在使用')
  await card.getByTestId('mutex-force').click()
  await expect(card.getByTestId('mutex-force-confirm')).toContainText('不会关掉正在运行的服务')
  await card.getByTestId('mutex-force-yes').click()
  await expect(card.getByTestId('mutex-history')).toContainText('强制释放')
  await expect(card.getByTestId('mutex-holder').filter({ hasText: 'TK-2' })).toHaveCount(0)
})
