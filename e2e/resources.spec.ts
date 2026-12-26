import { expect, test, type Page } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, expandAdvancedSettings, launchApp, openSettingsViaPush, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 资源与独占锁界面（TK-493，docs/requirements/resources.md §7）：顶部状态条（让出中 / 独占中 / 到期提醒）、
 * 设置 → 资源（可独占期、宽限、提醒、队列、历史、立即结束）、独占申请确认卡、任务详情的资源信息。
 *
 * 状态由测试直接写锁文件（<数据目录>/resource-locks.json）驱动，再经 resourceUpdateDef 让锁管理器重读并广播；
 * 可独占期用「相对现在」的 HH:MM 构造，全部是合成数据，不依赖真实耗时。真实调度（夺锁 / 让出 / 到期 / 释放）由 vitest 覆盖。
 */

const LOCK = 'local:compute'
let app: AppInstance

const locksPath = (): string => join(app.env.dataDir, 'resource-locks.json')
const projectDir = (): string => join(app.env.dataDir, 'projects', 'nu')
const iso = (ms: number): string => new Date(ms).toISOString()
const hm = (ms: number): string => `${String(new Date(ms).getHours()).padStart(2, '0')}:${String(new Date(ms).getMinutes()).padStart(2, '0')}`

interface Req {
  id: string
  task: string
  order?: number
  batch?: string
  status: string
  reason?: string
  notBefore?: string
}

const request = (r: Req): Record<string, unknown> => ({
  id: r.id,
  resource: LOCK,
  project: 'nu',
  task: r.task,
  order: r.order ?? 0,
  batch: r.batch ?? r.id,
  reason: r.reason ?? '性能测量：压测 Flagship 的并发会话',
  status: r.status,
  requestedAt: iso(Date.now() - 600_000),
  ...(r.status === 'pending' ? {} : { decidedAt: iso(Date.now() - 300_000) }),
  ...(r.notBefore ? { notBefore: r.notBefore } : {})
})

/** 写锁文件（保留 nextRequestId 等字段的合法结构），再让锁管理器重读并广播最新状态。 */
async function seed(page: Page, file: { requests: Req[]; state?: Record<string, unknown>; history?: { text: string }[] }): Promise<void> {
  writeFileSync(
    locksPath(),
    `${JSON.stringify({
      version: 1,
      nextRequestId: 10,
      requests: file.requests.map(request),
      states: file.state ? [{ resource: LOCK, ...file.state }] : [],
      history: (file.history ?? []).map((h, i) => ({ at: iso(Date.now() - (60 - i) * 60_000), resource: LOCK, text: h.text }))
    }, null, 2)}\n`
  )
  // 重读锁文件并广播：把宽限设成当前值（不改定义）
  await page.evaluate(() => window.flagship.resourceUpdateDef('local:compute', {}))
}

/** 把可独占期设成「相对现在」的区间（分钟偏移，可以是负的；可跨零点）。 */
async function setWindow(page: Page, fromMin: number, toMin: number): Promise<void> {
  const start = hm(Date.now() + fromMin * 60_000)
  const end = hm(Date.now() + toMin * 60_000)
  await page.evaluate(([s, e]) => window.flagship.resourceUpdateDef('local:compute', { exclusiveWindows: [{ start: s, end: e }] }), [start, end])
}

/** 关闭设置页（设置页打开时右栏与任务列表不显示） */
async function closeSettings(page: Page): Promise<void> {
  const panel = page.locator('.settings-panel')
  if ((await panel.count()) === 0) return
  await panel.getByRole('button', { name: '返回' }).first().click()
  await expect(panel).toHaveCount(0)
}

const taskFile = (id: string, title: string, status: string, extra: string[] = []): string =>
  ['---', `id: "${id}"`, `title: "${title}"`, `status: "${status}"`, 'priority: "P1"', 'level: 3', 'createdBy: "e2e"', 'createdAt: "2030-01-01T00:00:00.000Z"', 'updatedAt: "2030-01-01T00:00:00.000Z"', ...extra, '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')

