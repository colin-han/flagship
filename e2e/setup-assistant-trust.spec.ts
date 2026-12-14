import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 建项目助手：仓库未被 Claude Code 信任时，聊天里出现「信任」系统卡片（TK-490）。
 * 点「去信任」在卡片内展开与预检面板相同的内嵌终端（stub claude 模拟信任提示：输入 1 接受并写临时 HOME 的 ~/.claude.json，其他输入拒绝并退出）；
 * 结束后重新检查：拒绝时卡片保留可再点，接受后变「已信任 ✓」，「创建项目」按钮不再因信任被禁用。
 */

let app: AppInstance
let repo: string

const git = (cwd: string, args: string[]): void => {
  execFileSync('git', args, { cwd, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' } })
}

test.beforeAll(async () => {
  app = await launchApp()
  // 一个没有被信任的新仓库（launchApp 只信任了默认仓库）
  repo = join(app.env.root, 'untrusted-repo')
  await mkdir(repo, { recursive: true })
  git(repo, ['init', '-b', 'main'])
  await writeFile(join(repo, 'README.md'), '# 未信任的仓库\n')
  git(repo, ['add', 'README.md'])
  git(repo, ['commit', '-m', 'init'])
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('未信任的仓库：聊天里出现信任卡片，去信任后变已信任，创建按钮不再被信任拦住', async () => {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await page.getByTestId('setup-repo-input').fill(repo)
  await page.getByTestId('setup-start').click()
  await expect(page.getByTestId('setup-assistant')).toHaveAttribute('data-setup-id', /^setup-/)

  const card = page.getByTestId('setup-trust-card')
  await expect(card).toHaveAttribute('data-state', 'needed', { timeout: 30_000 })
  await expect(card).toContainText('这个仓库还没有被 Claude Code 信任，确认后才能创建项目')
  const create = page.getByTestId('setup-create')
  await expect(create).toBeDisabled()
  await expect(create).toHaveAttribute('title', /信任/)
  await page.screenshot({ path: screenshotPath('490-setup-trust-card'), fullPage: true })

  // 去信任：卡片内展开内嵌终端，先拒绝一次（卡片保留、可再点），再接受
  const answer = async (a: string): Promise<void> => {
    await card.getByTestId('setup-trust-start').click()
    const term = card.getByTestId('trust-terminal')
    await expect(term).toContainText('Do you trust the files in this folder?', { timeout: 20_000 })
    if (a === '1') await page.screenshot({ path: screenshotPath('490-setup-trust-terminal'), fullPage: true })
    const input = term.locator('textarea.xterm-helper-textarea')
    await input.pressSequentially(a)
    await input.press('Enter')
  }
  await answer('2')
  await expect(card.getByTestId('trust-terminal')).toHaveCount(0, { timeout: 20_000 })
  await expect(card).toHaveAttribute('data-state', 'needed')
  await expect(card.getByTestId('setup-trust-message')).toContainText('没有完成信任')
  await expect(create).toBeDisabled()

  await answer('1')
  await expect(card).toHaveAttribute('data-state', 'ok', { timeout: 20_000 })
  await expect(card).toContainText('已信任 ✓')
  await expect(card.getByTestId('trust-terminal')).toHaveCount(0)
  await expect(create).not.toHaveAttribute('title', /信任/)
  await expect(page.getByTestId('setup-preview')).not.toContainText('还没有被 Claude Code 信任')
  await page.screenshot({ path: screenshotPath('490-setup-trust-ok'), fullPage: true })
})
