import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { expect, test } from '@playwright/test'
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'
import { waitForMcpConfig } from './helpers/mcpConfig'

/**
 * 联合申请的完整流程（TK-641，D-147 §7）：任务持有独占 → 中途要互斥资源 → 协调者先不给 → 任务挂起、释放全部资源、其他任务恢复
 * → 等的任务结束后两个一起再问 → 一起发放并派单。申请、批准、答复都走真实接口，不直接写锁文件。
 * 会话是 claude 桩：worker / Architect 的工具调用由测试用各自的 MCP 配置代发，协调者的答复经它的对话发出。
 */

let app: AppInstance
const projectDir = (): string => join(app.env.dataDir, 'projects', 'rho')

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

async function architect(): Promise<string> {
  const dir = join(projectDir(), 'mcp')
  await waitForMcpConfig(dir, (f) => f.endsWith('architect.json'))
  return (readdirSync(dir).find((f) => f.endsWith('architect.json')) ?? '').replace(/\.json$/, '')
}

function taskText(id: string): string {
  const dir = join(projectDir(), 'tasks')
  const file = existsSync(dir) ? readdirSync(dir).find((f) => f.startsWith(`${id}-`)) : undefined
  return file ? readFileSync(join(dir, file), 'utf8') : ''
}
const field = (id: string, k: string): string => new RegExp(`^${k}: "?([^"\\n]*)"?$`, 'm').exec(taskText(id))?.[1] ?? ''
const status = (id: string): string => field(id, 'status')

/** 等 app 派出任务，并以那个 worker 的身份确认接受 */
async function claim(id: string): Promise<string> {
  await expect.poll(() => status(id) === 'in_progress' && field(id, 'assignee') !== '', { message: `${id} 应已派出`, timeout: 60_000 }).toBe(true)
  const worker = field(id, 'assignee')
  await mcp(worker, 'task_claim', { id })
  return worker
}

/** 桩里的会话状态：让 app 看到 worker 在运行 / 停下 */
function setSession(name: string, state: 'busy' | 'idle'): void {
  const file = join(app.env.root, 'stub-sessions.jsonl')
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { name: string; status: string })
  const next = lines.map((l) => JSON.stringify(l.name === name ? { ...l, status: state } : l)).join('\n')
  writeFileSync(`${file}.new`, `${next}\n`)
  renameSync(`${file}.new`, file)
}
const sessionStatus = (name: string): Promise<string | undefined> =>
  app.window.evaluate(async (n) => (await window.flagship.getSessions()).find((s) => s.name === n)?.status, name)

const snapshot = () => app.window.evaluate(() => window.flagship.resourceSnapshot())
const entry = async (key: string) => (await snapshot()).grants?.entries.find((e) => e.key === key)
const requestStatus = async (): Promise<string | undefined> => (await snapshot()).requests.find((r) => r.id === 'XR-1')?.status
const holder = async (): Promise<string | undefined> => (await snapshot()).mutexes?.find((v) => v.id === 'MX-1')?.holder?.task

/** 等协调者被问到这条申请，再经它的对话答复 */
async function answer(key: string, a: { give: boolean; reason: string; wait?: unknown }): Promise<void> {
  const page = app.window
  await expect.poll(async () => (await entry(key))?.phase, { message: `应在询问 ${key}`, timeout: 60_000 }).toBe('asking')
  const version = (await entry(key))?.version
  if (!(await page.getByTestId('coordinator-float').isVisible())) await page.keyboard.press('Meta+Shift+KeyE')
  const input = page.getByTestId('coordinator-input')
  await input.fill(`/tool grant_answer ${JSON.stringify({ answers: [{ key, version, ...a }] })}`)
  await input.press('Enter')
  await expect(page.getByTestId('coordinator-msg-assistant').last()).toContainText(`${key}：已接受`, { timeout: 30_000 })
}

test.beforeAll(async () => {
  app = await launchApp({
    beforeLaunch: async (env) => {
      const file = join(env.dataDir, 'settings.json')
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), coordinator: true, coordinatorResources: true }))
    }
  })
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

