import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, fillNewProjectInWindow, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 主入口时间线检索（TK-212）：⌘F 聚焦搜索框、命中计数与上下跳转、按类型过滤与一键清除。
 * 用例自建项目与消息，不依赖其他用例。
 */

let app: AppInstance | undefined

function cur(): AppInstance {
  if (!app) throw new Error('app 未启动')
  return app
}

test.beforeAll(async () => {
  app = await launchApp()
})

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  if (app) await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
  app = undefined
})

async function send(page: Page, text: string): Promise<void> {
  await page.locator('.composer textarea').fill(text)
  await page.locator('.composer button.btn.primary').click()
  await expect(page.locator('.event.ev-user .event-md', { hasText: text })).toBeVisible()
}

test('搜索与过滤：⌘F 聚焦、命中计数与跳转、按类型过滤后清除恢复', async () => {
  const page = cur().window
  await createProjectViaUi(page, { name: 'Sigma', repoPath: cur().env.repoPath, goal: '时间线检索测试' })
  await expect(page.locator('[data-testid="timeline-skeleton"]')).toHaveCount(0)
  await send(page, '第一条：检索关键词 苹果')
  await send(page, '第二条：无关内容')
  await send(page, '第三条：又提到苹果')

  // ⌘F 聚焦搜索框
  await page.locator('[data-testid="timeline"]').click()
  await page.keyboard.press('Meta+f')
  const search = page.locator('[data-testid="timeline-search"]')
  await expect(search).toBeFocused()
  await search.fill('苹果')
  const count = page.locator('[data-testid="timeline-hit-count"]')
  await expect(count).toHaveText('2 条结果')
  await expect(page.locator('.event.search-hit, .event.search-current')).toHaveCount(2)

  // ↩ 跳到第一条命中，⇧↩ 回到上一条（循环到最后一条）
  await search.press('Enter')
  await expect(count).toHaveText('第 1 / 2 条')
  await expect(page.locator('.event.search-current')).toContainText('第一条')
  await search.press('Shift+Enter')
  await expect(count).toHaveText('第 2 / 2 条')
  await expect(page.locator('.event.search-current')).toContainText('第三条')
  await page.screenshot({ path: screenshotPath('70-timeline-search') })

  await search.fill('不存在的词')
  await expect(count).toHaveText('无结果')
  await search.press('Escape')
  await expect(search).toHaveValue('')

  // 默认工具栏只占一行：搜索框与类型 / 会话两个下拉按钮在同一行，没有展开的过滤面板（TK-262）
  const toolbar = page.locator('[data-testid="timeline-toolbar"]')
  const catToggle = page.locator('[data-testid="timeline-filter-category-toggle"]')
  const actorToggle = page.locator('[data-testid="timeline-filter-actor-toggle"]')
  await expect(catToggle).toHaveText(/^类型 ▾$/)
  await expect(actorToggle).toHaveText(/^会话 ▾$/)
  await expect(page.locator('[data-testid="timeline-filter-category"]')).toHaveCount(0)
  await expect(page.locator('[data-testid="timeline-filter-clear"]')).toHaveCount(0)
  const rowH = (await page.locator('.timeline-toolbar-row').boundingBox())?.height ?? 0
  const toolbarH = (await toolbar.boundingBox())?.height ?? 0
  expect(rowH).toBeGreaterThan(0)
  expect(toolbarH - rowH).toBeLessThan(20) // 只有上下 padding，没有第二行
  await page.screenshot({ path: screenshotPath('70-timeline-toolbar-one-row') })

  // 过滤：只看"对用户的汇报"——用户消息全部隐藏；按钮显示数量，清除后恢复；点外部 / Esc 关闭下拉
  await catToggle.click()
  await page.locator('[data-testid="timeline-filter-category"] label', { hasText: '对用户的汇报' }).click()
  await expect(page.locator('.event.ev-user')).toHaveCount(0)
  await expect(catToggle).toHaveText(/^类型 · 1 ▾$/)
  await page.screenshot({ path: screenshotPath('71-timeline-filter') })
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-testid="timeline-filter-category"]')).toHaveCount(0)
  await page.locator('[data-testid="timeline-filter-clear"]').click()
  await expect(page.locator('.event.ev-user')).toHaveCount(3)
  await expect(catToggle).toHaveText(/^类型 ▾$/)

  // 过滤"用户消息"：只剩用户消息；点下拉外部关闭
  await catToggle.click()
  await page.locator('[data-testid="timeline-filter-category"] label', { hasText: '用户消息' }).click()
  await expect(page.locator('.event.ev-user')).toHaveCount(3)
  await expect(page.locator('[data-testid="event-group"]')).toHaveCount(0)
  await search.click()
  await expect(page.locator('[data-testid="timeline-filter-category"]')).toHaveCount(0)
  await page.locator('[data-testid="timeline-filter-clear"]').click()

  // 会话下拉：勾选一个会话后按钮显示数量
  await actorToggle.click()
  await page.locator('[data-testid="timeline-filter-actor"] label').first().click()
  await expect(actorToggle).toHaveText(/^会话 · 1 ▾$/)
  await page.locator('[data-testid="timeline-filter-clear"]').click()
})

