import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, type AppInstance, ensureManualNewProjectForm } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 新建项目预检面板（TK-232）：一个"没有 develop、没有 CLAUDE.md、.gitignore 不完整、工作区不干净"的仓库，
 * 预检逐项列出 → ✗ 阻止创建 → 勾选补全后全部通过、可以创建；补全的 .gitignore / CLAUDE.md 自动提交（TK-403）。
 * 这个仓库的目录检出的是 main、主工作分支是 develop（两个目录不同的布局，本机看板 TK-50）：补全在主工作目录里进行、提交落在 develop 上，仓库目录不动。
 */

let app: AppInstance
let repo: string
const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()

test.beforeAll(async () => {
  app = await launchApp({
    // 临时 HOME 没有 git 身份：「初始化 git 仓库」要做初始提交，需要有身份（TK-402）
    beforeLaunch: async (env) => writeFileSync(join(env.home, '.gitconfig'), '[user]\n\tname = e2e\n\temail = e2e@example.com\n')
  })
  repo = join(app.env.root, 'messy-repo')
  mkdirSync(repo, { recursive: true })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@example.com')
  git('config', 'user.name', 'e2e')
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n')
  git('add', '.gitignore')
  git('commit', '-q', '-m', 'init')
  writeFileSync(join(repo, 'dirty.txt'), 'uncommitted\n')
  // 本用例不验证 Claude Code 信任（见 existing-repo-onboarding.spec）：预先标记为已信任
  const claudeJson = join(app.env.home, '.claude.json')
  const cfg = JSON.parse(readFileSync(claudeJson, 'utf8')) as { projects?: Record<string, unknown> }
  cfg.projects = { ...cfg.projects, [realpathSync(repo)]: { hasTrustDialogAccepted: true } }
  writeFileSync(claudeJson, JSON.stringify(cfg))
})

// Playwright 要求 afterEach 第一个参数必须是对象解构（与其他 spec 一致）
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('预检列出三项问题并阻止创建；一键补全后通过，补全的文件自动提交在主工作分支上、仓库目录不动', async () => {
  const { window: page } = app
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await ensureManualNewProjectForm(page)
  await page.locator('input[placeholder="例如 Flagship"]').fill('Messy')
  await page.locator('input[placeholder="~/projects/demo"]').fill(repo)
  await page.locator('label', { hasText: '主工作分支' }).locator('input').fill('develop')

  const panel = page.locator('[data-testid="preflight"]')
  await expect(panel).toContainText('主工作分支 develop 不存在', { timeout: 20_000 })
  await expect(panel).toContainText('.gitignore 缺少 .env.local')
  await expect(panel).toContainText('根目录没有 CLAUDE.md')
  await expect(panel).toContainText('工作区不干净')
  await expect(page.getByRole('button', { name: '创建项目' })).toBeDisabled()
  await expect(page.locator('form.new-project')).toContainText('预检未通过')
  await page.screenshot({ path: screenshotPath('30-preflight-problems'), fullPage: true })

  const head = git('rev-parse', 'HEAD')
  await panel.getByRole('button', { name: '应用所选补全' }).click()
  await expect(panel).toContainText('主工作分支 develop 存在', { timeout: 20_000 })
  await expect(panel).toContainText('.gitignore 已覆盖')
  await expect(panel).toContainText('根目录有 CLAUDE.md')
  // 工作区不干净只是警告：不阻止创建
  await expect(panel.locator('.preflight-item.error')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '创建项目' })).toBeEnabled()
  await page.screenshot({ path: screenshotPath('31-preflight-fixed'), fullPage: true })

  // 补全的两个文件自动提交（只提交这两个），落在主工作分支 develop 上：develop = main + 一次提交（本机看板 TK-50）
  await expect(panel).toContainText('在主工作分支 develop 上')
  expect(git('rev-list', '--count', `${head}..develop`)).toBe('1')
  expect(git('show', '--name-only', '--format=', 'develop')).toBe('.gitignore\nCLAUDE.md')
  // 仓库目录检出的是 main（不是主工作分支）：不动它——还在 main 上、HEAD 没动，补全的文件没有写到这里，其他未提交的文件原样保留
  expect(git('symbolic-ref', '--short', 'HEAD')).toBe('main')
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(git('status', '--porcelain')).toBe('?? dirty.txt')
  expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe('node_modules\n')
  expect(existsSync(join(repo, 'CLAUDE.md'))).toBe(false)
  // 补全在主工作目录（develop 的 worktree，由 app 创建）里进行：文件在那里，已提交，工作区干净
  const worktreeRoot: string = await page.evaluate(() => (globalThis as unknown as { flagship: { defaultWorktreeRoot(slug: string): string } }).flagship.defaultWorktreeRoot('messy'))
  const integration = join(worktreeRoot, 'integration')
  const gi = (...args: string[]): string => execFileSync('git', args, { cwd: integration, encoding: 'utf8' }).trim()
  expect(gi('branch', '--show-current')).toBe('develop')
  expect(gi('status', '--porcelain')).toBe('')
  expect(readFileSync(join(integration, '.gitignore'), 'utf8')).toContain('.env.local')
  expect(existsSync(join(integration, 'CLAUDE.md'))).toBe(true)
  // 补全之后创建项目的完整流程见 existing-repo-onboarding.spec.ts
})

