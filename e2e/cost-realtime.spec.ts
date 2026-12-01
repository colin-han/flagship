import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'
import { waitForStableBox } from './helpers/layout'

/**
 * 成本面板「实时」视图（TK-317）：按 10 分钟统计的等效金额曲线。
 * 直接播种 `<数据目录>/cost/<slug>/minutes.jsonl`（主进程每分钟入库的分钟级用量），打开成本面板窗口的路由 `#cost`。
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

const MIN = 60_000
/** 每行 1M 输出 token 的 sonnet 消息 = $10（价格表：sonnet-5-5 输出 $10 / M） */
const row = (minutesAgo: number, now: number): string =>
  JSON.stringify({ minute: new Date(Math.floor((now - minutesAgo * MIN) / MIN) * MIN).toISOString(), agent: 'mu-worker-1', model: 'claude-sonnet-5-5', input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0, messages: 1 })

test('播种分钟数据、创建项目 Mu、打开成本面板', async () => {
  const now = Date.now()
  const dir = join(app.env.dataDir, 'cost', 'mu')
  mkdirSync(dir, { recursive: true })
  // 1 / 5 分钟前（最近 10 分钟内）、30 分钟前（最近 1 小时内）、2 小时前（1 小时外）各 $10
  writeFileSync(join(dir, 'minutes.jsonl'), [row(1, now), row(5, now), row(30, now), row(120, now)].join('\n') + '\n')
  const page = app.window
  await createProjectViaUi(page, { name: 'Mu', repoPath: app.env.repoPath })
  await page.goto(`${page.url().split('#')[0]}#cost`)
  await page.reload()
  await expect(page.getByTestId('cost-app')).toBeVisible({ timeout: 30_000 })
})

test('实时视图：顶部显示最近 10 分钟 / 1 小时金额，曲线最右侧是进行中的虚线段', async () => {
  const page = app.window
  await page.getByRole('tab', { name: '实时' }).click()
  await expect(page.getByTestId('cost-realtime')).toBeVisible()
  await expect(page.getByTestId('cost-realtime-10min')).toHaveText('$20.00', { timeout: 15_000 })
  await expect(page.getByTestId('cost-realtime-hour')).toHaveText('$30.00')
  await expect(page.getByTestId('cost-live-segment')).toBeAttached() // 水平线段高度为 0，Playwright 判为 hidden，只断言存在
  // 实时视图不显示日 / 小时的时间范围
  await expect(page.getByRole('group', { name: '时间范围' })).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('95-cost-realtime') })
})

test('实时视图：切换范围与系列，图例可开关，悬停显示桶时间 / 金额 / tokens', async () => {
  const page = app.window
  const view = page.getByTestId('cost-realtime')
  await view.getByRole('button', { name: '最近 6 小时' }).click()
  await expect(view.getByTestId('cost-live-segment')).toBeAttached()
  await view.getByRole('button', { name: '按 agent' }).click()
  const legend = view.getByRole('group', { name: '图例' })
  await expect(legend.getByRole('button').first()).toContainText('Mu')
  await legend.getByRole('button').first().click()
  await expect(legend.getByRole('button').first()).toHaveAttribute('aria-pressed', 'false')
  await legend.getByRole('button').first().click()
  await expect(legend.getByRole('button').first()).toHaveAttribute('aria-pressed', 'true')
  // 悬停在最右侧（进行中的桶）：tooltip 标题带「进行中」
  const svg = view.locator('svg.cost-chart')
  const box = await waitForStableBox(svg)
  await page.mouse.move(box.x + box.width - 14, box.y + box.height / 2)
  await expect(view.getByRole('tooltip')).toContainText('进行中')
  await page.screenshot({ path: screenshotPath('96-cost-realtime-hover') })
  await view.getByRole('button', { name: '最近 3 天' }).click()
  await view.getByRole('button', { name: '总计' }).click()
  await expect(view.getByRole('group', { name: '图例' }).getByRole('button')).toHaveCount(1)
})