test('例行状态变化默认不显示，类型过滤里勾选「忙闲与休眠」后出现（TK-635）', async () => {
  const { window, electronApp, env } = cur()
  const dir = join(env.dataDir, 'projects', 'rho')
  mkdirSync(dir, { recursive: true })
  const ev = (seq: number, kind: string, text: string): string => JSON.stringify({ seq, ts: `2026-01-01T00:0${seq}:00.000Z`, actor: 'flagship', kind, text })
  writeFileSync(
    join(dir, 'events.jsonl'),
    `${[ev(1, 'session_status', '会话 rho-worker-1 状态：idle → busy'), ev(2, 'session_status', '会话 rho-worker-1 状态：busy → offline'), ev(3, 'session_status', '会话 rho-worker-1 休眠：项目空闲自动休眠')].join('\n')}\n`
  )
  // 单独跑时在本窗口建项目；前一个用例建过项目后，从「新项目」开新窗口
  let page: Page = window
  if (await window.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).isVisible().catch(() => false)) {
    await createProjectViaUi(window, { name: 'Rho', repoPath: env.repoPath })
  } else {
    const opened = electronApp.waitForEvent('window')
    await window.locator('.sidebar-footer button', { hasText: '新项目' }).click()
    page = await opened
    await page.waitForLoadState('domcontentloaded')
    await fillNewProjectInWindow(page, { name: 'Rho', repoPath: env.repoPath })
  }

  const timeline = page.locator('[data-testid="timeline"]')
  const expandAll = async (): Promise<void> => {
    for (const head of await timeline.locator('.event-group-head[aria-expanded="false"]').all()) await head.click()
  }
  await expect(timeline.locator('[data-testid="event-group"]').first()).toBeVisible({ timeout: 30_000 })
  await expandAll()
  await expect(timeline.getByText('busy → offline')).toBeVisible()
  await expect(timeline.getByText('idle → busy')).toHaveCount(0)
  await expect(timeline.getByText('项目空闲自动休眠')).toHaveCount(0)

  await page.locator('[data-testid="timeline-filter-category-toggle"]').click()
  await page.locator('[data-testid="timeline-filter-routine"]').check()
  await page.screenshot({ path: screenshotPath('tk635-routine-filter') })
  await page.keyboard.press('Escape')
  await expect(async () => {
    await expandAll()
    await expect(timeline.getByText('idle → busy')).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 30_000 })
  await expect(timeline.getByText('项目空闲自动休眠')).toBeVisible()
  await page.screenshot({ path: screenshotPath('tk635-routine-shown') })
})
