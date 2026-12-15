import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { attachFailureScreenshots, closeApp, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 建项目助手改全部设置与换仓库目录（TK-481）：助手（stub，经 MCP 真实调用 setup_settings）在对话里改发布分支 / worktree 目录 / 模型 Profile，
 * 预览区同步；把仓库换成 git worktree 被预检拒绝（不切换）；换到另一个临时主仓库后预览区路径更新、聊天里有切换提示、新进程在新目录；
 * 最后创建项目，项目配置里这些值都正确。
 */

let app: AppInstance
let second = ''
let worktree = ''

const git = (cwd: string, args: string[]): void => {
  execFileSync('git', ['-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', ...args], { cwd, stdio: 'ignore' })
}

test.beforeAll(async () => {
  app = await launchApp({
    // 再加一个模型 Profile，用来在对话里切换
    beforeLaunch: async (env) => {
      const file = join(env.dataDir, 'settings.json')
      const s = JSON.parse(await readFile(file, 'utf8')) as { modelProfiles: Record<string, unknown> }
      s.modelProfiles['Fast'] = s.modelProfiles['Claude Official']
      await writeFile(file, JSON.stringify(s))
    }
  })
  // 第二个主仓库（git init 建的，.git 是目录）与主仓库的一个 git worktree（.git 是文件，要被拒绝）
  second = join(app.env.root, 'second-repo')
  await mkdir(second, { recursive: true })
  git(second, ['init', '-b', 'main'])
  await writeFile(join(second, 'README.md'), '# 第二个仓库\n')
  git(second, ['add', 'README.md'])
  git(second, ['commit', '-m', 'init'])
  // 与主仓库一样标记为已被 Claude Code 信任（预检 / 创建项目只读检查 ~/.claude.json）
  const trustFile = join(app.env.home, '.claude.json')
  const trust = JSON.parse(await readFile(trustFile, 'utf8')) as { projects: Record<string, unknown> }
  trust.projects[await realpath(second)] = { hasTrustDialogAccepted: true }
  await writeFile(trustFile, JSON.stringify(trust))
  worktree = join(app.env.root, 'linked-wt')
  git(app.env.repoPath, ['worktree', 'add', '-b', 'e2e-wt', worktree])
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('建项目助手：对话里改全部设置、拒绝 worktree、换到另一个主仓库，创建后项目配置正确', async () => {
  const page = app.window
  await page.locator('.empty-state').getByRole('button', { name: '＋ 新项目' }).click()
  await page.getByTestId('setup-repo-input').fill(app.env.repoPath)
  await page.getByTestId('setup-start').click()
  const assistant = page.getByTestId('setup-assistant')
  await expect(assistant).toHaveAttribute('data-setup-id', /^setup-/)
  const replies = page.getByTestId('setup-msg-assistant')
  await expect(replies.first()).toContainText('已在右侧预览里拟好')
  await expect(page.getByTestId('setup-repo-path')).toHaveValue(app.env.repoPath)

  const input = page.getByTestId('setup-input')
  const say = async (text: string): Promise<void> => {
    const before = await replies.count()
    await input.fill(text)
    await input.press('Enter')
    await expect(replies).toHaveCount(before + 1, { timeout: 30_000 })
  }

  // 1. 在对话里改发布分支、worktree 目录、模型 Profile，预览区同步更新（高级区自动展开）
  const wtRoot = join(app.env.root, 'wt-custom')
  await say(`/tool setup_settings ${JSON.stringify({ releaseBranch: 'release', worktreeRoot: wtRoot, modelProfile: 'Fast', worktreeSetup: './boot.sh' })}`)
  await expect(replies.last()).toContainText('已更新预览')
  const advanced = page.getByTestId('setup-advanced')
  await expect(advanced).toHaveAttribute('open', '')
  await expect(page.getByTestId('setup-worktree-root')).toHaveValue(wtRoot)
  await expect(page.getByTestId('setup-model-profile')).toHaveValue('Fast')
  await expect(page.getByTestId('setup-worktree-setup')).toHaveValue('./boot.sh')
  await expect(advanced.getByLabel('发布分支')).toHaveValue('release')
  await page.screenshot({ path: screenshotPath('160-setup-settings-chat'), fullPage: true })

  // 不存在的模型 Profile：工具报错，预览不变
  await say(`/tool setup_settings ${JSON.stringify({ modelProfile: 'Nope' })}`)
  await expect(replies.last()).toContainText('不存在')
  await expect(page.getByTestId('setup-model-profile')).toHaveValue('Fast')

  // 2. 换到 git worktree：被预检拒绝，不切换（仓库路径与聊天都不变）。
  //    系统提示数不增加（TK-33 修：TK-20 起助手回退（如 e2e 环境没设默认 Profile）会有一条合法的系统提示，
  //    不能再假设总数为 0；这里只验证被拒绝的切换不产生新的系统提示）
  const sysCount = await page.getByTestId('setup-msg-system').count()
  await say(`/tool setup_settings ${JSON.stringify({ repoPath: worktree })}`)
  await expect(replies.last()).toContainText('worktree')
  await expect(page.getByTestId('setup-repo-path')).toHaveValue(app.env.repoPath)
  await expect(page.getByTestId('setup-msg-system')).toHaveCount(sysCount)

  // 预览区直接改成 worktree 路径：同样被拒，错误显示在预览区
  await page.getByTestId('setup-repo-path').fill(worktree)
  await page.getByTestId('setup-repo-path').blur()
  await expect(page.getByTestId('setup-preview').getByRole('alert')).toContainText('git worktree')
  await expect(page.getByTestId('setup-repo-path')).toHaveValue(app.env.repoPath)

  // 3. 在对话里换到另一个主仓库：预览区路径更新、聊天里有切换提示、新进程在新目录、名称保留
  await say(`/tool setup_settings ${JSON.stringify({ repoPath: second })}`)
  await expect(page.getByTestId('setup-repo-path')).toHaveValue(second)
  await expect(page.getByTestId('setup-repo')).toHaveText(second)
  await expect(page.getByTestId('setup-msg-system').filter({ hasText: `已切换到仓库 ${second}` })).toHaveCount(1)
  await expect(replies.last()).toContainText(`cwd=${await realpath(second)}`, { timeout: 30_000 })
  await expect(replies.last()).toContainText(app.env.repoPath)
  await expect(page.getByTestId('setup-name')).toHaveValue('Chat Demo') // 助手起的名字不是旧仓库的自动值，保留（跟随规则见单测）
  // 其余设置、需求初稿、讨论与任务保留
  await expect(page.getByTestId('setup-model-profile')).toHaveValue('Fast')
  await expect(page.getByTestId('setup-preview').getByTestId('setup-task')).toHaveCount(1)
  await page.screenshot({ path: screenshotPath('161-setup-settings-repo-switched'), fullPage: true })

  // 4. 创建项目：项目配置里这些值都正确
  await say('确认，创建项目')
  await expect(page.locator('.composer textarea')).toBeVisible({ timeout: 90_000 })
  const cfg = JSON.parse(await readFile(join(app.env.dataDir, 'projects', 'chat-demo', 'project.json'), 'utf8')) as {
    repoPath: string
    releaseBranch?: string
    worktreeRoot: string
    worktreeSetup?: { command: string }
    modelProfile?: string
    mainBranch: string
  }
  expect(cfg).toMatchObject({ repoPath: second, releaseBranch: 'release', worktreeRoot: wtRoot, worktreeSetup: { command: './boot.sh' }, modelProfile: 'Fast', mainBranch: 'main' })
  await page.screenshot({ path: screenshotPath('162-setup-settings-created'), fullPage: true })
})
