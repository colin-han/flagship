import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 左栏「正在做什么」（TK-540 / D-118）：stub 会话置为忙碌并给一份合成的会话记录，约 15 秒后名字下面出现总结
 * （stub claude 回固定文字）；长文本单行截断；空闲消失；设置关掉后隐藏；状态窗口单列「活动总结」。
 */

let app: AppInstance

interface StubSession {
  id: string
  sessionId: string
  name: string
  cwd: string
  status: string
}

const stateFile = (): string => join(app.env.root, 'stub-sessions.jsonl')
const sessions = (): StubSession[] => readFileSync(stateFile(), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as StubSession)
const setStatus = (name: string, status: string): void =>
  writeFileSync(stateFile(), sessions().map((s) => `${JSON.stringify(s.name === name ? { ...s, status } : s)}\n`).join(''))

/** 合成的会话记录（放在临时 HOME 下，与 app 读取的位置一致） */
const writeTranscript = (s: StubSession, say: string): void => {
  const dir = join(app.env.home, '.claude', 'projects', s.cwd.replace(/[^A-Za-z0-9]/g, '-'))
  mkdirSync(dir, { recursive: true })
  const entry = { type: 'assistant', uuid: say, timestamp: new Date().toISOString(), message: { model: 'claude-haiku-4-5', content: [{ type: 'text', text: say }] } }
  writeFileSync(join(dir, `${s.sessionId}.jsonl`), `${JSON.stringify(entry)}\n`)
}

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

test('忙碌时显示、长文本截断、空闲时消失、设置关掉后隐藏，费用进状态窗口', async () => {
  test.setTimeout(420_000) // 窗口不可见时会话状态 30 秒才轮询一次
  const page = app.window
  await createProjectViaUi(page, { name: 'Act', repoPath: app.env.repoPath })
  // 等到全部受管会话都起来（改状态文件时不与 stub 追加并发）；目标用 architect（INFRA 分组默认折叠，看不到）
  await expect.poll(() => (existsSync(stateFile()) ? sessions().filter((s) => s.name.startsWith('act-')).length : 0), { timeout: 60_000 }).toBeGreaterThanOrEqual(4)
  const target = sessions().find((s) => s.name.endsWith('-architect')) as StubSession
  const long = '整理左栏成员状态显示的样式并补充一段很长很长的说明文字用来检查两行放不下时在末尾省略'
  writeFileSync(join(app.env.home, '.claude-stub-activity'), long)
  writeTranscript(target, '我先读一下左栏的代码')
  setStatus(target.name, 'busy')

  const line = page.getByTestId('row-activity')
  await expect(line).toBeVisible({ timeout: 100_000 })
  await expect(line).toHaveCount(1)
  await expect(line).toContainText('整理左栏成员状态')
  await expect(line).toHaveAttribute('title', /更新于 \d{2}:\d{2}/)
  expect(await line.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  await page.locator('.sidebar').screenshot({ path: screenshotPath('540-activity-busy') })

  setStatus(target.name, 'idle')
  await expect(line).toHaveCount(0, { timeout: 60_000 })
  await page.locator('.sidebar').screenshot({ path: screenshotPath('540-activity-idle') })

  writeTranscript(target, '现在运行单元测试')
  setStatus(target.name, 'busy')
  // 距上次调用不足一分钟时要等到满一分钟
  await expect(line).toBeVisible({ timeout: 130_000 })

  await page.evaluate(() => (window as unknown as { flagship: { updateSettings(p: unknown): Promise<unknown> } }).flagship.updateSettings({ showActivity: false }))
  await expect(line).toHaveCount(0, { timeout: 20_000 })
  await page.locator('.sidebar').screenshot({ path: screenshotPath('540-activity-off') })

  await page.goto(`${page.url().split('#')[0]}#cost`)
  await page.reload()
  await expect(page.getByTestId('cost-app')).toBeVisible({ timeout: 30_000 })
  const usage = readFileSync(join(app.env.dataDir, 'projects', 'act', 'activity-usage.jsonl'), 'utf8').split('\n').filter(Boolean)
  expect(usage).toHaveLength(2)
  await expect(page.getByText('活动总结').first()).toBeVisible({ timeout: 30_000 })
  await page.getByRole('tab', { name: '按项目 / agent' }).click()
  const project = page.locator('.cost-project-row', { hasText: 'Act' })
  await expect(project).toBeVisible({ timeout: 30_000 })
  await project.click()
  await expect(page.getByTestId('cost-app').getByText('活动总结')).toBeVisible()
  await page.screenshot({ path: screenshotPath('540-activity-cost') })
})