test.beforeAll(async () => {
  app = await launchApp()
  await createProjectViaUi(app.window, { name: 'Nu', repoPath: app.env.repoPath })
  await expect.poll(() => existsSync(join(projectDir(), 'project.json')), { timeout: 60_000 }).toBe(true)
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('共享状态：标题栏没有资源徽标，界面与以前一致', async () => {
  const page = app.window
  await expect(page.getByTestId('titlebar')).toBeVisible()
  await expect(page.getByTestId('titlebar-badge-resource')).toHaveCount(0)
  await expect(page.getByTestId('resource-confirm')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('493-shared-no-bar') })
})

test('独占申请确认卡：展示申请项目 / 任务顺序 / 理由 / 影响，允许后进入队列', async () => {
  const page = app.window
  mkdirSync(join(projectDir(), 'tasks'), { recursive: true })
  writeFileSync(join(projectDir(), 'tasks', 'TK-1-running.md'), taskFile('TK-1', '正在执行的共享任务', 'in_progress'))
  await setWindow(page, 120, 240) // 可独占期还没到：批准后不会立刻让出
  await seed(page, { requests: [{ id: 'XR-1', task: 'TK-7', order: 0, status: 'pending' }, { id: 'XR-2', task: 'TK-8', order: 1, batch: 'XR-1', status: 'pending' }] })
  const card = page.getByTestId('resource-confirm')
  await expect(card).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('resource-confirm-project')).toHaveText('Nu')
  await expect(page.getByTestId('resource-confirm-tasks').locator('li')).toHaveText(['TK-7', 'TK-8'])
  await expect(page.getByTestId('resource-confirm-reason')).toContainText('性能测量')
  await expect(page.getByTestId('resource-confirm-impact')).toContainText('1')
  await expect(card.getByRole('button')).toHaveText(['拒绝', '允许，但从明晚开始', '允许'])
  await page.screenshot({ path: screenshotPath('493-confirm-card') })
  await page.getByTestId('resource-approve').click()
  await expect(card).toHaveCount(0)
  await expect.poll(() => (JSON.parse(readFileSync(locksPath(), 'utf8')) as { requests: { status: string }[] }).requests.map((r) => r.status)).toEqual(['approved', 'approved'])
})

test('设置 → 资源：队列非空但不在可独占期、编辑可独占期与宽限、调整队列、取消、历史', async () => {
  const page = app.window
  await openSettingsViaPush(app)
  await expandAdvancedSettings(page)
  await page.locator('.settings-nav-item', { hasText: '资源' }).click()
  const settings = page.getByTestId('resource-settings')
  await expect(settings).toBeVisible()
  await expect(page.getByTestId('resource-phase')).toHaveText('共享')
  await expect(page.getByTestId('resource-queue-hint')).toContainText('队列中有 2 条申请，不在可独占期')
  await expect(page.getByTestId('titlebar-badge-resource')).toHaveCount(0) // 共享状态不显示状态条
  const items = page.getByTestId('resource-queue-item')
  await expect(items).toHaveCount(2)
  await expect(items.first()).toContainText('TK-7')
  await page.screenshot({ path: screenshotPath('493-settings-queue-not-in-window') })

  // 调整顺序：TK-7 下移
  await items.first().getByRole('button', { name: /下移/ }).click()
  await expect(items.first()).toContainText('TK-8')
  await expect(items.nth(1)).toContainText('TK-7')

  // 编辑让出宽限与到期提醒；非法值给出错误
  await page.getByTestId('resource-grace').fill('20')
  await page.getByTestId('resource-expiry').fill('45')
  await page.getByTestId('resource-save').click()
  await expect(page.getByTestId('resource-saved')).toBeVisible()
  const defs = JSON.parse(readFileSync(join(app.env.dataDir, 'resources.json'), 'utf8')) as { preemptGraceMin: number; expiryWarnMin: number }[]
  expect(defs[0]).toMatchObject({ preemptGraceMin: 20, expiryWarnMin: 45 })
  await page.getByTestId('resource-grace').fill('abc')
  await expect(page.getByTestId('resource-form-error')).toContainText('让出宽限')
  await expect(page.getByTestId('resource-save')).toBeDisabled()
  await page.getByTestId('resource-grace').fill('20')

  // 取消一条申请
  await items.nth(1).getByTestId('resource-queue-cancel').click()
  await expect(items).toHaveCount(1)
  await expect(page.getByTestId('resource-history')).toContainText('已取消')

  // 可独占期支持跨零点：改成 22:00–06:00。放在队列断言之后（TK-51）：
  // 22:00–06:00 期间运行时它包含「现在」，真实调度会立即授权剩下的申请、清空队列，
  // 不能再放在会数队列项的步骤前面（与下方「先清空队列再设包含现在」的段落同理）
  const w = page.getByTestId('resource-window').first()
  await w.getByTestId('resource-window-start').fill('22:00')
  await w.getByTestId('resource-window-end').fill('06:00')
  await expect(w).toContainText('次日')
  await page.getByTestId('resource-save').click()
  await expect.poll(() => (JSON.parse(readFileSync(join(app.env.dataDir, 'resources.json'), 'utf8')) as { exclusiveWindows: unknown[] }[])[0].exclusiveWindows).toEqual([{ start: '22:00', end: '06:00' }])
  await page.screenshot({ path: screenshotPath('493-settings-resources') })
})

