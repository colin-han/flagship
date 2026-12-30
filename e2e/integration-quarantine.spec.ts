import { expect, test } from '@playwright/test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 主工作目录不干净（TK-487 / D-102）：巡检告警（左栏 reviewer 的 ⚠）带「处理」入口，对话框显示文件明细；
 * 未跟踪文件可确认后「移到隔离区」，主工作目录变干净、告警消失；隔离区批次可恢复。
 * 巡检阈值调小（每秒巡检、约 0.6 秒算不干净），其余走真实的 watchdog / git 路径。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp({
    beforeLaunch: async (env) => {
      const file = join(env.dataDir, 'settings.json')
      const s = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
      s.watchdog = { intervalSec: 1, dirtyMin: 0.01 }
      await writeFile(file, JSON.stringify(s))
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

test('异常提示显示文件明细，确认后移到隔离区，提示消失；可从隔离区恢复', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Dirty Demo', repoPath: app.env.repoPath })
  const stray = join(app.env.repoPath, 'stray 外部.tmp')
  writeFileSync(stray, 'written by an external process')

  const alert = page.getByTestId('session-alert-dirty')
  await page.getByRole('button', { name: /^▸ Infra/ }).click() // reviewer 在默认折叠的 Infra 组里
  await expect(alert).toBeVisible({ timeout: 60_000 })
  await alert.click()
  const dialog = page.getByTestId('quarantine-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('quarantine-item').filter({ hasText: 'stray 外部.tmp' })).toContainText('未跟踪')
  await page.screenshot({ path: screenshotPath('487-quarantine-detail') })

  await dialog.getByTestId('quarantine-move').click()
  await expect(dialog.getByTestId('quarantine-confirm-box')).toContainText('stray 外部.tmp')
  await page.screenshot({ path: screenshotPath('487-quarantine-confirm') })
  await dialog.getByTestId('quarantine-confirm').click()
  await expect(dialog.getByTestId('quarantine-info')).toContainText('主工作目录已干净')
  expect(existsSync(stray)).toBe(false)
  await expect(dialog.getByTestId('quarantine-clean')).toBeVisible()
  await expect(dialog.getByTestId('quarantine-batch')).toHaveCount(1)
  await page.screenshot({ path: screenshotPath('487-quarantine-done') })

  // 关闭后左栏的告警提示消失
  await dialog.getByTestId('quarantine-close').click()
  await expect(page.getByTestId('session-alert-dirty')).toHaveCount(0, { timeout: 30_000 })

  // 恢复：项目设置「合并检查」分区里打开隔离区；原处已有同名文件时报错、不覆盖，清掉后恢复成功
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  await page.getByTestId('project-nav-merge').click()
  await page.getByTestId('open-quarantine').click()
  const batch = dialog.getByTestId('quarantine-batch')
  await expect(batch).toHaveCount(1)
  writeFileSync(stray, 'a different file')
  await batch.getByRole('button', { name: '恢复' }).click()
  await expect(dialog.getByTestId('quarantine-error')).toContainText('原处已有同名文件')
  expect(readFileSync(stray, 'utf8')).toBe('a different file')
  rmSync(stray)
  await batch.getByRole('button', { name: '恢复' }).click()
  await expect(dialog.getByTestId('quarantine-info')).toContainText('已恢复')
  expect(readFileSync(stray, 'utf8')).toBe('written by an external process')
  await expect(dialog.getByTestId('quarantine-batch')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('487-quarantine-restored') })
})
