import { expect, test, type Locator } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ReviewService } from '../src/main/review/reviewService'
import { readReviewSnapshot, realGitBytes } from '../src/main/review/reviewSnapshot'
import { BoardStore } from '../src/main/store/boardStore'
import { EventLog } from '../src/main/store/eventLog'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 「审查」讨论（D-122，TK-551）：看 diff、切换布局、按行写意见并一次提交、出新版本后意见位置正确。
 * 审查由测试进程用同一套 ReviewService 写进 app 的数据目录，再刷新界面。
 */

let app: AppInstance
const ARCH = 'sigma-dev-architect'
const HTML = '<img src=x onerror="window.__pwned=1">'

const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: app.env.repoPath, encoding: 'utf8' }).trim()
const source = (zero: string, head: string[] = []): string =>
  [...head, ...Array.from({ length: 30 }, (_, i) => `const v${i} = ${i}`), 'export function label(items: string[]): string {', '  const n = items.length', ...(zero ? [`  if (n === 0) return '${zero}'`] : []), '  return `${n} 项`', '}', ''].join('\n')

/** 往改动分支上提交，不碰仓库目录检出的分支。 */
function commitFiles(files: Record<string, string>): void {
  const wt = join(app.env.root, 'quick-wt')
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(wt, p)), { recursive: true })
    writeFileSync(join(wt, p), text)
  }
  git('-C', wt, 'add', '.')
  git('-C', wt, 'commit', '-m', 'change')
}

const service = (): ReviewService => {
  const dir = join(app.env.dataDir, 'projects', 'sigma')
  return new ReviewService({
    dir,
    board: new BoardStore(dir, new EventLog(dir)),
    targetBranch: () => 'trunk',
    snapshot: (t, b) => readReviewSnapshot(realGitBytes, app.env.repoPath, t, b),
    now: () => Date.now(),
    appActor: 'flagship',
    onChange: () => undefined
  })
}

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

