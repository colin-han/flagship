import { expect, test, type Locator } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * TK-543：「正在做什么」最多两行、超出省略、悬停看完整文字；reviewer 停在合并临时分支上合并时显示可点开的任务标签。
 */

let app: AppInstance

interface StubSession {
  sessionId: string
  name: string
  cwd: string
  status: string
}

const stateFile = (): string => join(app.env.root, 'stub-sessions.jsonl')
const sessions = (): StubSession[] => readFileSync(stateFile(), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as StubSession)
const session = (role: string): StubSession => sessions().find((s) => s.name.endsWith(`-${role}`)) as StubSession

/** 让某个会话忙碌，stub 总结回 text */
const busyWith = (role: string, text: string): void => {
  const s = session(role)
  writeFileSync(join(app.env.home, '.claude-stub-activity'), text)
  const dir = join(app.env.home, '.claude', 'projects', s.cwd.replace(/[^A-Za-z0-9]/g, '-'))
  mkdirSync(dir, { recursive: true })
  const entry = { type: 'assistant', uuid: `${role}-1`, timestamp: new Date().toISOString(), message: { model: 'claude-haiku-4-5', content: [{ type: 'text', text: '开始处理' }] } }
  writeFileSync(join(dir, `${s.sessionId}.jsonl`), `${JSON.stringify(entry)}\n`)
  writeFileSync(stateFile(), sessions().map((x) => `${JSON.stringify(x.name === s.name ? { ...x, status: 'busy' } : x)}\n`).join(''))
}

const measure = (line: Locator): Promise<{ lines: number; clipped: boolean }> =>
  line.evaluate((el) => ({ lines: Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)), clipped: el.scrollHeight > el.clientHeight + 1 }))

test.beforeAll(async () => {
  app = await launchApp({
    beforeLaunch: async (env) => {
      const file = join(env.dataDir, 'settings.json')
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), watchdog: { intervalSec: 5 } }))
    }
  })
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('一行 / 两行 / 超长省略；reviewer 合并中显示任务标签并能点开', async () => {
  test.setTimeout(600_000)
  const page = app.window
  await createProjectViaUi(page, { name: 'Lay', repoPath: app.env.repoPath })
  await expect.poll(() => (existsSync(stateFile()) ? sessions().filter((s) => s.name.startsWith('lay-')).length : 0), { timeout: 60_000 }).toBeGreaterThanOrEqual(4)
  await page.getByTestId('group-head-infra').click() // INFRA 默认折叠
  const lineOf = (role: string): Locator => page.locator('.session-row', { has: page.locator(`[data-testid="row-role"][data-role="${role}"]`) }).getByTestId('row-activity')

  const short = '运行单元测试'
  const medium = '整理左栏成员状态显示的样式并核对两行时的行高和悬停提示里内容' // 正好 30 个汉字（提示词上限）
  expect([...medium]).toHaveLength(30)
  const long = '整理左栏成员状态显示的样式并核对两行时的行高，然后补充端到端用例、截图和需求文档里对应的规则说明段落'
  for (const [role, text] of [['architect', short], ['triage', medium], ['task-manager', long]] as const) {
    busyWith(role, text)
    await expect(lineOf(role)).toBeVisible({ timeout: 100_000 })
    await expect(lineOf(role)).toHaveAttribute('title', new RegExp(`^${text}\\n更新于 \\d{2}:\\d{2}$`))
  }
  expect(await measure(lineOf('architect'))).toEqual({ lines: 1, clipped: false })
  expect(await measure(lineOf('triage'))).toEqual({ lines: 2, clipped: false })
  expect(await measure(lineOf('task-manager'))).toEqual({ lines: 2, clipped: true })
  await page.locator('.sidebar').screenshot({ path: screenshotPath('543-activity-lines') })

  // reviewer 切到合并临时分支、任务在 review（工作目录干净，没有 MERGE_HEAD）
  const now = new Date()
  const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, '0')).join('')
  const taskFile = ['---', 'id: "TK-1"', 'title: "合并示例任务"', 'status: "review"', 'priority: "P2"', 'createdBy: "e2e"', `createdAt: "${now.toISOString()}"`, `updatedAt: "${now.toISOString()}"`, '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')
  const tasksDir = join(app.env.dataDir, 'projects', 'lay', 'tasks')
  mkdirSync(tasksDir, { recursive: true })
  writeFileSync(join(tasksDir, 'TK-1-merge.md'), taskFile)
  // 外部写的任务文件不会推送：做一次看板变更让界面重新读取
  await page.evaluate(() => (globalThis as unknown as { flagship: { createPhase(i: { title: string }): Promise<unknown> } }).flagship.createPhase({ title: '触发刷新' }))
  execFileSync('git', ['switch', '-c', `review/TK-1-${stamp}`], { cwd: session('reviewer').cwd, stdio: 'ignore' })
  const row = page.locator('.session-row', { has: page.locator('[data-testid="row-role"][data-role="reviewer"]') })
  const chip = row.getByTestId('task-chip')
  await expect(chip).toContainText('TK-1 合并中', { timeout: 40_000 })
  await expect(row.getByTestId('merging-info')).toHaveCount(0)
  await page.locator('.sidebar').screenshot({ path: screenshotPath('543-reviewer-merging') })

  // 窄左栏
  const handle = await page.getByTestId('sidebar-resizer').boundingBox()
  if (!handle) throw new Error('找不到左栏拖拽条')
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 200)
  await page.mouse.down()
  await page.mouse.move(100, handle.y + 200, { steps: 5 })
  await page.mouse.up()
  await page.locator('.sidebar').screenshot({ path: screenshotPath('543-sidebar-narrow') })
  await expect(chip).toBeVisible()

  await expect(chip).toHaveAttribute('title', /TK-1 · 合并示例任务\n合并中 \d+ 分钟/)
  await chip.click()
  await expect(page.getByTestId('detail-drawer')).toContainText('合并示例任务', { timeout: 20_000 })
})
