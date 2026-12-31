import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, openNewProjectAdvanced, type AppInstance, ensureManualNewProjectForm } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 合并前检查（TK-421 / D-81 q1）：新建项目表单里可选填写，项目设置「合并检查」分区可读回、修改、清空；
 * 保存后写进 project.json，并渲染进 reviewer 提示词。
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

interface Saved {
  mergeChecks?: { commands: string[]; tiers?: Array<{ name: string; when: string[]; commands: string[] }>; notes?: string; full?: { commands: Array<{ run: string; retry?: string }>; nightly?: boolean; nightlyAt?: string }; quick?: { commands?: string[]; testCommand?: string } }
}

const projectFile = (): string => join(app.env.dataDir, 'projects', 'mu', 'project.json')
const readCfg = (): Saved => JSON.parse(readFileSync(projectFile(), 'utf8')) as Saved
const reviewerPrompt = (): string => readFileSync(join(app.env.dataDir, 'projects', 'mu', 'prompts', 'reviewer.md'), 'utf8')

test('新建项目：填写合并前检查（含一个分档）后创建，写入配置与 reviewer 提示词', async () => {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await ensureManualNewProjectForm(page)
  const form = page.locator('form.new-project')
  await openNewProjectAdvanced(form)
  const step = form.locator('[data-testid="new-project-merge-checks"]')
  await step.locator('summary').click()
  const editor = step.locator('[data-testid="merge-checks-editor"]')
  await editor.locator('[data-testid="merge-checks-commands"]').fill('yarn lint\nyarn test')
  await editor.locator('[data-testid="merge-checks-add-tier"]').click()
  await editor.getByLabel('分档 1 名称').fill('docs-only')
  await editor.getByLabel('分档 1 匹配规则').fill('docs/**')
  await editor.getByLabel('分档 1 命令').fill('yarn lint')
  await page.screenshot({ path: screenshotPath('130-new-project-merge-checks'), fullPage: true })

  await page.locator('input[placeholder="例如 Flagship"]').fill('Mu')
  await page.locator('input[placeholder="~/projects/demo"]').fill(app.env.repoPath)
  await page.getByRole('button', { name: '创建项目' }).click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })

  expect(readCfg().mergeChecks).toEqual({ commands: ['yarn lint', 'yarn test'], tiers: [{ name: 'docs-only', when: ['docs/**'], commands: ['yarn lint'] }] })
  const prompt = reviewerPrompt()
  expect(prompt).toContain('## 合并前检查（项目设置）')
  expect(prompt).toContain('yarn lint\nyarn test')
  expect(prompt).toContain('分档「docs-only」')
})

