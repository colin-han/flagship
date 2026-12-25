import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { architectCall } from './helpers/archive'
import { screenshotPath } from './helpers/env'

/** 小改动直改（D-122，TK-552）：Architect 用 MCP 工具发起并提交 → app 跑单元测试、开审查 → 用户点「合入」→ 主工作分支快进、讨论定论 → 可撤销。 */

let app: AppInstance
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8' }).trim()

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

test('发起直改 → 审查 → 合入 → 主工作分支快进、讨论定论，不产生任务', async () => {
  const page = app.window
  const repo = app.env.repoPath
  await createProjectViaUi(page, { name: 'Tau', repoPath: repo })
  const { mainBranch } = JSON.parse(readFileSync(join(app.env.dataDir, 'projects', 'tau', 'project.json'), 'utf8')) as { mainBranch: string }
  const before = git(repo, 'rev-parse', `refs/heads/${mainBranch}`)

  const started = await architectCall(app, 'tau', 'quick_change_start', { title: '修正数量为 0 时的提示' })
  const id = /D-\d+/.exec(started)?.[0] as string
  const branch = `quick/${id}`
  expect(started).toContain(branch)
  const wt = join(app.env.root, 'architect-wt')
  git(repo, 'worktree', 'add', '-q', wt, branch)
  for (const [p, text] of Object.entries({ 'src/label.sh': 'echo 没有项目\n', 'tests/label.test.sh': 'test "$(sh src/label.sh)" = 没有项目 && echo 1 passed\n' })) {
    mkdirSync(dirname(join(wt, p)), { recursive: true })
    writeFileSync(join(wt, p), text)
  }
  git(wt, 'add', '.')
  git(wt, 'commit', '-q', '-m', `fix: 数量为 0 时的提示 (${id})`)
  const head = git(wt, 'rev-parse', 'HEAD')
  await architectCall(app, 'tau', 'quick_change_submit', { id, body: '数量为 0 时显示「0 项」，改成文字。', testCommand: 'sh {files}' })

  const item = page.locator('.discussion-item', { hasText: '修正数量为 0 时的提示' })
  await expect(item).toContainText('等你审查', { timeout: 60_000 })
  await item.click()
  const panel = page.getByTestId('review-panel')
  await expect(panel.getByTestId('review-target')).toHaveText(`合入到：${mainBranch}`)
  await expect(panel.getByTestId('review-check-direct')).toHaveText('直改检查：未设置')
  await expect(panel.getByTestId('review-check-tests')).toContainText('通过')
  expect(git(repo, 'rev-parse', `refs/heads/${mainBranch}`)).toBe(before)
  const merge = page.getByTestId('review-action-merge')
  await expect(merge).toBeEnabled()
  await page.screenshot({ path: screenshotPath('552-quick-review'), animations: 'disabled' })

  await merge.click()
  await expect(page.getByTestId('discussion-status')).toHaveText('已合入', { timeout: 30_000 })
  expect(git(repo, 'rev-parse', `refs/heads/${mainBranch}`)).toBe(head)
  expect(git(repo, 'branch', '--list', 'quick/*')).toBe('')
  expect(await page.evaluate(() => window.flagship.listTasks())).toEqual([])
  const undo = page.getByTestId('review-action-undo')
  await expect(undo).toBeEnabled()
  await expect(merge).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('552-quick-merged'), animations: 'disabled' })

  await undo.click()
  await page.getByTestId('review-confirm').getByRole('button', { name: '撤销' }).click()
  await expect(page.getByTestId('review-undo')).toContainText('Architect 正在做反向改动')
  await expect(undo).toBeDisabled()
})
