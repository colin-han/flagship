import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, openChecksAdvanced, openNewProjectAdvanced, type AppInstance, ensureManualNewProjectForm } from './helpers/app'
import { architectCall } from './helpers/archive'
import { screenshotPath } from './helpers/env'

/**
 * 合并前检查（TK-421 / D-81 q1）：新建项目表单里可选填写，项目设置「合并检查」分区可读回、修改、清空；
 * 保存后写进 project.json，并渲染进 reviewer 提示词。
 * 开关（TK-723）：打开后由 Architect 提交命令，用户在确认卡上允许、app 试跑通过才写进设置。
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
  await expect(form.getByTestId('new-check-merge')).toBeChecked()
  await expect(form.getByTestId('new-check-verify')).not.toBeChecked()
  await form.getByTestId('new-project-checks').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('723-new-project-switches') })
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
  await expect(form.getByTestId('check-merge-status')).toHaveText('已打开：lint、测试')
  await expect(form.getByTestId('merge-checks-advanced')).not.toHaveAttribute('open')
  await openChecksAdvanced(form)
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

test('打开开关：Architect 提交，用户允许后试跑；没跑起来保持关闭，改好后才生效', async () => {
  const page = app.window
  const form = page.locator('form.project-settings')
  const row = form.getByTestId('check-merge')
  const status = form.getByTestId('check-merge-status')
  const dialog = page.getByTestId('agent-confirm')
  const shot = async (name: string): Promise<void> => {
    await form.getByTestId('check-setup').scrollIntoViewIfNeeded()
    await page.screenshot({ path: screenshotPath(name), animations: 'disabled' })
  }
  const submit = (command: string, summary: string): Promise<string> => architectCall(app, 'mu', 'flagship_project_update', { mergeChecks: { commands: [command] }, summary, reason: '用户打开了合并检查' })

  await form.getByTestId('merge-checks-advanced').locator('> summary').click()
  await expect(status).toHaveText('未配置')
  await shot('723-settings-off')

  await form.getByTestId('check-merge-switch').click()
  await expect(row).toHaveAttribute('data-stage', 'configuring')
  await expect(status).toHaveText('Architect 正在配置')
  await shot('723-settings-configuring')

  // 没写给用户看的说明：拒绝提交
  await expect(architectCall(app, 'mu', 'flagship_project_update', { mergeChecks: { commands: ['true'] }, reason: 'r' })).rejects.toThrow('summary')

  await submit('no-such-tool check', '每次合并前检查代码格式，大约十秒；没通过就退回。')
  await expect(dialog.getByTestId('agent-summary')).toHaveText('每次合并前检查代码格式，大约十秒；没通过就退回。')
  await expect(dialog.getByTestId('agent-commands')).not.toHaveAttribute('open')
  await expect(row).toHaveAttribute('data-stage', 'confirming')
  await page.screenshot({ path: screenshotPath('723-confirm-card'), animations: 'disabled' })
  await dialog.getByTestId('agent-approve').click()
  await expect(row).toHaveAttribute('data-stage', 'failed', { timeout: 60_000 })
  await expect(status).toContainText('没有配置成')
  expect(readCfg().mergeChecks).toBeUndefined()
  await shot('723-settings-failed')

  const hold = join(app.env.dataDir, 'hold-trial')
  writeFileSync(hold, '')
  await submit(`while [ -f "${hold}" ]; do sleep 0.1; done; echo lint`, '每次合并前检查代码格式，大约十秒；没通过就退回。')
  await dialog.getByTestId('agent-approve').click()
  await expect(row).toHaveAttribute('data-stage', 'trial', { timeout: 60_000 })
  await expect(status).toContainText('试跑中（1/1）')
  expect(readCfg().mergeChecks).toBeUndefined()
  await shot('723-settings-trial')
  rmSync(hold)
  await expect(row).toHaveAttribute('data-stage', 'on', { timeout: 60_000 })
  await expect(status).toHaveText('已打开：lint')
  expect(readCfg().mergeChecks?.commands).toHaveLength(1)
  await shot('723-settings-on')

  // 关掉再打开：命令还留着，马上恢复，不用再配置
  await form.getByTestId('check-merge-switch').click()
  await expect(status).toHaveText('已关闭，命令还留着')
  await expect.poll(() => readCfg().mergeChecks).toBeUndefined()
  await form.getByTestId('check-merge-switch').click()
  await expect(row).toHaveAttribute('data-stage', 'on')
})
