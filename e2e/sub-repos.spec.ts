import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, ensureManualNewProjectForm, launchApp, type AppInstance } from './helpers/app'
import { architectCall, sessionCall } from './helpers/archive'
import { screenshotPath } from './helpers/env'
import { gitSync } from './helpers/git'

/** 多仓库项目（docs/requirements/multi-repo.md）：自动带上子仓库，由 app 把改过的仓库一起检查、一起合入，任务详情列出各仓库是否已合入。 */

let app: AppInstance
const MAIN = 'trunk'
const SLUG = 'multi'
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

const taskOf = (id: string) => app.window.evaluate(async (t) => (await window.flagship.listTasks()).find((x) => x.id === t), id)
async function commit(dir: string, file: string): Promise<void> {
  await writeFile(join(dir, file), `${file}\n`)
  await gitSync(dir, ['add', file])
  await gitSync(dir, [...IDENT, 'commit', '-q', '-m', file])
}

test('自动带上子仓库、检查远端、手工添加与重新扫描；app 合并改了子仓库的任务，缺检查命令时等着，设好后自动继续', async () => {
  test.setTimeout(300_000)
  const page = app.window
  const repo = app.env.repoPath
  await appendFile(join(repo, '.git', 'info', 'exclude'), 'libs/\ndeep/\n')
  const make = async (dir: string, branch: string): Promise<string> => {
    await mkdir(dir, { recursive: true })
    await gitSync(dir, ['init', '-q', '-b', branch])
    await commit(dir, 'a.txt')
    return dir
  }
  // libs/web 本地没有工作分支、远端有；libs/api 的远端连不上；deep/a/lib 太深，自动找不到
  const up = await make(join(repo, '..', 'web-remote'), MAIN)
  const web = await make(join(repo, 'libs', 'web'), 'other')
  // app 合并时在这里提交
  await gitSync(web, ['config', 'user.name', 'Test'])
  await gitSync(web, ['config', 'user.email', 'test@example.invalid'])
  await gitSync(web, ['remote', 'add', 'origin', up])
  const api = await make(join(repo, 'libs', 'api'), MAIN)
  await gitSync(api, ['remote', 'add', 'origin', join(repo, '..', 'no-such-remote')])
  await make(join(repo, 'deep', 'a', 'lib'), MAIN)

  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).or(page.locator('.sidebar-footer button', { hasText: '新项目' })).first().click()
  await ensureManualNewProjectForm(page)
  await page.locator('input[placeholder="例如 Flagship"]').fill('Multi')
  await page.getByTestId('new-project-repo').fill(repo)
  await page.locator('label', { hasText: '主工作分支' }).locator('input').fill(MAIN)
  const panel = page.getByTestId('repo-branches')
  const rowOf = (path: string) => panel.locator(`[data-testid="repo-branch-row"][data-path="${path}"]`)
  await expect(rowOf('.')).toContainText(`没有远端，用本地的 ${MAIN}`, { timeout: 30_000 })
  await expect(rowOf('libs/web')).toContainText(`origin 上已有 ${MAIN}`)
  await expect(rowOf('libs/api')).toContainText('连不上远端 origin')
  expect(await gitSync(web, ['branch', '--list', MAIN])).toBe('') // 只说明会怎么做，还没建
  await rowOf('libs/api').getByRole('button', { name: '按上次拉取的结果继续' }).click()
  await expect(rowOf('libs/api')).toContainText('按上次拉取的结果；')
  await panel.getByTestId('sub-repo-add').click()
  await panel.getByLabel('子仓库目录').fill('deep/a')
  await panel.getByRole('button', { name: '添加', exact: true }).click()
  await expect(panel.getByRole('alert')).toContainText('不是独立的 git 仓库')
  await panel.getByLabel('子仓库目录').fill('deep/a/lib')
  await panel.getByRole('button', { name: '添加', exact: true }).click()
  await expect(rowOf('deep/a/lib')).toContainText('没有远端')
  await panel.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('sub-repos-new-project'), animations: 'disabled' })
  await page.getByTestId('new-check-merge').uncheck()
  await page.locator('form.new-project button[type="submit"]').click()
  await expect(page.locator('form.new-project')).toHaveCount(0, { timeout: 60_000 })

  const form = page.locator('form.project-settings')
  const openSubRepos = async (): Promise<void> => {
    await page.getByRole('button', { name: '项目菜单' }).click()
    await page.getByText('项目设置', { exact: true }).click()
    await form.getByTestId('project-nav-merge').click()
  }
  await openSubRepos()
  const editor = form.getByTestId('sub-repos-editor')
  const setting = (path: string) => editor.locator(`[data-testid="sub-repo-row"][data-path="${path}"]`)
  await expect(setting('libs/web')).toContainText('和 origin 一样', { timeout: 30_000 })
  expect(await gitSync(web, ['rev-parse', MAIN])).toBe(await gitSync(up, ['rev-parse', MAIN]))
  await expect(setting('libs/web').getByRole('button', { name: '移除' })).toHaveCount(0)
  await expect(setting('deep/a/lib').getByRole('button', { name: '移除' })).toBeVisible()
  await expect(form.getByTestId('setting-app-merge')).toBeDisabled()
  await expect(form.getByTestId('setting-app-merge')).toBeChecked()

  // 手工添加的、目录已经不在：点「移除」先说明影响，不直接移出
  const lib = join(repo, 'deep', 'a', 'lib')
  await rename(lib, join(repo, '..', 'lib-moved'))
  await page.getByRole('button', { name: '返回' }).click()
  await openSubRepos()
  await expect(setting('deep/a/lib')).toContainText('仓库目录里已经没有它')
  await setting('deep/a/lib').getByRole('button', { name: '移除' }).click()
  await expect(editor.getByTestId('sub-repos-gone')).toContainText('deep/a/lib')
  await editor.getByTestId('sub-repos-gone').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('sub-repos-manual-gone'), animations: 'disabled' })
  await editor.getByTestId('sub-repos-gone').getByRole('button', { name: '先不动' }).click()
  await expect(setting('deep/a/lib')).toBeVisible()
  await rename(join(repo, '..', 'lib-moved'), lib)
  await expect(form.getByTestId('app-merge-forced')).toContainText('一律由 app 合并')
  await expect(form.getByTestId('app-merge-unchecked')).toContainText('主仓库、deep/a/lib、libs/api、libs/web')
  await form.getByTestId('setting-app-merge').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('sub-repos-app-merge'), animations: 'disabled' })

  // 检查命令还没保存时重新扫描：多了的加进来，少了的先说明再移出，没保存的修改还在
  await setting('libs/web').locator('summary').click()
  await setting('libs/web').getByLabel('libs/web 的检查命令').fill('make check')
  await make(join(repo, 'libs', 'extra'), MAIN)
  await rename(api, join(repo, '..', 'api-moved'))
  await editor.getByTestId('sub-repos-rescan').click()
  await expect(setting('libs/extra')).toBeVisible()
  const gone = editor.getByTestId('sub-repos-gone')
  await expect(gone).toContainText('libs/api')
  await expect(gone).toContainText('没有发现改过它、还没做完的任务')
  await gone.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('sub-repos-rescan'), animations: 'disabled' })
  await gone.getByRole('button', { name: '移出列表' }).click()
  await expect(setting('libs/api')).toHaveCount(0)
  await expect(setting('libs/web').getByLabel('libs/web 的检查命令')).toHaveValue('make check')
  await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect(form.locator('.settings-savebar')).toContainText('✓ 已保存')
  await setting('libs/web').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('sub-repos-settings'), animations: 'disabled' })
  const saved = JSON.parse(await readFile(join(app.env.dataDir, 'projects', SLUG, 'project.json'), 'utf8')) as { subRepos?: unknown }
  expect(saved.subRepos).toEqual([{ path: 'deep/a/lib', manual: true }, { path: 'libs/extra' }, { path: 'libs/web', checks: ['make check'] }])
  expect(await readFile(join(app.env.dataDir, 'projects', SLUG, 'prompts', 'reviewer.md'), 'utf8')).not.toContain('子仓库（项目设置）')
  await page.getByRole('button', { name: '返回' }).click()

  // 各会话目录里缺的自动补上，主入口说明（TK-706）
  const sessionWebs = async (): Promise<string[]> =>
    (await gitSync(web, ['worktree', 'list', '--porcelain'])).split('\n').filter((l) => l.startsWith('worktree ') && l.endsWith('/libs/web')).map((l) => l.slice('worktree '.length))
  await expect.poll(async () => (await sessionWebs()).length, { timeout: 60_000 }).toBeGreaterThan(1)

  // 会话目录里是独立克隆的：列出来，确认后换成 worktree，里面的提交不丢
  const cloned = (await sessionWebs()).find((d) => /worker[^/]*\/libs\/web$/.test(d)) as string
  await gitSync(web, ['worktree', 'remove', cloned])
  await gitSync(repo, ['clone', '-q', web, cloned])
  await gitSync(cloned, ['switch', '-q', '-c', 'task/old'])
  await commit(cloned, 'old.txt')
  const old = await gitSync(cloned, ['rev-parse', 'HEAD'])
  await openSubRepos()
  const clones = setting('libs/web').getByTestId('sub-repo-clones')
  await clones.getByRole('button', { name: '换成 worktree' }).click()
  await clones.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('sub-repos-clones'), animations: 'disabled' })
  await clones.getByRole('button', { name: '确认更换' }).click()
  // 正好在后台补建这个目录时会提示稍后再试：再点一次
  const later = editor.getByText('正在初始化或补建，稍后再试')
  await expect(async () => {
    if (await later.isVisible()) {
      await clones.getByRole('button', { name: '换成 worktree' }).click({ timeout: 1_000 })
      await clones.getByRole('button', { name: '确认更换' }).click({ timeout: 1_000 })
    }
    await expect(clones).toHaveCount(0, { timeout: 3_000 })
  }).toPass({ timeout: 30_000 })
  expect(await gitSync(web, ['rev-parse', 'task/old'])).toBe(old)
  expect(await sessionWebs()).toContain(cloned)
  await page.getByRole('button', { name: '返回' }).click()

  // 派单、接受任务
  const created = await architectCall(app, SLUG, 'task_create', { title: '改子仓库', body: '## 背景\n\n说明\n\n## 要做什么\n\n改动\n\n## 验收条件\n\n能用', priority: 'P1', level: 3 })
  const id = /TK-\d+/.exec(created)?.[0] as string
  await expect.poll(async () => `${(await taskOf(id))?.status} ${(await taskOf(id))?.assignee ?? ''}`, { timeout: 90_000 }).toMatch(/^in_progress .+/)
  const who = ((await taskOf(id))?.assignee as string).replace(/^.*?-(?=worker)/, '')
  const worker = (name: string, args: Record<string, unknown>): Promise<string> => sessionCall(app, SLUG, new RegExp(`(^|-)${who}\\.json$`), name, args)
  expect(await worker('task_claim', { id })).toContain(`起点 \`${MAIN}\``)
  const branch = (await taskOf(id))?.branch as string

  const roster = await gitSync(repo, ['worktree', 'list', '--porcelain'])
  const root = roster.split('\n').find((l) => l.startsWith('worktree ') && l.endsWith(`/${who}`))?.slice('worktree '.length) as string
  const mine = join(root, 'libs', 'web')
  // worker 目录里的子仓库又没了：请求合并时仍然拒绝，不临时补
  await expect.poll(async () => (await sessionWebs()).some((d) => d.endsWith(`/${who}/libs/web`))).toBe(true)
  await gitSync(web, ['worktree', 'remove', mine])
  await expect(worker('merge_request', { taskId: id })).rejects.toThrow('目录不存在')
  await gitSync(web, ['worktree', 'add', '-q', '-b', branch, mine, MAIN])
  await writeFile(join(mine, 'b.txt'), 'b\n')
  await expect(worker('merge_request', { taskId: id })).rejects.toThrow('没提交')
  await commit(mine, 'b.txt')
  expect(await worker('merge_request', { taskId: id })).toContain('子仓库改动：libs/web')

  // libs/web 的检查命令是 make check，仓库里没有：打回，工作分支不动
  const list = page.getByTestId('task-sub-repos')
  await expect.poll(async () => (await taskOf(id))?.status, { timeout: 60_000 }).toBe('rejected')
  await page.getByTestId(`task-row-${id}`).click()
  await expect(list).toContainText('未合入')
  await page.screenshot({ path: screenshotPath('sub-repos-task-rejected'), animations: 'disabled' })
  const before = await gitSync(web, ['rev-parse', MAIN])

  const setChecks = async (text: string): Promise<void> => {
    await openSubRepos()
    await setting('libs/web').locator('summary').click()
    await setting('libs/web').getByLabel('libs/web 的检查命令').fill(text)
    await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
    await expect(form.locator('.settings-savebar')).toContainText('✓ 已保存')
    await page.getByRole('button', { name: '返回' }).click()
  }
  await setChecks('')
  await worker('task_update', { id, status: 'in_progress', note: '处理打回' })
  await worker('merge_request', { taskId: id })
  await page.getByTestId('app-merge-row').click()
  await expect(page.getByTestId(`app-merge-wait-${id}`)).toContainText('子仓库 libs/web 还没设置检查命令', { timeout: 60_000 })
  await page.screenshot({ path: screenshotPath('sub-repos-merge-wait'), animations: 'disabled' })
  expect([(await taskOf(id))?.status, await gitSync(web, ['rev-parse', MAIN])]).toEqual(['review', before])

  // 打开「合入后推送工作分支」：libs/web 的远端连不上，都不推；恢复后重试
  await openSubRepos()
  await expect(form.getByTestId('setting-push-after-merge')).not.toBeChecked()
  await form.getByTestId('setting-push-after-merge').check()
  await form.getByTestId('setting-push-after-merge').scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('push-setting'), animations: 'disabled' })
  await form.locator('.settings-savebar').getByRole('button', { name: '保存' }).click()
  await expect(form.locator('.settings-savebar')).toContainText('✓ 已保存')
  await page.getByRole('button', { name: '返回' }).click()
  await gitSync(up, ['switch', '-q', '-c', 'elsewhere'])
  const remoteBefore = await gitSync(up, ['rev-parse', MAIN])
  await rename(up, `${up}-gone`)

  await setChecks('test -f b.txt')
  await expect.poll(async () => (await taskOf(id))?.status, { timeout: 60_000 }).toBe('merged')
  expect(await gitSync(web, ['show', `${MAIN}:b.txt`])).toBe('b.txt')
  await page.getByTestId('done-group').getByText('已完成', { exact: true }).click()
  await page.getByTestId(`task-row-${id}`).click()
  await expect(list).toContainText('已合入')
  await page.screenshot({ path: screenshotPath('sub-repos-task-merged'), animations: 'disabled' })

  await openSubRepos()
  const status = page.getByTestId('branch-push-status')
  await expect(status).toContainText('连不上远端 origin', { timeout: 60_000 })
  await status.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('push-failed'), animations: 'disabled' })
  await rename(`${up}-gone`, up)
  expect(await gitSync(up, ['rev-parse', MAIN])).toBe(remoteBefore)
  await page.getByTestId('branch-push-retry').click()
  await expect(status).toContainText('子仓库 libs/web已推送', { timeout: 60_000 })
  await expect(status).toContainText('主仓库跳过：没有远端')
  await page.screenshot({ path: screenshotPath('push-done'), animations: 'disabled' })
  expect(await gitSync(up, ['rev-parse', MAIN])).toBe(await gitSync(web, ['rev-parse', MAIN]))
  await expect(status).toContainText('有 3 个仓库跳过，没有推送')
  // 「合并」页面同样写明跳过了谁
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByTestId('app-merge-row').click()
  await expect(status).toContainText('子仓库 deep/a/lib跳过：没有远端')
  await status.scrollIntoViewIfNeeded()
  await page.screenshot({ path: screenshotPath('push-skipped-merge-page'), animations: 'disabled' })
})
