import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 新建项目预检面板（TK-232）：一个"没有 develop、没有 CLAUDE.md、.gitignore 不完整、工作区不干净"的仓库，
 * 预检逐项列出 → ✗ 阻止创建 → 勾选补全后全部通过、可以创建；补全不提交。
 */

let app: AppInstance
let repo: string
const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()

test.beforeAll(async () => {
  app = await launchApp()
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

test('预检列出三项问题并阻止创建；一键补全后通过且不提交', async () => {
  const { window: page } = app
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await page.locator('input[placeholder="例如 Flagship"]').fill('Messy')
  await page.locator('input[placeholder="/path/to/repo"]').fill(repo)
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

  // 补全只改文件 / 建分支：HEAD 不变，develop 指向原 HEAD，没有新提交
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(git('rev-parse', 'develop')).toBe(head)
  expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toContain('.env.local')
  expect(existsSync(join(repo, 'CLAUDE.md'))).toBe(true)
})
