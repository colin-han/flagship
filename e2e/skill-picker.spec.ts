import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 主入口 `/` skill 列表（TK-337，D-63）：输入 `/` 弹出项目级 / 用户级 / .agents skill → 输入字符过滤 →
 * Tab 补全为 `/名字 ` 并显示 argument-hint 水印 → 输入参数后水印消失；Esc 关闭列表；列表打开时 Enter 不发送。
 */

let app: AppInstance

const put = async (file: string, text: string): Promise<void> => {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text)
}

test.beforeAll(async () => {
  app = await launchApp()
  const { repoPath, home } = app.env
  await put(join(repoPath, '.claude/skills/review/SKILL.md'), '---\nname: review\ndescription: 审查当前分支的改动\nargument-hint: "[PR 号]"\n---\n正文\n')
  await put(join(repoPath, '.claude/skills/deploy/SKILL.md'), '---\nname: deploy\ndescription: 部署到指定环境\n---\n正文\n')
  await put(join(repoPath, '.agents/skills/grill/SKILL.md'), '---\nname: grill\ndescription: 拷问方案\nargument-hint: <主题>\n---\n正文\n')
  await put(join(home, '.claude/skills/notes/SKILL.md'), '---\nname: notes\ndescription: 整理笔记\n---\n正文\n')
  await createProjectViaUi(app.window, { name: 'Skl', repoPath })
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

test('输入 / 弹出 skill 列表，输入字符过滤，来源标签正确', async () => {
  const page = app.window
  const ta = page.locator('.composer textarea')
  await ta.fill('')
  await ta.pressSequentially('/')
  const picker = page.locator('[data-testid="skill-picker"]')
  await expect(picker).toBeVisible()
  await expect(picker.locator('[data-testid="skill-item"]')).toHaveCount(4)
  await expect(picker).toContainText('/review')
  await expect(picker).toContainText('/grill')
  await expect(picker).toContainText('/notes')
  await expect(picker.locator('.skill-source', { hasText: '用户' })).toHaveCount(1)
  await page.screenshot({ path: screenshotPath('130-skill-picker') })
  await ta.pressSequentially('re')
  await expect(picker.locator('[data-testid="skill-item"]')).toHaveCount(1)
  await expect(picker).toContainText('/review')
})

test('Tab 补全后显示 argument-hint 水印；输入参数后水印消失', async () => {
  const page = app.window
  const ta = page.locator('.composer textarea')
  await ta.fill('')
  await ta.pressSequentially('/rev')
  await ta.press('Tab')
  await expect(ta).toHaveValue('/review ')
  await expect(page.locator('[data-testid="skill-picker"]')).toHaveCount(0)
  const mark = page.locator('[data-testid="skill-watermark"]')
  await expect(mark).toContainText('[PR 号]')
  await page.screenshot({ path: screenshotPath('131-skill-watermark') })
  await ta.pressSequentially('12')
  await expect(mark).toHaveCount(0)
  // .agents 的 skill 没有 argument-hint 以外的差别；没有 hint 的 skill 用描述做水印
  await ta.fill('')
  await ta.pressSequentially('/dep')
  await ta.press('Tab')
  await expect(mark).toContainText('部署到指定环境')
})

test('Esc 关闭列表；列表打开时 Enter 只补全、不发送', async () => {
  const page = app.window
  const ta = page.locator('.composer textarea')
  await ta.fill('')
  await ta.pressSequentially('/gri')
  const picker = page.locator('[data-testid="skill-picker"]')
  await expect(picker).toBeVisible()
  await ta.press('Escape')
  await expect(picker).toHaveCount(0)
  await expect(ta).toHaveValue('/gri')
  // 再输入一个字符重新弹出；Enter 补全而不是发送
  await ta.pressSequentially('l')
  await expect(picker).toBeVisible()
  await ta.press('Enter')
  await expect(ta).toHaveValue('/grill ')
  await expect(page.locator('[data-testid="skill-watermark"]')).toContainText('<主题>')
  await expect(page.locator('.timeline')).not.toContainText('/grill')
})

test('没有匹配项时不拦截：@ 列表与普通文本不受影响', async () => {
  const page = app.window
  const ta = page.locator('.composer textarea')
  await ta.fill('')
  await ta.pressSequentially('/zzzz')
  await expect(page.locator('[data-testid="skill-picker"]')).toHaveCount(0)
  await ta.fill('')
  await ta.pressSequentially('看下 /rev')
  await expect(page.locator('[data-testid="skill-picker"]')).toHaveCount(0)
  await ta.fill('')
  await ta.pressSequentially('@')
  await expect(page.locator('.mention-picker:not(.skill-picker)')).toBeVisible()
  await ta.fill('')
})
