import { expect, test, type Locator, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 根分组标题常驻（TK-698）：左栏会话 / Monitor / Scheduler 与右栏看板「讨论」「任务」的标题，
 * 在顶部、中间、底部任一滚动位置都完整可见、顺序正确、互不重叠、不被别的标题盖住；
 * 点击规则：已折叠 → 展开（内容滚出来）；已展开且内容不在可视区 → 只滚动；在可视区 → 折叠。
 */

let app: AppInstance

const NOW = '2026-01-01T00:00:00.000Z'
const doc = (meta: Record<string, unknown>, body: string): string =>
  ['---', ...Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), '---', '', body, ''].join('\n')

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

/** 滚动容器的当前滚动位置与可滚动范围。 */
const scrollOf = (page: Page, sel: string) =>
  page.evaluate((s) => {
    const c = document.querySelector<HTMLElement>(s)
    if (c === null) throw new Error(`没有 ${s}`)
    return { top: c.scrollTop, max: c.scrollHeight - c.clientHeight }
  }, sel)

/** 把滚动容器滚到 ratio（0 顶部，1 底部）。 */
const scrollTo = async (page: Page, sel: string, ratio: number): Promise<void> => {
  await page.evaluate(([s, r]) => {
    const c = document.querySelector<HTMLElement>(s)
    if (c !== null) c.scrollTop = (c.scrollHeight - c.clientHeight) * r
  }, [sel, ratio] as const)
}

/** 根标题的几何与覆盖检查：完整在容器内、按 DOM 顺序上下排列、中心点被它自己占据（没有被别的标题盖住）。 */
const headsReport = (page: Page, sel: string) =>
  page.evaluate((s) => {
    const c = document.querySelector<HTMLElement>(s)
    if (c === null) throw new Error(`没有 ${s}`)
    const cr = c.getBoundingClientRect()
    const pinned = [...c.children].find((el) => getComputedStyle(el).position === 'sticky' && !el.classList.contains('root-head'))
    const pinnedBottom = pinned instanceof HTMLElement ? pinned.getBoundingClientRect().bottom : cr.top
    const heads = [...c.querySelectorAll<HTMLElement>('.root-head')].filter((h) => h.getBoundingClientRect().height > 0)
    const rects = heads.map((h) => h.getBoundingClientRect())
    const inside = rects.every((r) => r.top >= Math.max(cr.top, pinnedBottom) - 0.5 && r.bottom <= cr.bottom + 0.5)
    const ordered = rects.every((r, i) => i === 0 || rects[i - 1].bottom <= r.top + 0.5)
    const covered = heads.filter((h) => {
      const r = h.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return hit === null || hit.closest('.root-head') !== h
    })
    return { n: heads.length, inside, ordered, coveredIds: covered.map((h) => h.getAttribute('data-testid') ?? h.textContent?.trim() ?? '?') }
  }, sel)

test('创建项目，播种 40 个任务，新增 18 个 Monitor 让两栏都超过一屏', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Sticky', repoPath: app.env.repoPath })
  const tasksDir = join(app.env.dataDir, 'projects', 'sticky', 'tasks')
  mkdirSync(tasksDir, { recursive: true })
  const meta = (id: string, t: string): Record<string, unknown> => ({ id, title: t, status: 'todo', priority: 'P2', createdBy: 'e2e', createdAt: NOW, updatedAt: NOW })
  for (let i = 1; i <= 40; i++) {
    writeFileSync(join(tasksDir, `TK-${i}-seed.md`), doc(meta(`TK-${i}`, `播种任务 ${i}`), '## 背景\n\n占位。\n\n## 进展记录\n'))
  }
  await window.evaluate(() => (globalThis as unknown as { flagship: { createPhase(i: { title: string }): Promise<unknown> } }).flagship.createPhase({ title: '刷新' }))
  await expect(window.locator('.task-item', { hasText: 'TK-40' })).toBeVisible({ timeout: 20_000 })

  // 通过界面同一条 IPC 新建（表单的按钮在脚本反复重启时会不停重绘，不稳定）
  type Api = { flagship: { createMonitor(i: { name: string; script: string; instructions: string }): Promise<unknown> } }
  for (let i = 1; i <= 18; i++) {
    await window.evaluate((n) => (globalThis as unknown as Api).flagship.createMonitor({ name: `sticky-m${n}`, script: 'echo hi', instructions: '占位' }), i)
  }
  await expect(window.locator('.monitor-row')).toHaveCount(18, { timeout: 30_000 })
  await expect.poll(async () => (await scrollOf(window, '.sidebar-list')).max).toBeGreaterThan(200)
  await expect.poll(async () => (await scrollOf(window, '.right-panel')).max).toBeGreaterThan(200)
})

