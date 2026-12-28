import { readdirSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/** 调研助手：打开开关 → Architect 派出 → 左栏看到进行中的，可取消 → 结果带「调研助手」标记发给用户 → 运行状态页有统计。 */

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

test('打开开关后派出调研：左栏显示进行中并能取消，结果直接发给用户', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Rho', repoPath: app.env.repoPath })
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  const form = page.locator('form.project-settings')
  await form.locator('[data-testid="project-nav-sleep"]').click()
  await expect(form.getByTestId('setting-research')).toBeDisabled()
  await form.getByTestId('setting-direct-to-architect').check()
  await form.getByTestId('setting-research').check()
  await expect(form.getByTestId('setting-research-slot')).toHaveValue('worker-middle')
  await form.getByTestId('setting-research').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('603-research-setting') })
  await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect(form.locator('.settings-savebar')).toContainText('✓ 已保存')
  await page.getByRole('button', { name: '返回' }).click()

  const box = page.locator('.composer textarea')
  await box.fill('导出是怎么分文件的？')
  await box.press('Meta+Enter')
  await expect(page.locator('.event.ev-user', { hasText: '导出是怎么分文件的' })).toBeVisible()

  // 以 Architect 的身份调用工具
  const dir = join(app.env.dataDir, 'projects', 'rho', 'mcp')
  const cfg = JSON.parse(readFileSync(join(dir, readdirSync(dir).find((n) => n.includes('architect')) as string), 'utf8')) as { mcpServers: { flagship: { url: string; headers: Record<string, string> } } }
  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const { url, headers } = cfg.mcpServers.flagship
    const res = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
    const body = (await res.json()) as { result?: { content?: { text: string }[] }; error?: { message: string } }
    return body.result?.content?.[0]?.text ?? body.error?.message ?? ''
  }
  const inputSeq = Number(await page.locator('.event.ev-user', { hasText: '导出是怎么分文件的' }).getAttribute('data-seq'))
  expect(await call('research_start', { question: '导出是怎么分文件的？', inputSeq })).toContain('已派出 R-1')
  expect(await call('research_start', { question: '顺便查一下历史上改过几次' })).toContain('已派出 R-2')
  expect(await call('research_start', { question: '第三个问题要排队' })).toContain('先排队')

  const rows = page.getByTestId('research-row')
  await expect(rows).toHaveCount(3)
  await expect(rows.nth(0)).toContainText('已用')
  await expect(rows.nth(2)).toContainText('排队中')
  await page.screenshot({ path: screenshotPath('603-research-running') })
  await page.getByRole('button', { name: '取消调研 R-3' }).click()
  await page.getByRole('button', { name: '取消调研 R-2' }).click()
  await expect(rows).toHaveCount(1)

  await writeFile(join(app.env.home, '.claude-stub-research'), '')
  const answer = page.locator('.event', { hasText: '调研 R-1' }).filter({ hasText: '500 行' })
  await expect(answer).toBeVisible({ timeout: 30_000 })
  await expect(answer).toContainText('调研助手')
  await expect(rows).toHaveCount(0)
  await answer.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('603-research-answer') })

  await page.goto(`${page.url().split('#')[0]}#cost`)
  await page.reload()
  await page.getByRole('tab', { name: '运行状态' }).click()
  const card = page.getByTestId('run-research-count')
  await expect(card.locator('.cost-card-value')).toHaveText('3')
  await card.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('603-research-stats') })
})
