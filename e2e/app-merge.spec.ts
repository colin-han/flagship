import { expect, test } from '@playwright/test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, openChecksAdvanced, type AppInstance } from './helpers/app'
import { architectCall } from './helpers/archive'
import { screenshotPath } from './helpers/env'
import { gitSync } from './helpers/git'

/** app 自动合并（TK-557）：打开开关 → 任务请求合并 → 左栏显示进度、可看命令输出 → 合入；检查失败被打回；关闭后 reviewer 恢复。 */

let app: AppInstance
const MAIN = 'trunk'

/** 写好前两次的步骤耗时，让进度条一开始就有预估（TK-596）：第一条检查要一分钟。 */
const seedHistory = (dataDir: string, commands: string[]): void => {
  const key = (name: string): string => JSON.stringify(['merge', '', name])
  const steps: [string, number][] = [['试合并', 1000], [commands[0], 60_000], [commands[1], 1000], ['提交', 1000]]
  writeFileSync(join(dataDir, 'projects', 'upsilon', 'app-merge-history.json'), JSON.stringify(Object.fromEntries(steps.map(([name, ms]) => [key(name), [ms, ms]]))))
}

test.beforeAll(async () => {
  app = await launchApp({ beforeLaunch: async (env) => void (await gitSync(env.repoPath, ['branch', '-m', MAIN])) })
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('打开开关后由 app 合并：显示进度与输出、合入；检查失败打回；关闭后 reviewer 恢复', async () => {
  test.setTimeout(240_000)
  const page = app.window
  const repo = app.env.repoPath
  const gate = join(app.env.root, 'gate')
  await createProjectViaUi(page, { name: 'Upsilon', repoPath: repo, mainBranch: MAIN })
  const git = (...args: string[]): Promise<string> => gitSync(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args])
  const wt = join(app.env.root, 'task-wt')
  await git('worktree', 'add', '-q', '--detach', wt, MAIN)
  const inWt = (...args: string[]): Promise<string> => gitSync(wt, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args])

  /** Architect 自己执行的任务：改一个文件后请求合并 */
  const requestMerge = async (title: string, file: string): Promise<string> => {
    const text = await architectCall(app, 'upsilon', 'task_create', { title, body: '## 背景\n\n说明', priority: 'P1', level: 5, selfAssign: true })
    const id = /TK-\d+/.exec(text)?.[0] as string
    const branch = (await page.evaluate(async (t) => (await window.flagship.listTasks()).find((x) => x.id === t)?.branch, id)) as string
    await inWt('switch', '-q', '-c', branch, MAIN)
    writeFileSync(join(wt, file), `${title}\n`)
    await inWt('add', file)
    await inWt('commit', '-q', '-m', title)
    await architectCall(app, 'upsilon', 'merge_request', { taskId: id })
    return id
  }
  const taskOf = (id: string): Promise<{ status?: string; mergeCommit?: string; note?: string }> =>
    page.evaluate(async (t) => {
      const x = (await window.flagship.listTasks()).find((y) => y.id === t)
      return { status: x?.status, mergeCommit: x?.mergeCommit, note: x?.lastRejection?.checkOutput }
    }, id)

  const commands = [`echo 开始检查; while [ ! -f "${gate}" ]; do sleep 0.1; done`, 'if [ -f bad.txt ]; then echo 发现坏文件; exit 1; fi']
  seedHistory(app.env.dataDir, commands)

  const toggle = async (on: boolean): Promise<void> => {
    await page.getByRole('button', { name: '项目菜单' }).click()
    await page.getByText('项目设置', { exact: true }).click()
    const form = page.locator('form.project-settings')
    await form.locator('[data-testid="project-nav-merge"]').click()
    await openChecksAdvanced(form)
    await form.getByTestId('setting-app-merge').setChecked(on)
    if (on) {
      await expect(form).toContainText('需要先设置合并检查')
      await form.locator('[data-testid="merge-checks-commands"]').fill(commands.join('\n'))
      await page.screenshot({ path: screenshotPath('557-setting') })
    }
    await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
    await expect(form.locator('.settings-savebar')).toContainText('✓ 已保存')
    await page.getByRole('button', { name: '返回' }).click()
    await expect(form).toHaveCount(0)
  }
  const reviewer = page.locator('.session-row').filter({ has: page.locator('[data-role="reviewer"]') })
  const infra = page.getByTestId('group-head-infra')
  await expect(infra).toBeVisible({ timeout: 30_000 })
  if ((await infra.getAttribute('aria-expanded')) !== 'true') await infra.click()
  await expect(reviewer).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('app-merge-row')).toHaveCount(0)

  await toggle(true)
  await expect(reviewer).toHaveCount(0)
  const line = page.getByTestId('app-merge-line')
  await expect(line).toHaveText('空闲')

  const good = await requestMerge('加一个文件', 'good.txt')
  const bad = await requestMerge('加一个坏文件', 'bad.txt')
  // reviewer 停下（空闲满 30 秒）后 app 开始
  await expect(line).toHaveText(`${good} · 检查 1/2，后面还有 1 个`, { timeout: 120_000 })
  // 进度条：有历史时给百分比，并随时间推进
  const bar = page.getByTestId('app-merge-row').getByRole('progressbar')
  await expect(bar).toHaveAttribute('title', /预计还要.*按最近 2 次估算/)
  const percent = async (): Promise<number> => Number(await bar.getAttribute('aria-valuenow'))
  const first = await percent()
  await expect.poll(percent, { timeout: 30_000 }).toBeGreaterThan(first)
  await page.screenshot({ path: screenshotPath('596-sidebar'), animations: 'disabled' })
  await page.getByTestId('app-merge-row').click()
  const dialog = page.getByTestId('app-merge-page')
  await expect(dialog.getByRole('progressbar')).toBeVisible()
  await expect(dialog.getByTestId('app-merge-eta')).toContainText('% · 预计还要')
  await page.screenshot({ path: screenshotPath('596-page'), animations: 'disabled' })
  await expect(page.getByTestId('app-merge-row')).toHaveClass(/active/)
  await expect(page.locator('.modal-backdrop')).toHaveCount(0)
  await expect(dialog.getByTestId('app-merge-log')).toContainText('开始检查')
  await page.screenshot({ path: screenshotPath('557-merging'), animations: 'disabled' })
  // 点任务号在右侧打开详情，主窗口仍是合并页面；Esc 只收起详情
  await dialog.getByRole('button', { name: new RegExp(`^${good}`) }).click()
  await expect(page.getByTestId('detail-drawer')).toBeVisible()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('detail-drawer')).toHaveCount(0)
  await expect(dialog).toBeVisible()
  // 切到主入口、某个会话再切回
  await page.locator('.main-row').click()
  await expect(dialog).toHaveCount(0)
  await page.locator('.session-row').filter({ has: page.locator('[data-role="architect"]') }).click()
  await expect(dialog).toHaveCount(0)
  await page.getByTestId('app-merge-row').click()
  await expect(dialog.getByTestId('app-merge-log')).toContainText('开始检查')
  // 窄窗口不横向溢出
  const size = page.viewportSize() ?? (await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })))
  await page.setViewportSize({ width: 900, height: size.height })
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
  await page.screenshot({ path: screenshotPath('594-narrow'), animations: 'disabled' })
  await page.setViewportSize(size)

  // 取消：任务留在待合并，可以重试
  await dialog.getByTestId('app-merge-cancel').click()
  await expect(dialog.getByTestId(`app-merge-held-${good}`)).toContainText('你取消了合并')
  expect((await taskOf(good)).status).toBe('review')
  await page.screenshot({ path: screenshotPath('557-held'), animations: 'disabled' })
  await dialog.getByTestId(`app-merge-held-${good}`).getByRole('button', { name: '重试' }).click()
  writeFileSync(gate, '')

  await expect.poll(async () => (await taskOf(good)).status, { timeout: 60_000 }).toBe('merged')
  await expect.poll(async () => (await taskOf(bad)).status, { timeout: 60_000 }).toBe('rejected')
  expect((await taskOf(bad)).note).toContain('发现坏文件')
  await expect(dialog).toContainText('现在没有在合并')
  await expect(page.getByTestId('app-merge-bar')).toHaveCount(0)
  await page.screenshot({ path: screenshotPath('594-idle'), animations: 'disabled' })
  expect(await git('rev-parse', MAIN)).toBe((await taskOf(good)).mergeCommit)
  expect(existsSync(join(repo, 'good.txt')) && !existsSync(join(repo, 'bad.txt'))).toBe(true)
  expect(await git('branch', '--list', 'review/*')).toBe('')
  await expect(line).toHaveText('空闲')
  await page.screenshot({ path: screenshotPath('557-done'), animations: 'disabled' })

  await toggle(false)
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.main-row')).toHaveClass(/active/)
  await expect(reviewer).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('app-merge-row')).toHaveCount(0)
})
