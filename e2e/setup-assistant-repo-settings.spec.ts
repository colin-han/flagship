import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 建项目助手的预填（D-6 / TK-23）：仓库里已有该主工作分支的设置文件时，助手确认主工作分支后，
 * 文件里的项目设置成为预览草案的初始值，右侧预览标明哪些字段来自仓库文件；创建的项目用的是草案最终的值。
 * claude 是 stub（e2e/helpers/stubChat.mjs）：开场时照常经 setup_settings 写「Chat Demo / main」，
 * 写完主工作分支 app 就读仓库里的 .flagship/settings-main.json 并覆盖草案——所以预览里是文件里的设置。
 */

let app: AppInstance

const SESSIONS = [
  { role: 'triage', model: 'haiku', modelProvider: 'claude-official', cwd: 'repo' },
  { role: 'architect', model: 'opus', modelProvider: 'claude-official', cwd: 'worktree', profileSlot: 'plan' },
  { role: 'worker-1', model: 'opus', modelProvider: 'claude-official', cwd: 'worktree', tier: 'H', profileSlot: 'worker-high' },
  { role: 'worker-2', model: 'sonnet', modelProvider: 'claude-official', cwd: 'worktree', tier: 'M', profileSlot: 'worker-middle' },
  { role: 'reviewer', model: 'sonnet', modelProvider: 'claude-official', cwd: 'integration', profileSlot: 'reviewer' },
  { role: 'task-manager', model: 'haiku', modelProvider: 'claude-official', cwd: 'repo' },
  // 保存设置的项目比默认团队多一个 worker：创建时照文件里的会话列表来
  { role: 'worker-9', model: 'opus', modelProvider: 'claude-official', cwd: 'worktree', tier: 'H', profileSlot: 'worker-high', displayName: 'W-H-9' }
]

test.beforeAll(async () => {
  app = await launchApp({
    beforeLaunch: async (env) => {
      // 临时 HOME 没有 git 身份：提交设置文件需要
      writeFileSync(join(env.home, '.gitconfig'), '[user]\n\tname = e2e\n\temail = e2e@example.invalid\n')
      mkdirSync(join(env.repoPath, '.flagship'), { recursive: true })
      writeFileSync(
        join(env.repoPath, '.flagship', 'settings-main.json'),
        `${JSON.stringify(
          {
            version: 1,
            savedAt: '2026-12-03T10:02:00.000Z',
            settings: {
              name: 'Repo Demo',
              goal: '仓库文件里的项目目标',
              worktreeSetup: { command: './scripts/bootstrap.sh' },
              artifactDir: 'docs/artifacts',
              extraPrompts: { common: '全局附加提示词' },
              autoHibernate: { idleMin: 30 },
              modelProfile: 'Claude Official',
              sessions: SESSIONS
            }
          },
          null,
          2
        )}\n`
      )
      const git = (...args: string[]): string => execFileSync('git', args, { cwd: env.repoPath, encoding: 'utf8' })
      git('add', '.flagship')
      git('commit', '-q', '-m', 'settings')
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

test('建项目助手：主工作分支确认后按仓库里的设置文件预填预览并标明来源；创建的项目用草案最终的值', async () => {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  const assistant = page.getByTestId('setup-assistant')
  await expect(assistant).toBeVisible()
  await page.getByTestId('setup-repo-input').fill(app.env.repoPath)
  await page.getByTestId('setup-start').click()

  // 助手（stub）回复里说的是它自己拟的「Chat Demo」，预览里却是仓库文件里的设置
  const replies = page.getByTestId('setup-msg-assistant')
  await expect(replies.first()).toContainText('已在右侧预览里拟好')
  const preview = page.getByTestId('setup-preview')
  await expect(page.getByTestId('setup-name')).toHaveValue('Repo Demo')
  await expect(page.getByTestId('setup-main-branch')).toHaveValue('main')
  await expect(page.getByTestId('setup-goal')).toHaveValue('仓库文件里的项目目标')

  // 来源提示；仍与文件一致的字段旁标「仓库文件」（主工作分支不是来自文件，不标）
  const note = preview.getByTestId('setup-repo-prefill')
  await expect(note).toBeVisible()
  await expect(note).toContainText('已从仓库的 .flagship/settings-main.json 读取项目设置（保存于')
  const tagOf = (label: string) => preview.locator('label, .field, .setup-extra-row', { hasText: label }).first().getByTestId('setup-from-repo')
  await expect(tagOf('项目名称')).toBeVisible()
  await expect(tagOf('项目目标')).toBeVisible()
  await expect(tagOf('worktree 初始化命令')).toBeVisible()
  await expect(preview.locator('label', { hasText: '主工作分支' }).getByTestId('setup-from-repo')).toHaveCount(0)

  // 高级选项自动展开：表单式新建里没有的那些设置（Artifact 目录 / 附加提示词 / 自动休眠 / 会话列表）以只读摘要显示
  const extra = preview.getByTestId('setup-extra-settings')
  await expect(extra).toBeVisible()
  await expect(extra).toContainText('docs/artifacts')
  await expect(extra).toContainText('common') // 只列出附加提示词的键
  await expect(extra).toContainText('开启，空闲 30 分钟')
  await expect(extra).toContainText('会话（7）')
  await expect(extra).toContainText('worker-9（H） · opus · claude-official · worktree')
  await expect(preview.getByTestId('setup-from-repo')).toHaveCount(8) // 名称、目标、初始化命令、Artifact 目录、附加提示词、自动休眠、模型 Profile、会话列表
  await page.screenshot({ path: screenshotPath('506-setup-assistant-repo-prefill'), fullPage: true })

  // 用户在预览里改了目标：这一项不再标「仓库文件」，其余不变
  await page.getByTestId('setup-goal').fill('我改过的目标')
  await page.getByTestId('setup-goal').blur()
  await expect(page.getByTestId('setup-goal')).toHaveValue('我改过的目标')
  await expect(preview.getByTestId('setup-from-repo')).toHaveCount(7)
  await expect(tagOf('项目目标')).toHaveCount(0)
  await expect(tagOf('项目名称')).toBeVisible()

  // 创建：用草案最终的值
  await expect(page.getByTestId('setup-create')).toBeEnabled()
  await page.getByTestId('setup-create').click()
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
  await expect(page.locator('[data-testid="project-switch"]')).toContainText('Repo Demo')
  const cfg = JSON.parse(readFileSync(join(app.env.dataDir, 'projects', 'repo-demo', 'project.json'), 'utf8')) as Record<string, unknown>
  expect(cfg).toMatchObject({
    name: 'Repo Demo',
    goal: '我改过的目标',
    mainBranch: 'main',
    worktreeSetup: { command: './scripts/bootstrap.sh' },
    artifactDir: 'docs/artifacts',
    extraPrompts: { common: '全局附加提示词' },
    autoHibernate: { idleMin: 30 },
    modelProfile: 'Claude Official'
  })
  const sessions = cfg.sessions as Array<{ role: string; tier?: string; profileSlot?: string; displayName?: string }>
  expect(sessions.map((s) => s.role)).toEqual(SESSIONS.map((s) => s.role))
  expect(sessions.find((s) => s.role === 'worker-9')).toMatchObject({ tier: 'H', profileSlot: 'worker-high', displayName: 'W-H-9' })
  await page.screenshot({ path: screenshotPath('507-setup-assistant-repo-prefill-created'), fullPage: true })
})
