import { expect, test, type Page } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 限额徽标的手动解除（本机看板 TK-64）：额度提前恢复时，点左栏会话行的
 * 「限额中 · HH:MM 重置」徽标 → 菜单「额度已恢复，立即解除」→ 点击后该账号
 * 全部会话的徽标消失（与到点自动恢复走同一解除逻辑）。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp({
    beforeLaunch: async (env) => {
      // 播种限额状态：quota.json 持久化，首轮巡检 restore 后把徽标挂到同账号（official）会话上
      const now = Date.now()
      const file = {
        limits: [{ profile: 'official', kind: 'other', text: '限额中（e2e 播种）：5 小时额度已用完', source: 'demo-architect', since: now, resumeAt: now + 2 * 3600_000, sessions: [] }],
        clearedAt: {},
        noticeAt: {}
      }
      await writeFile(join(env.dataDir, 'quota.json'), JSON.stringify(file, null, 2), { mode: 0o600 })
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

test('限额徽标点开菜单，点「额度已恢复，立即解除」后徽标消失', async () => {
  const { window }: { window: Page } = app
  await createProjectViaUi(window, { name: 'QuotaResume', repoPath: app.env.repoPath })
  // 巡检约 15 秒一轮：恢复持久化的限额并同步徽标；负载下留足超时
  const badge = window.locator('[data-testid="quota-badge"]').first()
  await expect(badge).toBeVisible({ timeout: 60_000 })
  await expect(badge).toContainText('限额中')
  await window.screenshot({ path: screenshotPath('tk64-quota-badge') })

  await badge.click()
  const item = window.getByTestId('quota-resume')
  await expect(item).toContainText('额度已恢复，立即解除')
  // 菜单里注明作用范围：对同一账号下的全部会话生效
  await expect(window.locator('.context-menu-hint')).toContainText('对同一账号下的全部会话生效')
  await item.click()

  // 解除后该账号全部会话的徽标消失（会话状态推送）
  await expect(window.locator('[data-testid="quota-badge"]')).toHaveCount(0, { timeout: 15_000 })
  await window.screenshot({ path: screenshotPath('tk64-quota-resumed') })
})