test('项目设置：读回已有的合并检查，修改后保存，再清空回到回退说明', async () => {
  const page = app.window
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  const form = page.locator('form.project-settings')
  await form.locator('[data-testid="project-nav-merge"]').click()
  const editor = form.locator('[data-testid="merge-checks-editor"]')
  const commands = editor.locator('[data-testid="merge-checks-commands"]')
  await expect(commands).toHaveValue('yarn lint\nyarn test')
  await expect(editor.getByLabel('分档 1 名称')).toHaveValue('docs-only')
  await expect(editor.getByLabel('分档 1 匹配规则')).toHaveValue('docs/**')

  const bar = form.locator('.settings-savebar')
  await commands.fill('yarn lint\nyarn typecheck\nyarn test')
  await editor.locator('[data-testid="merge-checks-notes"]').fill('改界面时跑 e2e')
  await editor.getByTestId('full-test-add').click()
  await editor.getByLabel('全量测试第 1 条命令', { exact: true }).fill('yarn e2e')
  await editor.getByLabel('全量测试第 1 条的重跑命令').fill('yarn e2e {files}')
  await editor.getByTestId('full-test-nightly').check()
  await editor.getByTestId('full-test-nightly-at').fill('21:30')
  // 自动发布（TK-686）：仓库里没有发布脚本时打不开，写明原因
  const auto = editor.getByTestId('full-test-auto-release')
  await expect(auto).toBeDisabled()
  await expect(editor.getByTestId('full-test-auto-release-hint')).toContainText('没有 scripts/release.sh')
  await expect(bar).toContainText('● 1 项未保存')
  await expect(form.locator('[data-testid="project-nav-merge"] .settings-nav-dot')).toBeVisible()
  await page.screenshot({ path: screenshotPath('131-project-settings-merge-checks') })
  await bar.getByRole('button', { name: '保存' }).click()
  await expect(bar).toContainText('✓ 已保存')
  await expect(form.locator('.settings-section .hint[role="status"]')).toContainText('需重启对应会话后生效')
  await expect.poll(() => readCfg().mergeChecks?.commands).toEqual(['yarn lint', 'yarn typecheck', 'yarn test'])
  expect(readCfg().mergeChecks?.notes).toBe('改界面时跑 e2e')
  expect(readCfg().mergeChecks?.full).toEqual({ commands: [{ run: 'yarn e2e', retry: 'yarn e2e {files}' }], nightly: true, nightlyAt: '21:30' })
  await editor.getByTestId('full-test-editor').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('685-settings-full-test') })
  // 有了支持 --commit 的脚本就能打开
  mkdirSync(join(app.env.repoPath, 'scripts'), { recursive: true })
  writeFileSync(join(app.env.repoPath, 'scripts', 'release.sh'), 'RELEASE_SUPPORTS_COMMIT=1\n')
  await editor.getByTestId('full-test-nightly-at').fill('21:45')
  await bar.getByRole('button', { name: '保存' }).click()
  await expect(auto).toBeEnabled()
  await auto.check()
  await bar.getByRole('button', { name: '保存' }).click()
  await expect.poll(() => readCfg().mergeChecks?.full).toMatchObject({ nightly: true, autoRelease: true })
  await auto.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('686-settings-auto-release') })
  await expect.poll(() => reviewerPrompt()).toContain('改界面时跑 e2e')
  expect(reviewerPrompt()).not.toContain('yarn e2e') // 由 app 执行，不进提示词

  // 直改检查（D-122）：占位符写在引号里不能保存
  await editor.getByTestId('merge-checks-quick-commands').fill('yarn eslint {files}')
  await editor.getByTestId('merge-checks-quick-test').fill('yarn vitest run "{files}"')
  await expect(bar).toContainText('不能写在引号里')
  await editor.getByTestId('merge-checks-quick-test').fill('yarn vitest run {files}')
  await editor.getByTestId('merge-checks-quick').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('552-settings-quick-checks') })
  await bar.getByRole('button', { name: '保存' }).click()
  await expect.poll(() => readCfg().mergeChecks?.quick).toEqual({ commands: ['yarn eslint {files}'], testCommand: 'yarn vitest run {files}' })
  await editor.getByTestId('merge-checks-quick-commands').fill('')
  await editor.getByTestId('merge-checks-quick-test').fill('')

  // 默认命令为空但还有分档 → 不能保存
  await commands.fill('')
  await expect(bar).toContainText('默认命令')
  await expect(bar.getByRole('button', { name: '保存' })).toBeDisabled()

  // 全部清空 = 清除设置，reviewer 提示词回到回退说明
  await editor.getByRole('button', { name: '删除分档 1' }).click()
  await editor.locator('[data-testid="merge-checks-notes"]').fill('')
  await editor.getByRole('button', { name: '删除全量测试第 1 条命令' }).click()
  await bar.getByRole('button', { name: '保存' }).click()
  await expect(bar).toContainText('✓ 已保存')
  await expect.poll(() => readCfg().mergeChecks).toBeUndefined()
  await expect.poll(() => reviewerPrompt()).toContain('**未声明**合并前检查')
})
