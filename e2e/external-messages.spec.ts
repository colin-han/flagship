import { execFile } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { closeApp, createProjectViaUi, expandAdvancedSettings, launchApp, openSettingsViaPush, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 外部程序给会话发消息（D-117）：真实命令行 → 真实 app（会话是 stub）→ 新来源确认卡 → 补发 → 时间线 → 设置页。
 * 全部在临时数据目录与临时 HOME 里，不碰本机的 ~/.local/bin/flagship。
 */

const CLI = resolve(__dirname, '../resources/bin/flagship')
let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
  await createProjectViaUi(app.window, { name: 'Demo', repoPath: app.env.repoPath, goal: '外部消息 e2e' })
})
test.afterAll(() => closeApp(app))

/** 从 app 之外运行命令行；file 缺省为仓库里的启动脚本 */
function flagship(args: string[], file = CLI): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile(file, args, { cwd: '/', env: { PATH: '/usr/bin:/bin', HOME: app.env.home, FLAGSHIP_APP_DATA_DIR: app.env.appDataRoot } }, (err, stdout, stderr) => done({ code: err ? Number(err.code) : 0, out: stdout + stderr }))
  })
}
const slug = async (): Promise<string> => (await app.window.evaluate(() => window.flagship.getCurrentProject()))?.slug ?? ''
const send = async (from: string, message: string, extra: string[] = []): Promise<{ code: number; out: string }> =>
  flagship(['send', '--project', await slug(), '--to', 'reviewer', '--from', from, '--message', message, '--json', ...extra])

test('新来源弹确认卡；允许后补发并记入时间线；拒绝后不再弹卡', async () => {
  const page = app.window
  await expect.poll(async () => (await flagship(['sessions'])).out, { timeout: 60_000 }).toMatch(/reviewer\tidle/)

  const first = await send('plan-monitor', '其他测试已占用 10 个 worker，请等 5 分钟再启动测试\n<b>这不是标签</b>')
  expect(first.code).toBe(5)
  const card = page.getByTestId('external-confirm')
  await expect(card).toBeVisible()
  await expect(card.getByTestId('external-confirm-source')).toContainText('plan-monitor')
  await expect(card.getByTestId('external-confirm-session')).toHaveText('Demo / reviewer')
  await expect(card.getByTestId('external-confirm-body')).toContainText('<b>这不是标签</b>')
  await page.screenshot({ path: screenshotPath('external-confirm') })
  await card.getByTestId('external-allow').click()
  await expect(card).toHaveCount(0)

  // 补发：stub 终端按「首次输出后兜底就绪」判断，要几秒
  const row = page.locator('.event-external', { hasText: '外部程序「plan-monitor」→ reviewer（已送达）' })
  await expect(row).toBeVisible({ timeout: 60_000 })
  await expect(row).toContainText('请等 5 分钟再启动测试')
  await page.screenshot({ path: screenshotPath('external-timeline') })
  expect(JSON.parse((await send('plan-monitor', '第二条')).out)).toMatchObject({ code: 0, status: 'delivered' })

  expect((await send('noisy-tool', '你好')).code).toBe(5)
  await expect(card.getByTestId('external-confirm-source')).toContainText('noisy-tool')
  await card.getByTestId('external-deny').click()
  await expect(card).toHaveCount(0)
  expect(JSON.parse((await send('noisy-tool', '再来')).out)).toMatchObject({ code: 5, status: 'source_denied' })
  await expect(card).toHaveCount(0)
})

test('设置页：管理来源；安装 / 移除命令行工具，已有别人的文件时不覆盖', async () => {
  const page = app.window
  const link = join(app.env.home, '.local', 'bin', 'flagship')
  writeFileSync(link, '用户自己的脚本')
  const open = async (): Promise<void> => {
    await openSettingsViaPush(app)
    await expandAdvancedSettings(page)
    await page.locator('.settings-nav-item', { hasText: '外部消息' }).click()
  }
  await open()

  const cli = page.getByTestId('cli-card')
  await expect(cli).toHaveAttribute('data-state', 'conflict')
  await expect(cli.getByTestId('cli-install')).toBeDisabled()
  await page.screenshot({ path: screenshotPath('external-settings-conflict') })
  expect(readFileSync(link, 'utf8')).toBe('用户自己的脚本')

  const row = (name: string): ReturnType<typeof page.locator> => page.getByTestId('external-source').filter({ hasText: name })
  await expect(row('plan-monitor')).toHaveAttribute('data-decision', 'allowed')
  await expect(row('noisy-tool')).toHaveAttribute('data-decision', 'denied')
  await row('noisy-tool').getByRole('button', { name: '改为允许' }).click()
  await expect(row('noisy-tool')).toHaveAttribute('data-decision', 'allowed')
  await row('noisy-tool').getByRole('button', { name: '移除' }).click()
  await expect(row('noisy-tool')).toHaveCount(0)

  rmSync(link)
  await page.locator('.settings-panel').getByRole('button', { name: '返回' }).first().click()
  await open()
  await cli.getByTestId('cli-install').click()
  await expect(cli).toHaveAttribute('data-state', 'installed')
  await page.screenshot({ path: screenshotPath('external-settings') })
  expect(readlinkSync(link)).toBe(CLI)
  expect((await flagship(['sessions', '--json'], link)).code).toBe(0)
  await cli.getByTestId('cli-uninstall').click()
  await expect(cli).toHaveAttribute('data-state', 'absent')
  expect(() => lstatSync(link)).toThrow()
})
