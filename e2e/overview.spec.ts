import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 跨项目总览独立窗口（TK-211 / TK-252）：菜单「窗口 → 总览」（⇧⌘O）打开独立窗口，全局单实例；按项目列出等你回答 / 执行中 / 异常；
 * 点击条目在对应项目的主窗口打开详情，总览随之自动关闭（过渡窗口，TK-312）；看板变化后自动更新（推送，不轮询）。
 */

let app: AppInstance
const projectDir = (): string => join(app.env.dataDir, 'projects', 'kappa')

const discussion = (id: string, title: string): string =>
  ['---', `id: ${id}`, `title: ${title}`, 'status: needs-user', 'createdBy: e2e', 'subscribers: []', 'linkedDocs: []', 'createdAt: 2026-01-01T00:00:00.000Z', 'updatedAt: 2026-01-01T00:00:00.000Z', '---', '## 问题陈述', '', 'e2e 播种。', '', '## 讨论记录', ''].join('\n')

test.beforeAll(async () => {
  app = await launchApp()
  // 讨论在项目创建后再播种（创建项目会建 D-1）；任务可以提前播种
  mkdirSync(join(projectDir(), 'tasks'), { recursive: true })
  // review 状态：不会被派单引擎碰；updatedAt 很早 → 同时算停滞
  writeFileSync(
    join(projectDir(), 'tasks', 'TK-1-seed.md'),
    ['---', 'id: "TK-1"', 'title: "总览播种任务"', 'status: "review"', 'priority: "P2"', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')
  )
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('创建项目 Kappa', async () => {
  await createProjectViaUi(app.window, { name: 'Kappa', repoPath: app.env.repoPath })
  await expect(app.window.locator('[data-testid="project-switch"]')).toContainText('Kappa')
})

/** 新写的看板文件不会自己产生事件：建一个阶段触发项目事件 → 主进程推送 overviewChanged。 */
const poke = async (title: string): Promise<void> => {
  await app.window.evaluate((t) => (globalThis as unknown as { flagship: { createPhase(i: { title: string }): Promise<unknown> } }).flagship.createPhase({ title: t }), title)
}

/** 触发菜单「窗口 → 总览」。说明：⇧⌘O 是原生菜单 accelerator，CDP 合成按键不会触发它，改为在主进程直接点击同一个菜单项。 */
const triggerOverviewMenu = async (): Promise<void> => {
  await app.electronApp.evaluate(({ Menu }, label) => {
    const all = (Menu.getApplicationMenu()?.items ?? []).flatMap((i) => i.submenu?.items ?? [])
    const item = all.find((i) => i.label === label)
    if (!item) throw new Error(`找不到菜单项 ${label}`)
    item.click()
  }, '总览')
}

/** 通过菜单打开总览并等它加载完成（总览是过渡窗口：切到项目窗口后会自动关闭，TK-312）。 */
const openOverview = async (): Promise<Page> => {
  const opened = app.electronApp.waitForEvent('window')
  await triggerOverviewMenu()
  const page = await opened
  await page.waitForLoadState('domcontentloaded')
  await expect(page.locator('[data-testid="overview"]')).toBeVisible({ timeout: 30_000 })
  return page
}

/** 总览窗口数（URL 以 #overview 结尾）。 */
const overviewWindowCount = (): number => app.electronApp.windows().filter((w) => w.url().endsWith('#overview')).length

let overview: Page

test('菜单「总览」（⇧⌘O）打开独立窗口：列出等你回答、执行中与停滞任务', async () => {
  const main = app.window
  writeFileSync(join(projectDir(), 'discussions', 'D-9-seed.md'), discussion('D-9', '总览播种问题'))
  await poke('触发刷新一')
  // 主窗口里没有总览页
  await expect(main.locator('[data-testid="overview"]')).toHaveCount(0)
  const opened = app.electronApp.waitForEvent('window')
  await triggerOverviewMenu()
  overview = await opened
  await overview.waitForLoadState('domcontentloaded')
  expect(app.electronApp.windows()).toHaveLength(2)
  await expect(overview).toHaveURL(/#overview$/)
  const block = overview.locator('[data-testid="overview-project-kappa"]')
  await expect(block).toBeVisible({ timeout: 30_000 })
  await expect(block).toContainText('运行中')
  await expect(block.locator('.overview-group.tone-attention')).toContainText('总览播种问题')
  await expect(block.locator('.overview-group', { hasText: '执行中' })).toContainText('总览播种任务')
  await expect(block.locator('.overview-group.tone-warn')).toContainText('停滞')
  await overview.screenshot({ path: screenshotPath('50-overview-window') })
  // 额度行（TK-266）：e2e 无凭据 provider、无限额事件 → 显示「额度未接入」
  const quota = overview.locator('[data-testid="overview-quota"]')
  await expect(quota).toBeVisible()
  await expect(quota).toHaveAttribute('data-source', 'none')
  await expect(quota.locator('[data-testid="quota-fallback"]')).toContainText('额度未接入')
  await overview.screenshot({ path: screenshotPath('55-overview-quota') })
})

test('重复触发只聚焦，不新开窗口；主窗口左栏「总览」按钮同样只聚焦', async () => {
  await triggerOverviewMenu()
  await app.window.locator('[data-testid="open-overview"]').click()
  // 再给一点时间让（错误的）新窗口出现；用轮询断言窗口数始终为 2
  await expect.poll(() => app.electronApp.windows().length, { timeout: 2_000 }).toBe(2)
  await expect(app.window.locator('[data-testid="overview"]')).toHaveCount(0)
})

test('看板变化后总览窗口自动更新（推送）', async () => {
  writeFileSync(join(projectDir(), 'discussions', 'D-30-later.md'), discussion('D-30', '后来出现的问题'))
  await poke('触发刷新二')
  await expect(overview.locator('[data-testid="overview-project-kappa"] .overview-group.tone-attention')).toContainText('后来出现的问题')
})

const taskFile = (id: string, status: string, phase: string): string =>
  ['---', `id: "${id}"`, `title: "阶段任务 ${id}"`, `status: "${status}"`, 'priority: "P2"', 'createdBy: "e2e"', 'createdAt: "2026-01-01T00:00:00.000Z"', 'updatedAt: "2026-01-01T00:00:00.000Z"', `phase: "${phase}"`, '---', '', '## 背景', '', 'e2e。', '', '## 进展记录', ''].join('\n')

type FlagshipApi = { listPhases(): Promise<{ id: string; title: string; status: string }[]>; startPhase(id: string): Promise<unknown> }

test('Roadmap 进度条（TK-258）：节点数与阶段数一致，进行中阶段按已收尾比例填充并标「当前」，点击节点在主窗口打开该阶段', async () => {
  const main = app.window
  const api = (): Promise<{ id: string; title: string; status: string }[]> => main.evaluate(() => (globalThis as unknown as { flagship: FlagshipApi }).flagship.listPhases())
  const [first] = await api()
  await main.evaluate((id) => (globalThis as unknown as { flagship: FlagshipApi }).flagship.startPhase(id), first.id)
  // 进行中阶段 2 个任务，1 个已合并 → 1/2
  writeFileSync(join(projectDir(), 'tasks', 'TK-2-phase.md'), taskFile('TK-2', 'merged', first.id))
  writeFileSync(join(projectDir(), 'tasks', 'TK-3-phase.md'), taskFile('TK-3', 'in_progress', first.id))
  await poke('触发刷新三')
  const phases = await api()
  const bar = overview.locator('[data-testid="overview-project-kappa"] [data-testid="overview-roadmap"]')
  await expect(bar).toBeVisible({ timeout: 20_000 })
  await expect(bar.locator('[data-testid="roadmap-node"]')).toHaveCount(phases.length)
  await expect(bar.locator('[data-testid="roadmap-summary"]')).toContainText(`${first.id} 进行中 · 1/2 · 共 ${phases.length} 阶段，已完成 0`)
  const active = bar.locator(`[data-testid="roadmap-node"][data-phase="${first.id}"]`)
  await expect(active).toHaveAttribute('data-fill', '0.5')
  await expect(active).toContainText('当前')
  await expect(active).toHaveAttribute('title', new RegExp(`${first.id} .* · 进行中 · 已收尾 1 / 2`))
  const planned = phases.find((p) => p.id !== first.id)
  if (!planned) throw new Error('缺少第二个阶段')
  await expect(bar.locator(`[data-testid="roadmap-node"][data-phase="${planned.id}"]`)).toHaveAttribute('data-fill', '0')
  await overview.screenshot({ path: screenshotPath('53-overview-roadmap') })
  // 点击未开始阶段的节点：主窗口详情抽屉打开 Roadmap，并选中该阶段；总览是过渡窗口，切到项目窗口后自动关闭（TK-312）
  await bar.locator(`[data-testid="roadmap-node"][data-phase="${planned.id}"]`).click()
  const drawer = main.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible({ timeout: 20_000 })
  await expect(drawer.locator('[data-testid="roadmap-target"]')).toContainText(planned.id)
  await expect.poll(overviewWindowCount).toBe(0)
  await main.screenshot({ path: screenshotPath('54-overview-roadmap-jump-main') })
  await main.keyboard.press('Escape')
})

test('点击条目：对应主窗口打开详情，总览随之自动关闭（TK-312）', async () => {
  overview = await openOverview()
  await overview.locator('[data-testid="overview-project-kappa"] .overview-row', { hasText: '总览播种问题' }).click()
  const drawer = app.window.locator('[data-testid="detail-drawer"]')
  await expect(drawer).toBeVisible({ timeout: 20_000 })
  await expect(drawer).toContainText('总览播种问题')
  // 项目已在主窗口打开 → 没有新开窗口；切到项目窗口后总览自动关闭
  await expect.poll(overviewWindowCount).toBe(0)
  await app.window.screenshot({ path: screenshotPath('51-overview-jump-main') })
})

test('键盘 Enter 点击项目标题（运行中）：聚焦已有的项目窗口，不新开项目窗口（TK-311）', async () => {
  overview = await openOverview()
  // 只数项目窗口（非总览）：点击标题后总览会自动关闭（TK-312），不断言总览
  const projectWindows = (): number => app.electronApp.windows().filter((w) => !w.url().endsWith('#overview')).length
  const title = overview.locator('[data-testid="overview-project-kappa"] [data-testid="overview-project-title"]')
  await expect(title).toHaveAttribute('title', '打开 / 切换到项目窗口')
  await title.focus()
  // Enter 聚焦项目窗口后总览随之自动关闭（TK-312），页面关闭时按键那边会报错，属预期：只要求它关闭
  const closed = overview.waitForEvent('close')
  await overview.keyboard.press('Enter').catch(() => undefined)
  await closed
  await expect.poll(projectWindows, { timeout: 5_000 }).toBe(1)
  await app.window.screenshot({ path: screenshotPath('56-overview-title-running') })
})

test('关闭总览窗口后可再次打开', async () => {
  overview = await openOverview()
  await overview.close()
  await expect.poll(() => app.electronApp.windows().length).toBe(1)
  overview = await openOverview()
  await expect(overview.locator('[data-testid="overview-project-kappa"]')).toBeVisible({ timeout: 30_000 })
})
