import { expect, test } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { attachFailureScreenshots, closeApp, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 建项目助手（D-96 场景一，TK-472）：「＋ 新项目」默认进入助手 → 选仓库 → 助手经 setup_* MCP 工具写预览
 * → 用户在预览里改一条任务 → 创建项目 → 看板上有 D-1（需求初稿）与首批讨论 / 任务，助手会话文件已清理。
 * claude 是 stub（不会真的连 MCP），测试按助手的 MCP 配置文件直接调用 setup_* 工具，走的是同一条服务端路径。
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

interface McpConfigFile {
  mcpServers: { flagship: { url: string; headers: Record<string, string> } }
}

async function connectAssistant(id: string): Promise<Client> {
  const file = join(app.env.dataDir, 'setup', id, 'mcp', `${id}.json`)
  const cfg = JSON.parse(readFileSync(file, 'utf8')) as McpConfigFile
  const c = new Client({ name: 'e2e-setup', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(cfg.mcpServers.flagship.url), { requestInit: { headers: cfg.mcpServers.flagship.headers } }))
  return c
}

test('建项目助手：选仓库 → 助手写预览 → 改一条任务 → 创建项目，看板有首批讨论与任务', async () => {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  const assistant = page.getByTestId('setup-assistant')
  await expect(assistant).toBeVisible()
  await page.getByTestId('setup-repo-input').fill(app.env.repoPath)
  await page.getByTestId('setup-start').click()

  // 助手已启动：拿到会话编号，按它的 MCP 配置像助手一样调用 setup_* 工具
  await expect(assistant).toHaveAttribute('data-setup-id', /^setup-/)
  const id = (await assistant.getAttribute('data-setup-id')) ?? ''
  const preview = page.getByTestId('setup-preview')
  await expect(page.getByTestId('setup-name')).toHaveValue(/.+/) // 名称先按仓库目录名给出
  const c = await connectAssistant(id)
  const call = (name: string, args: Record<string, unknown>): Promise<unknown> => c.callTool({ name, arguments: args })
  await call('setup_settings', { name: 'Setup Demo', mainBranch: 'main', goal: '用助手建的演示项目' })
  await call('setup_requirement', { text: '# 需求初稿\n\n一个演示项目。' })
  await call('setup_discussion', { title: '技术选型', body: '用什么框架？' })
  await call('setup_task', { title: '搭项目骨架', body: '## 背景\n新项目\n## 要做什么\n骨架\n## 验收条件\n能跑', priority: 'P0', level: 4 })
  await call('setup_task', { title: '补 README', body: '写说明', priority: 'P2', level: 5 })
  await c.close()

  await expect(page.getByTestId('setup-name')).toHaveValue('Setup Demo')
  await expect(page.getByTestId('setup-main-branch')).toHaveValue('main')
  await expect(preview.getByTestId('setup-discussion')).toHaveCount(1)
  const tasks = preview.getByTestId('setup-task')
  await expect(tasks).toHaveCount(2)

  // 用户在预览里改第一条任务：标题与级别
  await tasks.first().getByTestId('setup-item-edit').click()
  const editing = preview.locator('.setup-item.editing')
  await editing.getByTestId('setup-item-title').fill('搭项目骨架（含 CI）')
  await editing.getByTestId('setup-item-level').selectOption('3')
  await editing.getByRole('button', { name: '保存' }).click()
  await expect(tasks.first()).toContainText('搭项目骨架（含 CI）')
  await expect(tasks.first()).toContainText('P0 · L3')
  // 删掉第二条
  await tasks.nth(1).getByTestId('setup-item-remove').click()
  await expect(tasks).toHaveCount(1)
  await page.screenshot({ path: screenshotPath('150-setup-assistant-preview'), fullPage: true })

  await expect(page.getByTestId('setup-create')).toBeEnabled()
  await page.getByTestId('setup-create').click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Setup Demo')

  // 看板：D-1 是需求初稿，D-2 是首批讨论；任务是用户改过的那一条
  const board = await page.evaluate(async () => {
    const api = (globalThis as unknown as { flagship: { listDiscussions(): Promise<{ id: string; title: string; body: string }[]>; listTasks(): Promise<{ id: string; title: string; priority: string; level?: number; status: string }[]> } }).flagship
    return { discussions: await api.listDiscussions(), tasks: await api.listTasks() }
  })
  expect(board.discussions.map((d) => [d.id, d.title])).toEqual([
    ['D-1', 'requirement'],
    ['D-2', '技术选型']
  ])
  expect(board.discussions[0].body).toContain('# 需求初稿')
  expect(board.tasks.map((t) => [t.title, t.priority, t.level])).toEqual([['搭项目骨架（含 CI）', 'P0', 3]])

  // 助手会话名记进项目配置（成本归属 TK-475），助手会话文件已删除
  const cfg = JSON.parse(readFileSync(join(app.env.dataDir, 'projects', 'setup-demo', 'project.json'), 'utf8')) as { setupAssistantSession?: string; goal: string }
  expect(cfg.setupAssistantSession).toMatch(/^flagship-dev-setup-/)
  expect(cfg.goal).toBe('用助手建的演示项目')
  await expect.poll(() => existsSync(join(app.env.dataDir, 'setup', id))).toBe(false)
  await page.screenshot({ path: screenshotPath('151-setup-assistant-created'), fullPage: true })
})

test('建项目助手：随时切到手动表单并带上仓库；取消即清理助手', async () => {
  const page = app.window
  // 左栏「＋ 新项目」在新窗口打开（TK-299）
  const opened = app.electronApp.waitForEvent('window')
  await page.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const win = await opened
  await win.waitForLoadState('domcontentloaded')
  const assistant = win.getByTestId('setup-assistant')
  await expect(assistant).toBeVisible({ timeout: 30_000 })
  await win.getByTestId('setup-repo-input').fill(app.env.repoPath)
  await win.getByTestId('setup-start').click()
  await expect(assistant).toHaveAttribute('data-setup-id', /^setup-/)
  const id = (await assistant.getAttribute('data-setup-id')) ?? ''
  expect(existsSync(join(app.env.dataDir, 'setup', id))).toBe(true)

  await win.getByTestId('setup-manual').click()
  const form = win.locator('form.new-project')
  await expect(form).toBeVisible()
  await expect(form.locator('input[placeholder="/path/to/repo"]')).toHaveValue(app.env.repoPath)
  // 切走即结束助手、删除会话文件
  await expect.poll(() => existsSync(join(app.env.dataDir, 'setup', id))).toBe(false)

  // 手动表单可以切回助手，仓库一并带回
  await win.getByTestId('new-project-use-assistant').click()
  await expect(win.getByTestId('setup-repo-input')).toHaveValue(app.env.repoPath)
  await win.getByTestId('setup-start').click()
  await expect(assistant).toHaveAttribute('data-setup-id', /^setup-/)
  const id2 = (await assistant.getAttribute('data-setup-id')) ?? ''
  await win.getByTestId('setup-cancel').click()
  await expect(assistant).toHaveCount(0)
  await expect.poll(() => existsSync(join(app.env.dataDir, 'setup', id2))).toBe(false)
})
