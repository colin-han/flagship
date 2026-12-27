import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, ensureManualNewProjectForm, launchApp, openNewProjectAdvanced, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 新建项目表单的预填（D-6 / TK-23）：仓库里已有该主工作分支的设置文件 `.flagship/settings-<主工作分支>.json` 时，
 * 表单用它预填并在顶部标明来源（可一键清除）；创建用的是用户修改后的值。
 * 仓库检出在别的分支时走 git show 读；没有文件时表单与提示都和没有这个功能时一样；文件坏了给警告但照样能创建。
 */

let app: AppInstance
/** 临时目录里的三个测试仓库 */
let withFile: string // main 分支上有合法的设置文件
let otherBranch: string // 检出在 feature，develop 分支上有设置文件
let broken: string // main 分支上的设置文件是坏的
const SAVED_AT = '2026-12-03T10:02:00.000Z'

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

/** 与界面相同的本地时间格式（来源提示里的保存时间） */
const localTime = (iso: string): string => {
  const d = new Date(iso)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const SESSIONS = [
  { role: 'triage', model: 'haiku', modelProvider: 'claude-official', cwd: 'repo' },
  { role: 'architect', model: 'opus', modelProvider: 'claude-official', cwd: 'worktree', profileSlot: 'plan' },
  { role: 'reviewer', model: 'sonnet', modelProvider: 'claude-official', cwd: 'integration' },
  { role: 'task-manager', model: 'haiku', modelProvider: 'claude-official', cwd: 'repo' }
]
const settingsFile = (name: string): string =>
  `${JSON.stringify(
    {
      version: 1,
      savedAt: SAVED_AT,
      settings: {
        name,
        goal: '仓库文件里的项目目标',
        releaseBranch: 'release',
        worktreeSetup: { command: './scripts/bootstrap.sh' },
        mergeChecks: { commands: ['yarn lint'] },
        modelProfile: 'Fast',
        sessions: SESSIONS
      }
    },
    null,
    2
  )}\n`

test.beforeAll(async () => {
  app = await launchApp({
    beforeLaunch: async (env) => {
      // 临时 HOME 没有 git 身份：提交设置文件需要
      writeFileSync(join(env.home, '.gitconfig'), '[user]\n\tname = e2e\n\temail = e2e@example.invalid\n')
      const makeRepo = (dir: string, init: (repo: string) => void): string => {
        mkdirSync(dir, { recursive: true })
        git(dir, 'init', '-q', '-b', 'main')
        mkdirSync(join(dir, 'scripts'), { recursive: true })
        writeFileSync(join(dir, 'scripts', 'bootstrap.sh'), '#!/bin/bash\necho bootstrap\n')
        writeFileSync(join(dir, 'README.md'), '# demo\n')
        git(dir, 'add', '.')
        git(dir, 'commit', '-q', '-m', 'init')
        init(dir)
        return realpathSync(dir)
      }
      withFile = makeRepo(join(env.root, 'with-file'), (repo) => {
        mkdirSync(join(repo, '.flagship'), { recursive: true })
        writeFileSync(join(repo, '.flagship', 'settings-main.json'), settingsFile('Repo Demo'))
        git(repo, 'add', '.flagship')
        git(repo, 'commit', '-q', '-m', 'settings')
        git(repo, 'branch', '-q', 'release')
      })
      otherBranch = makeRepo(join(env.root, 'other-branch'), (repo) => {
        // 设置文件只在 develop 分支上；工作区检出在 feature（develop 的上一个提交，没有这个文件）
        git(repo, 'switch', '-q', '-c', 'develop')
        mkdirSync(join(repo, '.flagship'), { recursive: true })
        writeFileSync(join(repo, '.flagship', 'settings-develop.json'), settingsFile('Develop Demo'))
        git(repo, 'add', '.flagship')
        git(repo, 'commit', '-q', '-m', 'settings on develop')
        git(repo, 'switch', '-q', '-c', 'feature', 'develop~1')
      })
      broken = makeRepo(join(env.root, 'broken'), (repo) => {
        mkdirSync(join(repo, '.flagship'), { recursive: true })
        writeFileSync(join(repo, '.flagship', 'settings-main.json'), '{"version":1,"savedAt":"2026-12-03T10:02:00.000Z","settings":{"name":')
        git(repo, 'add', '.flagship')
        git(repo, 'commit', '-q', '-m', 'broken settings')
      })
      // 三个仓库都预先标记为已被 Claude Code 信任；再放一个第二个模型 Profile（Fast），用来确认文件里的 Profile 被采用
      const claudeJson = join(env.home, '.claude.json')
      const cfg = JSON.parse(readFileSync(claudeJson, 'utf8')) as { projects?: Record<string, unknown> }
      cfg.projects = { ...cfg.projects, ...Object.fromEntries([withFile, otherBranch, broken].map((p) => [p, { hasTrustDialogAccepted: true }])) }
      writeFileSync(claudeJson, JSON.stringify(cfg))
      const settingsJson = join(env.dataDir, 'settings.json')
      const settings = JSON.parse(readFileSync(settingsJson, 'utf8')) as { modelProfiles: Record<string, unknown> }
      settings.modelProfiles.Fast = settings.modelProfiles['Claude Official']
      writeFileSync(settingsJson, JSON.stringify(settings))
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

const projectOf = (slug: string): Record<string, unknown> => JSON.parse(readFileSync(join(app.env.dataDir, 'projects', slug, 'project.json'), 'utf8')) as Record<string, unknown>

test('有设置文件：表单被预填、顶部标明来源；修改后创建的项目用修改后的值', async () => {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await ensureManualNewProjectForm(page)
  const form = page.locator('form.new-project')

  // 仓库路径填好、主工作分支是默认的 main：停顿后读仓库里的 .flagship/settings-main.json
  await form.locator('input[placeholder="~/projects/demo"]').fill(withFile)
  const note = form.getByTestId('repo-prefill')
  await expect(note).toBeVisible()
  await expect(note).toContainText(`已从仓库的 .flagship/settings-main.json 读取项目设置（保存于 ${localTime(SAVED_AT)}）`)
  await expect(note).toContainText('已填：名称、项目目标、发布分支、worktree 初始化命令、合并前检查、模型 Profile')
  await expect(form.getByTestId('repo-prefill-warn')).toHaveCount(0)
  // 可移植字段来自文件；标识按名称自动生成
  await expect(form.locator('input[placeholder="例如 Flagship"]')).toHaveValue('Repo Demo')
  await expect(form.getByTestId('new-project-goal')).toHaveValue('仓库文件里的项目目标')
  await expect(form.locator('label', { hasText: '标识（slug）' }).locator('input')).toHaveValue('repo-demo')
  await page.screenshot({ path: screenshotPath('501-new-project-repo-prefill'), fullPage: true })
  // 高级选项里的字段同样预填
  await openNewProjectAdvanced(form)
  await expect(form.getByRole('combobox', { name: '发布分支' })).toHaveValue('release')
  await expect(form.getByTestId('new-project-model-profile')).toHaveValue('Fast')
  await expect(form.locator('input[placeholder="例如 ./scripts/bootstrap.sh"]')).toHaveValue('./scripts/bootstrap.sh')
  await form.getByTestId('new-project-merge-checks').locator('summary').click()
  await expect(form.getByTestId('merge-checks-commands')).toHaveValue('yarn lint')
  await page.screenshot({ path: screenshotPath('508-new-project-repo-prefill-advanced'), fullPage: true })

  // 用户仍然可以改：名称与目标改掉后创建
  await form.locator('input[placeholder="例如 Flagship"]').fill('Modified Demo')
  await form.getByTestId('new-project-goal').fill('改过的目标')
  await expect(form.getByRole('button', { name: '创建项目' })).toBeEnabled()
  await form.getByRole('button', { name: '创建项目' }).click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Modified Demo')

  // 创建用的是表单最终的值：改过的名称 / 目标是改后的，没改的字段来自仓库文件；会话仍是默认会话（表单里没有会话设置）
  const cfg = projectOf('modified-demo')
  expect(cfg).toMatchObject({
    name: 'Modified Demo',
    goal: '改过的目标',
    mainBranch: 'main',
    releaseBranch: 'release',
    worktreeSetup: { command: './scripts/bootstrap.sh' },
    mergeChecks: { commands: ['yarn lint'] },
    modelProfile: 'Fast'
  })
  expect((cfg.sessions as unknown[]).length).toBeGreaterThan(SESSIONS.length)
  await page.screenshot({ path: screenshotPath('502-new-project-repo-prefill-created'), fullPage: true })
})

test('「清除预填，恢复默认」：预填的字段回到预填前；换了主工作分支（没有文件）不预填，换回来重新预填', async () => {
  // 已有项目时「＋ 新项目」在新窗口打开表单（TK-299）
  const opened = app.electronApp.waitForEvent('window')
  await app.window.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const page = await opened
  await page.waitForLoadState('domcontentloaded')
  await ensureManualNewProjectForm(page)
  const form = page.locator('form.new-project')
  const name = form.locator('input[placeholder="例如 Flagship"]')
  const branch = form.locator('label', { hasText: '主工作分支' }).locator('input')

  // 先自己填了名称：清除预填后回到这个值
  await name.fill('My Own Name')
  await form.locator('input[placeholder="~/projects/demo"]').fill(withFile)
  await expect(form.getByTestId('repo-prefill')).toBeVisible()
  await expect(name).toHaveValue('Repo Demo')
  await form.getByTestId('repo-prefill-clear').click()
  await expect(form.getByTestId('repo-prefill')).toHaveCount(0)
  await expect(name).toHaveValue('My Own Name')
  await expect(form.getByTestId('new-project-goal')).toHaveValue('')
  await openNewProjectAdvanced(form)
  await expect(form.getByRole('combobox', { name: '发布分支' })).toHaveValue('')
  await page.screenshot({ path: screenshotPath('503-new-project-repo-prefill-cleared'), fullPage: true })

  // 清除之后，仓库与分支都没变就不再自动预填（预检面板会重新运行，也不该把它带回来）
  const panel = page.getByTestId('preflight')
  await expect(panel).toContainText('主工作分支 main 存在', { timeout: 20_000 })
  await expect(form.getByTestId('repo-prefill')).toHaveCount(0)
  await expect(name).toHaveValue('My Own Name')

  // 换成没有文件的分支：没有提示、字段不变；换回 main：重新预填
  await branch.fill('release')
  await expect(panel).toContainText('主工作分支 release 存在', { timeout: 20_000 })
  await expect(form.getByTestId('repo-prefill')).toHaveCount(0)
  await expect(name).toHaveValue('My Own Name')
  await branch.fill('main')
  await expect(form.getByTestId('repo-prefill')).toBeVisible()
  await expect(name).toHaveValue('Repo Demo')
})

test('没有设置文件：表单与提示都和平时一样；仓库检出在别的分支时照常预填（git show）；文件坏了给警告但照样能创建', async () => {
  const opened = app.electronApp.waitForEvent('window')
  await app.window.locator('.sidebar-footer button', { hasText: '新项目' }).click()
  const page = await opened
  await page.waitForLoadState('domcontentloaded')
  await ensureManualNewProjectForm(page)
  const form = page.locator('form.new-project')
  const repoInput = form.locator('input[placeholder="~/projects/demo"]')
  const name = form.locator('input[placeholder="例如 Flagship"]')
  const branch = form.locator('label', { hasText: '主工作分支' }).locator('input')
  const panel = page.getByTestId('preflight')

  // e2e 自带的测试仓库里没有设置文件：预检跑完也没有任何来源提示，自己填的名称不变、目标是空的
  // （预检面板要有名称才有默认 worktree 目录，所以先填名称）
  await name.fill('Plain Demo')
  await repoInput.fill(app.env.repoPath)
  await expect(panel).toContainText('主工作分支 main 存在', { timeout: 20_000 })
  await expect(form.getByTestId('repo-prefill')).toHaveCount(0)
  await expect(form.getByTestId('repo-prefill-warn')).toHaveCount(0)
  await expect(form.locator('.repo-prefill-note')).toHaveCount(0)
  await expect(name).toHaveValue('Plain Demo')
  await expect(form.getByTestId('new-project-goal')).toHaveValue('')
  await page.screenshot({ path: screenshotPath('509-new-project-repo-prefill-none'), fullPage: true })

  // 仓库检出在 feature：主工作分支填 develop，文件从 develop 分支读（git show）
  await repoInput.fill(otherBranch)
  await branch.fill('develop')
  await expect(form.getByTestId('repo-prefill')).toBeVisible()
  await expect(form.getByTestId('repo-prefill')).toContainText(`已从仓库的 .flagship/settings-develop.json 读取项目设置（保存于 ${localTime(SAVED_AT)}）`)
  await expect(name).toHaveValue('Develop Demo')
  expect(existsSync(join(otherBranch, '.flagship', 'settings-develop.json'))).toBe(false) // 工作区里没有这个文件
  await page.screenshot({ path: screenshotPath('504-new-project-repo-prefill-other-branch'), fullPage: true })

  // 文件坏了：一行警告说明原因，不预填，也不挡住创建
  await repoInput.fill(broken)
  await branch.fill('main')
  const warn = form.getByTestId('repo-prefill-warn')
  await expect(warn).toBeVisible()
  await expect(warn).toContainText('仓库的 .flagship/settings-main.json 没有用来预填（不影响创建）')
  await expect(form.getByTestId('repo-prefill')).toHaveCount(0)
  await expect(name).toHaveValue('Plain Demo') // 上一个仓库预填的名称被恢复成预填前的值
  await expect(form.getByTestId('new-project-goal')).toHaveValue('')
  await name.fill('Broken File Demo')
  await name.blur()
  await expect(form.getByRole('button', { name: '创建项目' })).toBeEnabled()
  await page.screenshot({ path: screenshotPath('505-new-project-repo-prefill-broken'), fullPage: true })
  await form.getByRole('button', { name: '创建项目' }).click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Broken File Demo')
  const cfg = projectOf('broken-file-demo')
  expect(cfg).toMatchObject({ name: 'Broken File Demo', goal: '', mainBranch: 'main' })
  for (const k of ['releaseBranch', 'worktreeSetup', 'mergeChecks']) expect(cfg[k]).toBeUndefined()
  expect(cfg.modelProfile).toBe('Claude Official') // 表单默认选中的 Profile，不是文件里的
})
