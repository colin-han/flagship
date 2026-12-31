import { expect, test } from '@playwright/test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, openChecksAdvanced, type AppInstance } from './helpers/app'
import { architectCall, sessionCall } from './helpers/archive'
import { screenshotPath } from './helpers/env'
import { gitSync } from './helpers/git'

/**
 * 父任务与子任务的界面（TK-574）：层级与折叠、搜索命中子任务、互相跳转、整体改动、合回确认的三种选择。
 * 走真实流程：派单、接受任务、提交、app 合并都是真的，只有 claude 是 stub（这里代它调工具）。
 */

test.describe.configure({ mode: 'serial' })

let app: AppInstance
const MAIN = 'trunk'
const SLUG = 'sigma'
const IDENT = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid']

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

const drawer = () => app.window.getByTestId('detail-drawer')
const title = () => drawer().locator('.drawer-title')
const row = (id: string) => app.window.getByTestId(`task-row-${id}`)

/** 深色与系统浅色各一张 */
async function shoot(name: string): Promise<void> {
  await app.window.screenshot({ path: screenshotPath(name), animations: 'disabled' })
  await app.window.emulateMedia({ colorScheme: 'light' })
  await app.window.screenshot({ path: screenshotPath(`${name}-light`), animations: 'disabled' })
  await app.window.emulateMedia({ colorScheme: 'dark' })
}

/** 让在某个目录里跑的检查停住，直到 release。 */
const holdFile = (name: string): string => join(app.env.root, `hold-${name}`)
const hold = (name: string): void => writeFileSync(holdFile(name), '')
const release = (name: string): void => rmSync(holdFile(name))
const wait = (name: string): string => `echo 开始检查; while [ -f "${app.env.root}/hold-${name}" ]; do sleep 0.1; done`
const mergeLine = () => app.window.getByTestId('app-merge-line')
/** 主工作分支往前走一个提交，下次派子任务前要同步。 */
async function advanceMain(file: string): Promise<void> {
  writeFileSync(join(app.env.repoPath, file), `${file}\n`)
  await gitSync(app.env.repoPath, ['add', file])
  await gitSync(app.env.repoPath, [...IDENT, 'commit', '-q', '-m', file])
}

const taskOf = (id: string) => app.window.evaluate(async (t) => (await window.flagship.listTasks()).find((x) => x.id === t), id)
const statusOf = async (id: string): Promise<string | undefined> => (await taskOf(id))?.status

const BODY = '## 背景\n\n说明\n\n## 要做什么\n\n改动\n\n## 验收条件\n\n能用'
const create = async (name: string, extra: Record<string, unknown>): Promise<string> =>
  /(?<=(?:任务|子任务) )TK-\d+/.exec(await architectCall(app, SLUG, 'task_create', { title: name, body: BODY, priority: 'P1', level: 3, ...extra }))?.[0] as string

/** 等任务派给某个 worker，代它接受任务；返回以它身份调用工具的函数。 */
async function claim(id: string): Promise<(name: string, args: Record<string, unknown>) => Promise<string>> {
  await expect.poll(async () => `${await statusOf(id)} ${(await taskOf(id))?.assignee ?? ''}`, { timeout: 90_000 }).toMatch(/^in_progress .+/)
  const who = (await taskOf(id))?.assignee as string
  const call = (name: string, args: Record<string, unknown>): Promise<string> => sessionCall(app, SLUG, new RegExp(`(^|-)${who.replace(/^.*?-(?=worker)/, '')}\\.json$`), name, args)
  await call('task_claim', { id })
  return call
}

/** 子任务：接受任务、在它的分支上提交一个文件、请求合并，等 app 合进父任务分支。 */
async function finishSubtask(id: string, parent: string, file: string, merging?: () => Promise<void>): Promise<void> {
  const call = await claim(id)
  const wt = join(app.env.root, `wt-${id}`)
  await gitSync(app.env.repoPath, ['worktree', 'add', '-q', '-b', (await taskOf(id))?.branch as string, wt, (await taskOf(parent))?.branch as string])
  writeFileSync(join(wt, file), `${id}\n`)
  await gitSync(wt, ['add', file])
  await gitSync(wt, [...IDENT, 'commit', '-q', '-m', id])
  await gitSync(wt, ['switch', '-q', '--detach'])
  await call('merge_request', { taskId: id })
  await merging?.()
  await expect.poll(() => statusOf(id), { timeout: 90_000 }).toBe('merged')
}

/** 父任务验收：接受任务后直接请求合并，尝试性的会停下来等用户确认。 */
async function verify(id: string): Promise<void> {
  const call = await claim(id)
  await call('merge_request', { taskId: id })
  await expect.poll(async () => (await taskOf(id))?.main?.confirm, { timeout: 90_000 }).toBeDefined()
}

const confirmCard = () => drawer().getByTestId('main-confirm')
const choose = async (label: string): Promise<void> => {
  await confirmCard().getByText(label, { exact: true }).click()
  await confirmCard().getByRole('button', { name: /提交/ }).click()
}

let landId = ''
let dropId = ''