test('让出中：状态条显示等待任务数与剩余宽限，点击打开设置 → 资源；任务详情显示因资源挂起的原因', async () => {
  const page = app.window
  await closeSettings(page)
  await page.evaluate(() => window.flagship.resourceUpdateDef('local:compute', { preemptGraceMin: 15 }))
  // 先清空队列再把可独占期设成包含现在（否则前面批准的申请会被真实调度立即授权）
  await seed(page, { requests: [] })
  await setWindow(page, -60, 180)
  mkdirSync(join(projectDir(), 'tasks'), { recursive: true })
  // 一个仍在执行的共享任务：它让「等待 N 个任务停下」的 N 至少为 1
  writeFileSync(join(projectDir(), 'tasks', 'TK-2-running.md'), taskFile('TK-2', '仍在执行的共享任务', 'in_progress'))
  writeFileSync(join(projectDir(), 'tasks', 'TK-3-yielded.md'), taskFile('TK-3', '被让出挂起的任务', 'blocked', ['blockedOn:', '  reason: "资源让出：本机计算资源将被独占（nu TK-7）"']))
  await seed(page, {
    requests: [{ id: 'XR-1', task: 'TK-7', status: 'approved' }],
    state: { phase: 'yielding', request: 'XR-1', yieldStartedAt: iso(Date.now() - 60_000), windowEnd: iso(Date.now() + 180 * 60_000) }
  })
  await page.reload() // 看板不监视外部写入的任务文件：重载界面以读到刚写入的任务
  // 标题栏右侧是紧凑徽标；点开浮层才是完整状态文字与「查看」（TK-498）
  const badge = page.getByTestId('titlebar-badge-resource')
  const panel = page.getByTestId('resource-panel')
  await expect(badge).toBeVisible({ timeout: 30_000 })
  await expect(badge).toContainText('资源让出中')
  await badge.click()
  await expect(panel).toHaveAttribute('data-kind', 'yielding')
  await expect(panel).toContainText('让出中（nu TK-7）')
  await expect(panel).toContainText(/等待 [1-9]\d* 个任务停下/) // 至少有刚写入的共享任务（前面被让出挂起的任务释放后也可能被重新派单）
  await page.screenshot({ path: screenshotPath('493-bar-yielding') })
  await badge.click() // 收起浮层，免得挡住下面的任务详情
  // 任务详情：因资源挂起的任务显示原因与预计恢复时间（当前可独占期结束）
  await page.getByText('被让出挂起的任务').first().click()
  const section = page.getByTestId('task-resource')
  await expect(section).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('task-resource-claim')).toContainText('本机计算资源：共享')
  await expect(page.getByTestId('task-resource-suspended')).toContainText('资源让出：本机计算资源将被独占（nu TK-7）')
  await expect(page.getByTestId('task-resource-suspended')).toContainText('预计')
  await page.screenshot({ path: screenshotPath('493-task-detail-suspended') })
  await badge.click()
  await panel.getByRole('button', { name: '查看' }).click()
  await expect(page.getByTestId('resource-settings')).toBeVisible()
  await expect(panel).toHaveCount(0) // 点「查看」后浮层收起
  await expect(page.getByTestId('resource-phase')).toHaveText('让出中')
  await page.screenshot({ path: screenshotPath('493-settings-yielding') })
})