test('持有独占时要互斥资源：先不给 → 挂起并释放全部 → 条件满足后一起再问 → 一起发放并派单', async () => {
  test.setTimeout(300_000)
  const page = app.window
  await page.evaluate(() => window.flagship.mutexCreate({ name: '本地整套服务', usage: '', remindAfterMin: 60, checkCommand: '' }))
  await page.evaluate(() => window.flagship.resourceUpdateDef('local:compute', { availability: 'never' }))
  const lead = await architect()
  const create = (title: string): Promise<string> => mcp(lead, 'task_create', { title, body: '## 背景\n\ne2e', priority: 'P1', level: 3 })

  // TK-1 申请独占；TK-2 是普通任务，先开工
  await create('跑性能测量')
  await mcp(lead, 'resource_request', { tasks: ['TK-1'], reason: '性能测量' })
  await page.getByTestId('resource-approve').click()
  await create('跑全量测试')
  await mcp(lead, 'task_update', { id: 'TK-2', note: 'e2e：触发派单检查' })
  await claim('TK-2')

  // 协调者同意 → TK-2 让停，TK-1 拿到独占
  await page.evaluate(() => window.flagship.resourceUpdateDef('local:compute', { availability: 'always' }))
  await answer('XR-1', { give: true, reason: '现在可以跑' })
  const worker = await claim('TK-1')
  expect(await requestStatus()).toBe('running')
  expect(status('TK-2')).toBe('blocked')

  // 中途要互斥资源：等答复时保留独占、不挂起
  expect(await mcp(worker, 'resource_acquire', { taskId: 'TK-1', resource: 'MX-1' })).toContain('保留独占')
  await expect.poll(async () => (await entry('rho:TK-1'))?.phase, { timeout: 30_000 }).toBe('asking')
  expect([status('TK-1'), await requestStatus(), await holder()]).toEqual(['in_progress', 'running', undefined])

  // 先不给：worker 还在收尾时不释放，停下后全部释放，TK-2 恢复
  setSession(worker, 'busy')
  await expect.poll(() => sessionStatus(worker), { timeout: 60_000 }).toBe('busy')
  await answer('rho:TK-1', { give: false, reason: '先跑完全量测试', wait: { tasks: [{ project: 'rho', task: 'TK-2' }] } })
  await expect.poll(() => status('TK-1'), { timeout: 30_000 }).toBe('blocked')
  expect(await requestStatus()).toBe('running')
  setSession(worker, 'idle')
  await expect.poll(requestStatus, { timeout: 60_000 }).toBe('suspended')
  expect(await holder()).toBeUndefined()
  const tester = await claim('TK-2')
  await page.getByTestId('coordinator-close').click()
  await page.locator('.task-item', { hasText: '跑性能测量' }).click()
  await expect(page.getByTestId('detail-drawer')).toContainText('先跑完全量测试')
  await page.screenshot({ path: screenshotPath('641-joint-waiting'), animations: 'disabled' })

  // 等的任务结束：两个合成一条再问，同意后一起发放并派单，不用重新批准
  await mcp(tester, 'task_update', { id: 'TK-2', status: 'done', note: '全部通过' })
  await expect.poll(async () => (await entry('XR-1'))?.phase, { timeout: 60_000 }).toBe('asking')
  expect(await entry('XR-1')).toMatchObject({ joint: true, resources: ['local:compute', 'MX-1'], why: 'condition' })
  await answer('XR-1', { give: true, reason: '测试通过了' })
  await claim('TK-1')
  expect([await requestStatus(), await holder()]).toEqual(['running', 'TK-1'])
  expect((await snapshot()).requests).toHaveLength(1)
  await page.getByTestId('coordinator-close').click()
  await expect(page.locator('.task-item', { hasText: '跑性能测量' }).getByTestId('mutex-holding')).toContainText('本地整套服务')
  await page.screenshot({ path: screenshotPath('641-joint-granted'), animations: 'disabled' })
})
