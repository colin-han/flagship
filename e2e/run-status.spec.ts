import { expect, test } from '@playwright/test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'
import { seedEvents } from './helpers/timeline'

/**
 * 状态窗口「运行状态」页（TK-558）：往项目的事件流里追加合成的用户消息与答复，打开 `#cost`，
 * 切换页面、按天 / 按小时、项目，核对平均响应时间与未答复数。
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

test('平均响应时间与未答复数；切换小时 / 天与项目', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Mu', repoPath: app.env.repoPath })
  const project = join(app.env.dataDir, 'projects', 'mu')
  await expect.poll(() => existsSync(join(project, 'timeline.db'))).toBe(true)
  const now = Date.now()
  const line = (seq: number, secondsAgo: number, actor: string, kind: string, extra: object = {}): Parameters<typeof seedEvents>[1][number] =>
    ({ seq, ts: new Date(now - secondsAgo * 1000).toISOString(), actor, kind, text: `合成消息 ${seq}`, ...extra })
  // 两条已答复（60 秒、120 秒），一条未答复
  seedEvents(project, [
    line(9001, 300, 'user', 'user_input'),
    line(9002, 240, 'mu-architect', 'message_to_user', { inputSeq: 9001 }),
    line(9003, 200, 'user', 'user_input'),
    line(9004, 80, 'mu-architect', 'message_to_user', { inputSeq: 9003 }),
    line(9005, 30, 'user', 'user_input')
  ])

  await page.goto(`${page.url().split('#')[0]}#cost`)
  await page.reload()
  await expect(page.getByRole('heading', { name: '状态窗口' })).toBeVisible({ timeout: 30_000 })
  await page.getByRole('tab', { name: '运行状态' }).click()
  const view = page.getByTestId('run-status')
  await expect(view.getByTestId('run-avg')).toContainText('1 分 30 秒')
  await expect(view.getByTestId('run-unanswered').locator('.cost-card-value')).toHaveText('1')
  await expect(view.getByTestId('run-unanswered-list')).toContainText('合成消息 9005')
  await expect(view.getByTestId('run-bar').first()).toBeAttached()

  await view.getByRole('button', { name: '按小时' }).click()
  await expect(view.getByTestId('run-avg')).toContainText('1 分 30 秒')
  await view.getByRole('combobox', { name: '项目' }).selectOption('mu')
  await expect(view.getByTestId('run-unanswered').locator('.cost-card-value')).toHaveText('1')
  await view.getByRole('button', { name: '按天' }).click()

  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.screenshot({ path: screenshotPath(`97-run-status-${scheme}`) })
  }
})

test('先回一句显示「处理中」，给出结果后状态改变，两项时间不同（TK-567）', async () => {
  const page = app.window
  const project = join(app.env.dataDir, 'projects', 'mu')
  await page.goto(page.url().split('#')[0]!)
  const now = Date.now()
  const line = (seq: number, secondsAgo: number, actor: string, kind: string, text: string, extra: object = {}): Parameters<typeof seedEvents>[1][number] =>
    ({ seq, ts: new Date(now - secondsAgo * 1000).toISOString(), actor, kind, text, ...extra })
  seedEvents(project, [
    line(9101, 600, 'user', 'user_input', '合成问题甲'),
    line(9102, 599, 'mu-triage', 'routed', '→ mu-architect: 合成', { inputSeq: 9101 }),
    line(9103, 570, 'mu-architect', 'message_to_user', '我先查一下', { inputSeq: 9101, ack: true })
  ])
  await page.reload()
  const status = page.getByTestId('input-status').filter({ hasText: '处理中' })
  await expect(status).toBeVisible({ timeout: 30_000 })
  await page.screenshot({ path: screenshotPath('98-ack-processing') })

  // 9103 之后的编号 app 随时可能用掉，隔开一段
  seedEvents(project, [line(9900, 60, 'mu-architect', 'message_to_user', '查到了', { inputSeq: 9101 })])
  await page.reload()
  await expect(page.getByTestId('input-status').filter({ hasText: '已回复' }).last()).toBeVisible({ timeout: 30_000 })
  await expect(status).toHaveCount(0)

  await page.goto(`${page.url().split('#')[0]}#cost`)
  await page.reload()
  await page.getByRole('tab', { name: '运行状态' }).click()
  const view = page.getByTestId('run-status')
  const average = view.getByTestId('run-avg').locator('.cost-card-value')
  const result = view.getByTestId('run-result-avg').locator('.cost-card-value')
  await expect(result).not.toHaveText('—')
  expect(await result.innerText()).not.toBe(await average.innerText())
  await page.screenshot({ path: screenshotPath('98-ack-run-status') })
})