test('审查讨论：切换布局 → 两条按行意见一次提交 → 新版本 → 意见位置正确', async () => {
  const { window } = app
  await createProjectViaUi(window, { name: 'Sigma', repoPath: app.env.repoPath })
  const wt = join(app.env.root, 'quick-wt')
  git('worktree', 'add', '-b', 'quick/base', wt, 'HEAD')
  commitFiles({ 'src/counter.ts': source(''), animations: 'disabled' })
  git('update-ref', 'refs/heads/trunk', 'refs/heads/quick/base')
  commitFiles({ 'src/counter.ts': source('没有项目'), [`docs/<b>a</b>.txt`]: `${HTML}\n`, 'tests/counter.test.ts': "it('空', () => {})\n" })
  const s = service()
  const { id } = await s.create({ title: '修正数量为 0 时的提示', body: '数量为 0 时显示「0 项」，改成文字。', branch: 'quick/base', actor: ARCH })
  await window.reload()

  const item = window.locator('.discussion-item', { hasText: '修正数量为 0 时的提示' })
  await expect(item).toBeVisible({ timeout: 30_000 })
  await expect(item.locator('[data-testid="discussion-kind-tag"]')).toHaveText('审查')
  await expect(item).toContainText('等你审查')
  await item.click()

  const panel = window.locator('[data-testid="review-panel"]')
  await expect(panel.getByTestId('review-target')).toHaveText('合入到：trunk')
  await expect(panel.getByTestId('review-check-direct')).toHaveText('直改检查：未设置')
  await expect(panel.getByTestId('review-check-tests')).toHaveText('修改的单元测试：1 个文件，还没运行')
  await expect(panel.getByTestId('review-group-code')).toContainText('2 个文件')
  await expect(panel.getByTestId('review-group-test')).toContainText('1 个文件')
  const fileOf = (path: string): Locator => panel.locator(`[data-testid="review-file"][data-path="${path}"]`)
  const counter = fileOf('src/counter.ts')
  const tests = fileOf('tests/counter.test.ts')
  // 单元测试先折叠；未改动的长段落收起
  await expect(tests.getByTestId('review-diff')).toHaveCount(0)
  await expect(counter.getByTestId('rdiff-fold')).toContainText('展开未改动的')
  await expect(counter.getByTestId('rdiff-add')).toContainText("if (n === 0) return '没有项目'")
  await expect(counter.locator('.hljs-keyword').first()).toBeVisible()
  // 文件名与代码里的标签按文字显示
  await expect(panel).toContainText('docs/<b>a</b>.txt')
  await expect(panel).toContainText(HTML)
  expect(await window.evaluate(() => '__pwned' in window)).toBe(false)
  // 改了单元测试但还没运行：不能合入（直改的合入流程见 quick-change.spec.ts）
  await expect(window.getByTestId('review-action-merge')).toBeDisabled()
  for (const a of ['convert', 'abandon']) await expect(window.getByTestId(`review-action-${a}`)).toBeEnabled()
  await window.screenshot({ path: screenshotPath('551-review-unified'), animations: 'disabled' })

  await panel.getByTestId('review-layout-split').click()
  await expect(counter.getByTestId('review-diff')).toHaveAttribute('data-layout', 'split')
  await expect(counter.getByTestId('rdiff-new-add')).toHaveCount(1)
  await window.screenshot({ path: screenshotPath('551-review-split'), animations: 'disabled' })

  // 第一条：点代码行；第二条：按住行号拖选两行（33 = 新增的判断，34 = 返回，35 = 右括号）
  await counter.getByTestId('rdiff-new-add').locator('code').click()
  await counter.getByTestId('review-draft-input').fill('改成“暂无项目”')
  await counter.getByTestId('review-draft-done').click()
  await counter.getByTestId('rdiff-no-new-34').hover()
  await window.mouse.down()
  await counter.getByTestId('rdiff-no-new-35').hover()
  await window.mouse.up()
  await counter.getByTestId('review-draft-input').fill('这两行保持不变')
  await counter.getByTestId('review-draft-done').click()
  await expect(window.getByTestId('review-submit')).toContainText('提交 2 条意见')
  await expect(item).toContainText('等你审查')

  // 刷新后草稿与布局都在
  await expect.poll(async () => (await s.view(id)).drafts.map((d) => d.body)).toEqual(['改成“暂无项目”', '这两行保持不变'])
  await window.reload()
  if (!(await panel.isVisible().catch(() => false))) await item.click()
  await expect(counter.getByTestId('review-diff')).toHaveAttribute('data-layout', 'split')
  await expect(counter.getByTestId('review-draft')).toHaveCount(2)

  await window.getByTestId('review-submit').click()
  await expect(counter.getByTestId('review-draft')).toHaveCount(0)
  await expect(counter.getByTestId('review-thread')).toHaveCount(2)
  await expect(window.getByTestId('discussion-status')).toHaveText('修改中')
  await expect(window.getByTestId('discussion-log')).toContainText('提交了 2 条按行意见')

  // Architect 出新版本：文件顶部多一行、第一条意见那一行改了
  commitFiles({ 'src/counter.ts': source('暂无项目', ['// 说明']) })
  await s.addVersion(id, { actor: ARCH, note: '文案改成“暂无项目”' })
  await s.replyThreads(id, ARCH, [{ comment: 'C-1', body: '已改，见第 2 版', resolved: true }])
  await window.reload()
  if (!(await panel.isVisible().catch(() => false))) await item.click()
  await expect(panel.getByTestId('review-version')).toHaveValue('2')
  const c1 = panel.locator('[data-thread="C-1"]')
  const c2 = panel.locator('[data-thread="C-2"]')
  await expect(c1).toContainText('针对旧版')
  await expect(c1).toContainText('已解决')
  await expect(c1).toContainText('Architect：')
  await c1.getByTestId('review-old-code').locator('summary').click()
  await expect(c1.getByTestId('review-old-code')).toContainText("if (n === 0) return '没有项目'")
  await expect(c2).toContainText('第 35–36 行')
  await expect(c2).not.toContainText('针对旧版')
  // 意见紧跟在新的第 36 行（右括号）下面
  expect(await c2.evaluate((el) => el.closest('.rdiff-slot')?.previousElementSibling?.querySelector('[data-testid="rdiff-no-new-36"]') !== null)).toBe(true)
  await window.screenshot({ path: screenshotPath('551-review-v2'), animations: 'disabled' })

  // 旧版可查；只看相对上一版
  await panel.getByTestId('review-since-prev').check()
  await expect(panel.getByTestId('review-file')).toHaveCount(1)
  await expect(counter.getByTestId('rdiff-old-del')).toContainText('没有项目')
  await panel.getByTestId('review-since-prev').uncheck()
  await panel.getByTestId('review-version').selectOption('1')
  await expect(panel.getByTestId('review-file')).toHaveCount(3)
  await expect(counter.getByTestId('rdiff-new-add')).toHaveCount(1)
  await expect(counter.getByTestId('rdiff-new-add')).toContainText('没有项目')
})
