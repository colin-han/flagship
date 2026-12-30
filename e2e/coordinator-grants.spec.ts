import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 「由协调者安排资源」时的资源面板（TK-645，D-147 §7）：打开开关、先不给的原因、硬条件不满足时「现在就给」被拒、
 * 「现在就给」发放、联合申请、关掉开关后界面复原。协调者是 claude stub，答复经它的对话发 grant_answer。
 */

let app: AppInstance
const iso = (ms: number): string => new Date(ms).toISOString()

test.beforeAll(async () => {
  app = await launchApp()
  await createProjectViaUi(app.window, { name: 'Rho', repoPath: app.env.repoPath })
  const dir = join(app.env.dataDir, 'projects', 'rho')
  await expect.poll(() => existsSync(join(dir, 'project.json')), { timeout: 60_000 }).toBe(true)
  mkdirSync(join(dir, 'tasks'), { recursive: true })
  writeFileSync(
    join(dir, 'tasks', 'TK-7-seed.md'),
    ['---', 'id: "TK-7"', 'title: "跑性能测量"', 'status: "todo"', 'priority: "P1"', 'level: 3', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', 'resources: [{"resource":"local:compute","mode":"exclusive"}]', '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')
  )
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

/** 写一条已批准的独占申请，再让锁管理器重读 */
async function seedRequest(extra: Record<string, unknown> = {}): Promise<void> {
  const request = { id: 'XR-1', resource: 'local:compute', project: 'rho', task: 'TK-7', order: 0, batch: 'XR-1', reason: '性能测量', status: 'approved', requestedAt: iso(Date.now() - 600_000), decidedAt: iso(Date.now() - 300_000), ...extra }
  writeFileSync(join(app.env.dataDir, 'resource-locks.json'), JSON.stringify({ version: 1, nextRequestId: 2, requests: [request], states: [], history: [] }))
  await app.window.evaluate(() => window.flagship.resourceUpdateDef('local:compute', {}))
}

const setAvailability = (availability: 'always' | 'never'): Promise<unknown> => app.window.evaluate((a) => window.flagship.resourceUpdateDef('local:compute', { availability: a }), availability)

const entry = (): Promise<{ version: number; phase: string } | undefined> => app.window.evaluate(async () => (await window.flagship.resourceSnapshot()).grants?.entries.find((e) => e.key === 'XR-1'))

async function openResources(): Promise<void> {
  const page = app.window
  if ((await page.locator('.settings-panel').count()) === 0) await page.getByTestId('open-settings').click()
  const nav = page.getByRole('navigation', { name: '设置分区' })
  if (!(await nav.getByRole('button', { name: '资源', exact: true }).isVisible())) await page.getByTestId('settings-advanced-toggle').click()
  await nav.getByRole('button', { name: '资源', exact: true }).click()
}

async function toggleSwitch(on: boolean): Promise<void> {
  const page = app.window
  await openResources()
  await page.locator('[data-setting-id="coordinatorResources"] input').setChecked(on)
  await page.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect.poll(() => page.evaluate(async () => (await window.flagship.resourceSnapshot()).grants?.active === true)).toBe(on)
}

test('打开开关：资源面板说明由协调者安排，独占时段注明是硬限制', async () => {
  const page = app.window
  await setAvailability('never') // 申请写好之前不发放
  await page.getByTestId('open-settings').click()
  await page.getByRole('navigation', { name: '设置分区' }).getByRole('button', { name: '通用', exact: true }).click()
  await page.locator('[data-setting-id="coordinator"] input').check()
  await openResources()
  await expect(page.getByTestId('resource-coordinator-bar')).toHaveCount(0)
  await toggleSwitch(true)
  await expect(page.getByTestId('resource-coordinator-bar')).toBeVisible()
  await expect(page.getByTestId('resource-hard-limit')).toContainText('不能越过')
  await expect(page.getByTestId('resource-grant-log')).toContainText('还没有记录')
})

test('先不给：面板和任务上显示原因；时段不允许时「现在就给」说明原因；允许后给出', async () => {
  const page = app.window
  await seedRequest()
  await setAvailability('always')
  await expect.poll(async () => (await entry())?.phase, { timeout: 30_000 }).toBe('asking')
  const status = page.getByTestId('resource-queue-status')
  await expect(status).toContainText('正在询问协调者')

  await page.getByTestId('resource-open-coordinator').click()
  const input = page.getByTestId('coordinator-input')
  await expect(input).toBeFocused()
  const answer = { answers: [{ key: 'XR-1', version: (await entry())?.version, give: false, reason: '先跑完全量测试', wait: { until: iso(Date.now() + 3_600_000) } }] }
  await input.fill(`/tool grant_answer ${JSON.stringify(answer)}`)
  await input.press('Enter')
  await expect.poll(async () => (await entry())?.phase, { timeout: 30_000 }).toBe('deferred')
  await page.getByTestId('coordinator-close').click()

  await expect(status).toContainText('协调者先不给：先跑完全量测试')
  const row = page.getByTestId('resource-grant-row').first()
  await expect(row).toContainText('先不给')
  await expect(row).toContainText('协调者')
  await status.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('645-grant-deferred') })

  await setAvailability('never')
  await page.getByTestId('resource-grant-now').click()
  await expect(page.getByTestId('resource-grant-confirm')).toContainText('本机其他任务会停下')
  await page.getByTestId('resource-grant-yes').click()
  await expect(page.getByTestId('resource-grant-error')).toContainText('不在独占时段内')
  await page.screenshot({ path: screenshotPath('645-grant-refused') })

  // 任务详情写着同样的原因
  await page.locator('.settings-panel').getByRole('button', { name: '返回' }).first().click()
  await page.reload() // 看板不监视直接写的任务文件：重载界面读到它
  await page.getByText('跑性能测量').first().click()
  await expect(page.getByTestId('detail-drawer')).toContainText('协调者先不给：先跑完全量测试')
  await page.screenshot({ path: screenshotPath('645-task-reason') })
  await page.keyboard.press('Escape')

  await setAvailability('always')
  await openResources()
  await page.getByTestId('resource-grant-now').click()
  await page.getByTestId('resource-grant-yes').click()
  await expect(page.getByTestId('resource-grant-row').first()).toContainText('现在就给')
  await expect(page.getByTestId('resource-grant-item')).toContainText('已发放', { timeout: 30_000 })
  await page.screenshot({ path: screenshotPath('645-granted') })
})

test('联合申请：写明两个资源，「现在就给」两个一起给', async () => {
  const page = app.window
  const mutex = await page.evaluate(() => window.flagship.mutexCreate({ name: '本地整套服务', usage: '', remindAfterMin: 60, checkCommand: '' }))
  await setAvailability('never')
  await seedRequest({ status: 'suspended', joint: { mutexes: ['MX-1'], deferred: { reason: '服务还在用', wait: { until: iso(Date.now() + 3_600_000) }, at: iso(Date.now()) } } })
  await setAvailability('always')
  await openResources()
  expect(mutex).toBeTruthy()
  await expect(page.getByTestId('resource-queue-joint')).toContainText('本机独占和本地整套服务（一起给）')
  await expect(page.getByTestId('resource-queue-status')).toContainText('服务还在用')
  await page.getByTestId('resource-grant-now').click()
  await expect(page.getByTestId('resource-grant-confirm')).toContainText('本机独占和本地整套服务一起给 TK-7')
  await page.getByTestId('resource-queue-joint').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('645-joint') })
  await page.getByTestId('resource-grant-confirm').getByRole('button', { name: '取消' }).click()
})

test('关掉开关：决定记录和「现在就给」消失', async () => {
  const page = app.window
  await setAvailability('never')
  await toggleSwitch(false)
  await openResources()
  await expect(page.getByTestId('resource-coordinator-bar')).toHaveCount(0)
  await expect(page.getByTestId('resource-grant-log')).toHaveCount(0)
  await expect(page.getByTestId('resource-grant-now')).toHaveCount(0)
  await expect(page.getByTestId('resource-hard-limit')).toHaveCount(0)
})
