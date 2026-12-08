import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, expandAdvancedSettings, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'
import { startFakeRelay, type FakeRelay } from '../tests/helpers/fakeRelay'

/**
 * 设置页「手机远程」（TK-267）：填中继地址与管理口令 → 配对新手机（显示二维码）→ 列表 → 撤销。
 * 中继用本地假中继（真实中继 TK-265 未完成）；密钥库在 e2e 下用 Chromium 的 mock keychain，不碰系统钥匙串。
 */

let app: AppInstance
let relay: FakeRelay

test.beforeAll(async () => {
  relay = await startFakeRelay('e2e-admin-token')
  app = await launchApp()
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
  await relay?.close()
})

test('配对与撤销手机', async () => {
  const page = app.window
  // 设置页从应用菜单打开：主进程推送 openSettings
  await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.send('flagship:push:openSettings'))
  await expandAdvancedSettings(page)
  await page.locator('.settings-nav-item', { hasText: '手机远程' }).click()
  const box = page.locator('[data-testid="remote-settings"]')
  await expect(box).toBeVisible()
  const pairBtn = box.getByRole('button', { name: '配对新手机' })
  await expect(pairBtn).toBeDisabled()

  await box.getByLabel('中继地址').fill(relay.url)
  await box.getByRole('button', { name: '保存地址' }).click()
  await expect(box).toContainText('中继地址已保存')
  await box.getByLabel('管理口令').fill(relay.adminToken)
  await box.getByRole('button', { name: '保存口令' }).click()
  await expect(box).toContainText('管理口令已加密保存')
  await expect(box.getByLabel('管理口令')).toHaveValue('')

  await box.getByLabel('手机名称').fill('测试手机')
  await pairBtn.click()
  await expect(box.locator('[data-testid="remote-qr"] img')).toBeVisible()
  await expect(box.locator('.remote-devices li')).toHaveCount(1)
  await expect(box.locator('.remote-devices')).toContainText('测试手机')
  expect(relay.channels()).toHaveLength(1)
  // 快照已上传（立即传一次），中继只拿到密文
  await expect.poll(() => relay.snapshot(relay.channels()[0]) !== undefined).toBe(true)
  await box.getByRole('button', { name: /计算 \/m\/ 的 SHA-256/ }).click()
  await expect(box.locator('.remote-hash')).toHaveText(/^[0-9a-f]{64}$/)
  await page.screenshot({ path: screenshotPath('remote-settings-paired') })

  // 管理口令与通道密钥不出现在界面与 settings.json 里
  const html = await box.innerHTML()
  expect(html).not.toContain(relay.adminToken)
  expect(readFileSync(join(app.env.dataDir, 'settings.json'), 'utf8')).not.toContain(relay.adminToken)
  expect(readFileSync(join(app.env.dataDir, 'remote.json'), 'utf8')).not.toContain(relay.adminToken)

  await box.getByRole('button', { name: '撤销' }).click()
  await expect(box).toContainText('已撤销配对')
  await expect(box.locator('.remote-devices li')).toHaveCount(0)
  await expect(box.locator('[data-testid="remote-qr"]')).toHaveCount(0)
  expect(relay.channels()).toEqual([])
  await page.screenshot({ path: screenshotPath('remote-settings-revoked') })
})