test('目录不是 git 仓库：只点一次「初始化 git 仓库」，.gitignore / CLAUDE.md / 分支一并补全并提交，预检全部通过，可以创建项目（TK-402 / TK-403）', async () => {
  const { window: page } = app
  const plain = join(app.env.root, 'plain-dir')
  mkdirSync(plain, { recursive: true })
  writeFileSync(join(plain, 'existing.txt'), 'mine\n')
  const claudeJson = join(app.env.home, '.claude.json')
  const cfg = JSON.parse(readFileSync(claudeJson, 'utf8')) as { projects?: Record<string, unknown> }
  cfg.projects = { ...cfg.projects, [realpathSync(plain)]: { hasTrustDialogAccepted: true } }
  writeFileSync(claudeJson, JSON.stringify(cfg))

  await page.locator('input[placeholder="~/projects/demo"]').fill(plain)
  await page.locator('label', { hasText: '主工作分支' }).locator('input').fill('develop')
  const panel = page.locator('[data-testid="preflight"]')
  await expect(panel).toContainText('不是 git 仓库', { timeout: 20_000 })
  await expect(panel).toContainText('初始化 git 仓库')
  await expect(panel).toContainText('随后一并补全') // 提示会顺带补全 .gitignore / CLAUDE.md / 分支
  await expect(page.getByRole('button', { name: '创建项目' })).toBeDisabled()
  await page.screenshot({ path: screenshotPath('32-preflight-not-repo'), fullPage: true })

  await panel.getByRole('button', { name: '应用所选补全' }).click()
  await expect(panel).toContainText('git 仓库', { timeout: 20_000 })
  await expect(panel).toContainText('主工作分支 develop 存在', { timeout: 20_000 })
  // 一次点完：.gitignore / CLAUDE.md 已补全，预检里没有错误也没有待修复的项
  await expect(panel).toContainText('.gitignore 已覆盖')
  await expect(panel).toContainText('根目录有 CLAUDE.md')
  await expect(panel.locator('.preflight-item.error')).toHaveCount(0)
  // 只剩「工作区不干净」这一条警告（目录里原有的 existing.txt 不会被提交）
  await expect(panel.locator('.preflight-item.warn')).toHaveCount(1)
  await expect(panel.locator('.preflight-item.warn')).toContainText('工作区不干净')
  await expect(panel.getByRole('button', { name: '应用所选补全' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '创建项目' })).toBeEnabled()
  await page.screenshot({ path: screenshotPath('33-preflight-repo-initialized'), fullPage: true })

  const g = (...args: string[]): string => execFileSync('git', args, { cwd: plain, encoding: 'utf8' }).trim()
  expect(g('symbolic-ref', '--short', 'HEAD')).toBe('develop')
  expect(g('rev-list', '--count', 'HEAD')).toBe('2') // 空的初始提交 + 补全提交
  expect(g('ls-tree', '-r', 'HEAD~1')).toBe('')
  expect(g('ls-tree', '-r', '--name-only', 'HEAD')).toBe('.gitignore\nCLAUDE.md')
  expect(g('status', '--porcelain')).toBe('?? existing.txt') // 已有文件不提交
})