test('独占中与到期提醒：状态条三种状态之二，设置页可二次确认后立即结束独占', async () => {
  const page = app.window
  await setWindow(page, -60, 180)
  await seed(page, {
    requests: [{ id: 'XR-1', task: 'TK-7', status: 'running' }],
    state: { phase: 'exclusive', request: 'XR-1', windowEnd: iso(Date.now() + 180 * 60_000), warned: false }
  })
  const badge = page.getByTestId('titlebar-badge-resource')
  const panel = page.getByTestId('resource-panel')
  await expect(badge).toContainText('独占中 · 剩', { timeout: 30_000 })
  await expect(badge).toHaveAttribute('data-tone', 'info')
  await badge.click()
  await expect(panel).toHaveAttribute('data-kind', 'exclusive')
  await expect(panel).toContainText('独占中（nu TK-7）')
  await expect(panel).toContainText('至 ')
  await page.screenshot({ path: screenshotPath('493-bar-exclusive') })
  await page.keyboard.press('Escape') // 浮层会盖住设置页的「返回」，先收起
  await expect(panel).toHaveCount(0)
  await closeSettings(page)
  await badge.click()

  // 到期前 30 分钟内：即将到期（warned 已为 true，不再发提醒）
  await seed(page, {
    requests: [{ id: 'XR-1', task: 'TK-7', status: 'running' }],
    state: { phase: 'exclusive', request: 'XR-1', windowEnd: iso(Date.now() + 12 * 60_000), warned: true }
  })
  await expect(badge).toHaveAttribute('data-tone', 'warn', { timeout: 30_000 })
  await expect(badge).toContainText('独占即将到期')
  await expect(panel).toHaveAttribute('data-kind', 'expiring') // 浮层开着时内容随状态更新
  await expect(panel).toContainText('即将到期')
  await page.screenshot({ path: screenshotPath('493-bar-expiring') })

  // 立即结束独占：二次确认
  await panel.getByRole('button', { name: '查看' }).click()
  await expect(page.getByTestId('resource-phase')).toHaveText('独占中')
  await page.getByTestId('resource-endnow').click()
  await expect(page.getByTestId('resource-endnow-confirm')).toBeVisible()
  await page.screenshot({ path: screenshotPath('493-settings-endnow-confirm') })
  await page.getByTestId('resource-endnow-yes').click()
  await expect(page.getByTestId('resource-phase')).toHaveText('共享', { timeout: 30_000 })
  await expect(page.getByTestId('titlebar-badge-resource')).toHaveCount(0)
  await expect(page.getByTestId('resource-history')).toContainText('立即结束独占')
})

test('独占时段：左栏与设置页同步；切到「随时」且有排队申请时先确认，取消则模式不变（TK-583）', async () => {
  const page = app.window
  await closeSettings(page)
  await setWindow(page, 120, 240) // 固定时段下排队中的申请不会被立即授权
  await seed(page, { requests: [] })
  const side = page.getByTestId('availability-switch')
  await expect(side).toHaveValue('window')
  await side.selectOption('never')
  const savedMode = (): string | undefined => (JSON.parse(readFileSync(join(app.env.dataDir, 'resources.json'), 'utf8')) as { availability?: string }[])[0].availability
  await expect.poll(savedMode).toBe('never')
  await seed(page, { requests: [{ id: 'XR-1', task: 'TK-7', status: 'approved' }] })
  await page.screenshot({ path: screenshotPath('583-sidebar-never') })

  // 左栏 → 设置页
  await openSettingsViaPush(app)
  await expandAdvancedSettings(page)
  await page.locator('.settings-nav-item', { hasText: '资源' }).click()
  const form = page.getByTestId('resource-availability')
  await expect(form).toHaveValue('never')
  await expect(page.getByTestId('resource-windows-inactive')).toBeVisible()
  await expect(page.getByTestId('resource-queue-hint')).toContainText('已禁止独占，等解除')
  await page.screenshot({ path: screenshotPath('583-settings-never') })

  // 设置页 → 左栏
  await form.selectOption('window')
  await expect(side).toHaveValue('window')
  await expect(page.getByTestId('resource-windows-inactive')).toHaveCount(0)

  // 切到随时：队列里有能立即开始的申请，先确认
  await form.selectOption('always')
  const confirm = page.getByTestId('availability-confirm')
  await expect(confirm).toContainText('TK-7')
  await expect(confirm).toContainText('马上让出本机')
  await page.screenshot({ path: screenshotPath('583-confirm-always') })
  await page.getByTestId('availability-cancel').click()
  await expect(confirm).toHaveCount(0)
  await expect(form).toHaveValue('window')
  await expect(side).toHaveValue('window')
  expect(savedMode()).toBe('window')

  // 队列空时不用确认
  await seed(page, { requests: [] })
  await side.selectOption('always')
  await expect(form).toHaveValue('always')
  await expect.poll(savedMode).toBe('always')
})