test('左栏：顶部、中间、底部都完整可见、有序、不重叠、不被盖住', async () => {
  const { window } = app
  for (const ratio of [0, 0.5, 1]) {
    await scrollTo(window, '.sidebar-list', ratio)
    const r = await headsReport(window, '.sidebar-list')
    expect(r.n, `滚动到 ${ratio}`).toBeGreaterThanOrEqual(3)
    expect(r.inside, `滚动到 ${ratio} 时标题完整在可视区内`).toBe(true)
    expect(r.ordered, `滚动到 ${ratio} 时标题顺序正确、不重叠`).toBe(true)
    expect(r.coveredIds, `滚动到 ${ratio} 时没有被盖住`).toEqual([])
  }
  await scrollTo(window, '.sidebar-list', 0.5)
  await window.locator('.sidebar').screenshot({ path: screenshotPath('sticky-root-heads-sidebar-mid-dark') })
})

test('右栏：顶部、中间、底部的「讨论」「任务」标题在页签栏下方，完整可见、有序、不被盖住', async () => {
  const { window } = app
  for (const ratio of [0, 0.5, 1]) {
    await scrollTo(window, '.right-panel', ratio)
    const r = await headsReport(window, '.right-panel')
    expect(r.n, `滚动到 ${ratio}`).toBe(2)
    expect(r.inside, `滚动到 ${ratio} 时标题在页签栏下方、完整可见`).toBe(true)
    expect(r.ordered, `滚动到 ${ratio} 时顺序正确`).toBe(true)
    expect(r.coveredIds, `滚动到 ${ratio} 时没有被盖住`).toEqual([])
  }
  await scrollTo(window, '.right-panel', 0.5)
  await window.locator('.right-panel').screenshot({ path: screenshotPath('sticky-root-heads-right-mid-dark') })
})

/** 至少有一行 Monitor 完整在左栏可视区内，且中心点没有被标题盖住（即内容在可视区里）。 */
const monitorContentVisible = (page: Page): Promise<boolean> =>
  page.evaluate(() => {
    const c = document.querySelector<HTMLElement>('.sidebar-list')
    if (c === null) return false
    const cr = c.getBoundingClientRect()
    return [...document.querySelectorAll<HTMLElement>('.monitor-row')].some((row) => {
      const r = row.getBoundingClientRect()
      if (r.top < cr.top || r.bottom > cr.bottom) return false
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return hit !== null && row.contains(hit)
    })
  })

const monitorHead = (page: Page): Locator => page.getByTestId('group-head-monitor')

test('点击标题：已展开且内容在可视区 → 折叠；已折叠 → 展开并滚出来；已展开但内容滚走 → 只滚动，不折叠', async () => {
  const { window } = app
  const head = monitorHead(window)

  // 先保证展开，再找一个内容在可视区里的位置：点击应折叠
  await expect(head).toBeVisible()
  if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click()
  await expect(head).toHaveAttribute('aria-expanded', 'true')
  let found = false
  for (const ratio of [0.1, 0.2, 0.3, 0.4, 0.5, 0.6]) {
    await scrollTo(window, '.sidebar-list', ratio)
    if (await monitorContentVisible(window)) {
      found = true
      break
    }
  }
  expect(found, '找到内容在可视区里的滚动位置').toBe(true)
  await head.click()
  await expect(head).toHaveAttribute('aria-expanded', 'false')

  // 已折叠（且标题叠在底部）→ 展开，并滚出内容
  await scrollTo(window, '.sidebar-list', 1)
  await head.click()
  await expect(head).toHaveAttribute('aria-expanded', 'true')
  await expect.poll(() => monitorContentVisible(window), { timeout: 5_000 }).toBe(true)

  // 右栏「讨论」下面有「任务」（很长）：先回到顶部，再把讨论的内容整体滚到页签栏之上；点击只滚动，不折叠
  const discHead = window.locator('.right-panel .board-section-head', { has: window.locator('.board-section-title', { hasText: /^讨论$/ }) })
  await expect(discHead).toHaveAttribute('aria-expanded', 'true')
  await scrollTo(window, '.right-panel', 0)
  await window.evaluate(() => {
    const body = document.querySelector<HTMLElement>('.right-panel .board-section > .board-section-body')
    const panel = document.querySelector<HTMLElement>('.right-panel')
    if (body === null || panel === null) return
    panel.scrollTop += body.getBoundingClientRect().bottom - panel.getBoundingClientRect().top + 4
  })
  const before = await scrollOf(window, '.right-panel')
  // 直接派发 click：Playwright 的 click() 会先把元素滚进视口，改掉要测的滚动状态
  await discHead.evaluate((el) => (el as HTMLElement).click())
  await expect(discHead).toHaveAttribute('aria-expanded', 'true')
  await expect.poll(async () => (await scrollOf(window, '.right-panel')).top).toBeLessThan(before.top)
  await expect.poll(() => window.evaluate(() => {
    const body = document.querySelector<HTMLElement>('.right-panel .board-section > .board-section-body')
    const panel = document.querySelector<HTMLElement>('.right-panel')
    if (body === null || panel === null) return false
    return body.getBoundingClientRect().bottom > panel.getBoundingClientRect().top + 30
  })).toBe(true)
})