test('建尝试性父任务与子任务：层级、折叠、记住折叠状态、子任务合入后显示「已合入父任务」', async () => {
  test.setTimeout(300_000)
  const page = app.window
  await createProjectViaUi(page, { name: 'Sigma', repoPath: app.env.repoPath, mainBranch: MAIN })
  await page.getByRole('button', { name: '项目菜单' }).click()
  await page.getByText('项目设置', { exact: true }).click()
  const form = page.locator('form.project-settings')
  await form.locator('[data-testid="project-nav-merge"]').click()
  await openChecksAdvanced(form)
  await form.getByTestId('setting-app-merge').setChecked(true)
  await form.locator('[data-testid="merge-checks-commands"]').fill(wait('$(basename "$PWD")'))
  await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect(form.locator('.settings-savebar')).toContainText('✓ 已保存')
  await page.getByRole('button', { name: '返回' }).click()

  landId = await create('换一套导出实现', { tentative: true })
  const a = await create('导出写成独立模块', { parent: landId })
  const b = await create('界面接上新模块', { parent: landId, dependsOn: [a] })

  const tree = page.getByTestId(`task-tree-${landId}`)
  await expect(tree.getByTestId(`task-row-${a}`)).toBeVisible({ timeout: 30_000 })
  await expect(row(landId)).toContainText('进行中 · 0/2')
  await expect(row(landId).getByTestId('task-tentative')).toBeVisible()

  // 合并那里写清楚是合入父任务，不是父任务在合并
  hold('merge')
  hold(`parent-${landId}`)
  await finishSubtask(a, landId, 'export.txt', async () => {
    await expect(mergeLine()).toHaveText(`正在把 ${a} 合入父任务 ${landId} · 检查 1/1`, { timeout: 90_000 })
    await mergeLine().click()
    await expect(page.getByTestId('app-merge-current-merge')).toContainText(/正在把 .+ 合入父任务 /)
    await page.screenshot({ path: screenshotPath('661-subtask'), animations: 'disabled' })
    await advanceMain('main-1.txt')
    release('merge')
  })
  await expect(mergeLine()).toHaveText(`正在把主工作分支同步到父任务 ${landId} · 检查 1/1`, { timeout: 90_000 })
  await expect(page.getByTestId('app-merge-current-sync')).toContainText('正在把主工作分支同步到父任务')
  await page.screenshot({ path: screenshotPath('661-sync'), animations: 'disabled' })
  release(`parent-${landId}`)
  await page.locator('.main-row').click()
  await expect(row(a)).toContainText('已合入父任务')
  await expect(row(a)).not.toContainText('已合并')
  await expect(row(a)).not.toContainText('待发布')
  await expect(row(a)).not.toContainText('已完成')
  await expect(row(landId)).toContainText('进行中 · 1/2')

  // 键盘收起、展开和打开
  await row(landId).focus()
  await page.keyboard.press('ArrowLeft')
  await expect(row(a)).toHaveCount(0)
  await page.reload()
  await expect(row(landId)).toBeVisible({ timeout: 30_000 })
  await expect(row(a)).toHaveCount(0)
  const fold = page.getByTestId(`task-fold-${landId}`)
  await expect(fold).toHaveAttribute('aria-expanded', 'false')
  await fold.focus()
  await page.keyboard.press('Enter')
  await expect(row(a)).toBeVisible()
  await row(a).focus()
  await page.keyboard.press('Enter')
  await expect(title()).toContainText(a)
  await shoot('574-hierarchy')

  // 子任务 ↔ 父任务互相跳转；收起时打开子任务会展开
  await expect(drawer().getByTestId('task-parent')).toContainText(landId)
  await drawer().getByTestId('task-parent').locator(`a[data-ref="${landId}"]`).click()
  await expect(title()).toContainText(landId)
  await expect(drawer().getByTestId(`subtask-${a}`)).toContainText('已合入父任务')
  await fold.click()
  await expect(row(a)).toHaveCount(0)
  await drawer().getByTestId(`subtask-${b}`).locator(`a[data-ref="${b}"]`).click()
  await expect(title()).toContainText(b)
  await expect(row(b)).toBeVisible()
  await page.keyboard.press('Escape')

  await finishSubtask(b, landId, 'ui.txt')
  await verify(landId)
})

test('搜索命中子任务时带着它的父任务', async () => {
  const page = app.window
  await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('flagship:push:openSearch')))
  const box = page.getByTestId('search-palette')
  await expect(box).toBeVisible()
  await box.locator('input').fill('界面接上新模块')
  // 父任务排在前面，子任务缩在它下面。结果返回前列表里是「最近访问」（没有 └），先等到结果
  const rows = box.getByTestId('search-row')
  await expect(rows.nth(1)).toContainText('└ TK-')
  await expect(rows.first()).toContainText(landId)
  // 默认高亮父任务；移到子任务上，它的预览里写着父任务
  await page.keyboard.press('ArrowDown')
  await expect(box.getByTestId('search-preview')).toContainText(`父任务：${landId}`)
  await shoot('574-search')
  await page.keyboard.press('Escape')
})

