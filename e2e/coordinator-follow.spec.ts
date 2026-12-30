import { expect, test } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 协调者跟进提给 Architect 的请求（docs/requirements/coordinator.md §6）：app 叫醒它、未读标记。claude 用 stub。 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
  // 一个 25 小时前提出、还没有结论的请求；协调者默认关着，这时还没有读过这个文件
  const createdAt = Date.now() - 25 * 60 * 60 * 1000
  writeFileSync(
    join(app.env.dataDir, 'cross-project.json'),
    JSON.stringify({ counter: 1, threads: [{ id: 'X-1', kind: 'request', from: '_coordinator', fromName: '协调者', to: 'kappa', toName: 'Kappa', status: 'active', createdAt, relayed: false, messages: [{ n: 1, from: '_coordinator', body: '请建一个计划任务', at: createdAt, ackAt: createdAt }] }] })
  )
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('超过 24 小时没有结论的请求：打开协调者开关后 app 叫醒它，入口显示未读，看过后清除', async () => {
  const main = app.window
  await createProjectViaUi(main, { name: 'Kappa', repoPath: app.env.repoPath })
  await main.evaluate(() => (globalThis as unknown as { flagship: { updateSettings(p: unknown): Promise<unknown> } }).flagship.updateSettings({ coordinator: true }))
  await expect(main.getByTestId('toolbar-unread')).toBeVisible({ timeout: 30_000 })
  await main.screenshot({ path: screenshotPath('643-coordinator-unread') })
  await main.getByTestId('open-coordinator').click()
  await expect(main.getByTestId('coordinator-msg-notice')).toContainText('请求 X-1（Kappa）超过 24 小时没有结论')
  await expect(main.getByTestId('toolbar-unread')).toHaveCount(0)
  await main.screenshot({ path: screenshotPath('643-coordinator-notice') })
})