test('等确认：验收结果与整体改动，选「还要改」，再验收后选「合回」', async () => {
  test.setTimeout(300_000)
  const page = app.window
  await expect(row(landId)).toContainText('等你确认 · 2/2', { timeout: 30_000 })
  await row(landId).click()
  await expect(confirmCard()).toContainText('验收结果')
  await expect(confirmCard()).toContainText('整体改动')
  const changes = drawer().getByTestId('task-changes')
  await expect(changes).toContainText('整体改动（相对主工作分支）')
  await changes.getByText('整体改动（相对主工作分支）').click()
  await expect(changes).toContainText('export.txt')
  await expect(changes).toContainText('ui.txt')
  await shoot('574-confirm')

  // 话题里是同一张表单
  const did = (await taskOf(landId))?.main?.confirm as string
  await confirmCard().locator(`a[data-ref="${did}"]`).click()
  await expect(title()).toContainText(did)
  await expect(drawer()).toContainText('放弃（分支保留）')
  await shoot('574-confirm-discussion')

  // 最窄窗口
  await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(900, 700))
  await page.keyboard.press('Escape')
  await shoot('574-narrow-list')
  await row(landId).click()
  await shoot('574-narrow-confirm')
  await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800))

  await choose('还要改')
  await expect.poll(() => statusOf(landId), { timeout: 60_000 }).toBe('rejected')
  await expect(confirmCard()).toHaveCount(0)
  const who = (await taskOf(landId))?.assignee as string
  const again = (name: string, args: Record<string, unknown>): Promise<string> => sessionCall(app, SLUG, new RegExp(`(^|-)${who.replace(/^.*?-(?=worker)/, '')}\\.json$`), name, args)
  await again('task_update', { id: landId, status: 'in_progress', note: '处理打回' })
  await again('merge_request', { taskId: landId })
  await expect(confirmCard()).toBeVisible({ timeout: 90_000 })

  await choose('合回主工作分支')
  await expect.poll(() => statusOf(landId), { timeout: 120_000 }).toBe('merged')
  await expect(drawer().getByTestId('task-parent-step')).toContainText('已合回主工作分支')
})

test('放弃前再确认一次，写明取消哪些子任务、分支保留', async () => {
  test.setTimeout(300_000)
  const page = app.window
  await page.keyboard.press('Escape')
  dropId = await create('试试另一种缓存', { tentative: true })
  const a = await create('缓存原型', { parent: dropId })
  await finishSubtask(a, dropId, 'cache.txt')
  await verify(dropId)

  await row(dropId).click()
  await choose('放弃（分支保留）')
  const warn = confirmCard().getByTestId('abandon-confirm')
  await expect(warn).toContainText('没有未完成的子任务')
  await expect(warn).toContainText('分支都保留')
  expect(await statusOf(dropId)).toBe('review')
  await shoot('574-abandon')
  await warn.getByRole('button', { name: '再想想' }).click()
  await expect(warn).toHaveCount(0)

  await choose('放弃（分支保留）')
  await confirmCard().getByTestId('abandon-confirm-yes').click()
  await expect.poll(() => statusOf(dropId), { timeout: 60_000 }).toBe('cancelled')
  await expect(row(a)).toHaveCount(0)
  await expect(drawer().getByTestId(`subtask-${a}`)).toContainText('已合入父任务')
  expect(await gitSync(app.env.repoPath, ['branch', '--list', (await taskOf(dropId))?.branch as string])).not.toBe('')
})

test('详情里可以切换是否尝试性', async () => {
  const page = app.window
  await page.keyboard.press('Escape')
  const main = await create('整理日志', { tentative: true })
  await row(main).click()
  const box = drawer().getByTestId('task-parent-tentative')
  await expect(box).toBeChecked()
  await box.click()
  await expect.poll(async () => (await taskOf(main))?.main?.tentative).toBe(false)
  await expect(row(main).getByTestId('task-tentative')).toHaveCount(0)
})

test('同步主工作分支：在父任务目录里做，写明是哪个父任务，能看到输出', async () => {
  test.setTimeout(300_000)
  const page = app.window
  await page.keyboard.press('Escape')
  const main = await create('换一套日志', { tentative: false })
  await finishSubtask(await create('日志模块', { parent: main }), main, 'log.txt')
  await advanceMain('main-2.txt')
  hold(`parent-${main}`)
  await create('接上日志', { parent: main })
  await expect(mergeLine()).toHaveText(`正在把主工作分支同步到父任务 ${main} · 检查 1/1`, { timeout: 90_000 })
  await mergeLine().click()
  await expect(page.getByTestId('app-merge-log')).toContainText(`hold-$(basename`)
  await shoot('661-sync')
  release(`parent-${main}`)
  await expect(mergeLine()).toHaveText('空闲', { timeout: 60_000 })

  // 合回和放弃的父任务，目录都删了
  const root = await page.evaluate((slug) => window.flagship.defaultWorktreeRoot(slug), SLUG)
  expect(existsSync(join(root, `parent-${main}`))).toBe(true)
  for (const id of [landId, dropId]) await expect.poll(() => existsSync(join(root, `parent-${id}`)), { timeout: 60_000 }).toBe(false)
})
