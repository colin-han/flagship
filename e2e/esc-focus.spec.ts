import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * Esc 收起详情面板后的焦点去向；干预中 ⌃C 结束干预；只读终端里按 Esc 回主入口（TK-322）。
 * 详情面板用 ⇧⌘M 打开的 Roadmap 面板代替（同样是 detailRef 面板）。
 */

let app: AppInstance

test.beforeAll(async () => {
  app = await launchApp()
})

// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.afterAll(async () => {
  await closeApp(app)
})

const composer = (page: Page) => page.locator('.composer textarea')
const focusedIs = (page: Page, selector: string): Promise<boolean> => page.evaluate((sel) => document.activeElement?.matches(sel) ?? false, selector)
const drawer = (page: Page) => page.getByTestId('detail-drawer')

/** 打开左栏第一个会话的终端（主入口行之后的第一行） */
async function openFirstTerminal(page: Page): Promise<void> {
  await page.locator('.sidebar-list .row').nth(1).click()
  await expect(page.getByTestId('terminal-pane')).toBeVisible()
}

async function openRoadmap(page: Page): Promise<void> {
  await page.keyboard.press('Meta+Shift+M')
  await expect(drawer(page)).toBeVisible()
}

test('创建项目 Esc1', async () => {
  const page = app.window
  await createProjectViaUi(page, { name: 'Esc1', repoPath: app.env.repoPath })
  await expect(page.locator('.sidebar-list .row').first()).toBeVisible({ timeout: 30_000 })
})

test('主入口 + 详情面板打开 → Esc：面板收起，焦点在主入口输入框（草稿保留，光标在末尾），可直接打字', async () => {
  const page = app.window
  await composer(page).fill('草稿内容')
  await page.locator('.sidebar-list .row').first().click() // 确保在主入口
  await openRoadmap(page)
  await page.keyboard.press('Escape')
  await expect(drawer(page)).toHaveCount(0)
  await expect.poll(() => focusedIs(page, '.composer textarea')).toBe(true)
  await page.keyboard.type('续写')
  await expect(composer(page)).toHaveValue('草稿内容续写')
  await composer(page).fill('')
})

test('只读终端 + 详情面板打开 → Esc：面板收起，切回主入口，焦点在输入框', async () => {
  const page = app.window
  await openFirstTerminal(page)
  await expect(page.getByTestId('terminal-pane')).toHaveAttribute('data-mode', 'readonly')
  await openRoadmap(page)
  await page.keyboard.press('Escape')
  await expect(drawer(page)).toHaveCount(0)
  await expect(page.getByTestId('terminal-pane')).toHaveCount(0)
  await expect.poll(() => focusedIs(page, '.composer textarea')).toBe(true)
})

test('详情面板关闭 + 只读终端 → Esc：切回主入口并聚焦输入框', async () => {
  const page = app.window
  await openFirstTerminal(page)
  await page.locator('.terminal-host').click()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('terminal-pane')).toHaveCount(0)
  await expect.poll(() => focusedIs(page, '.composer textarea')).toBe(true)
})

test('干预中的终端 + 详情面板打开 → Esc：面板收起，仍在干预，焦点在终端', async () => {
  const page = app.window
  await openFirstTerminal(page)
  await page.getByRole('button', { name: '我要干预' }).click()
  await expect(page.getByTestId('terminal-pane')).toHaveAttribute('data-mode', 'intervene')
  await openRoadmap(page)
  await page.keyboard.press('Escape')
  await expect(drawer(page)).toHaveCount(0)
  await expect(page.getByTestId('terminal-pane')).toHaveAttribute('data-mode', 'intervene')
  await expect.poll(() => focusedIs(page, '.xterm-helper-textarea')).toBe(true)
  // 干预中的 Esc（面板已关）发给 claude，不拦截：仍在干预
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('terminal-pane')).toHaveAttribute('data-mode', 'intervene')
  await page.screenshot({ path: screenshotPath('97-esc-intervening') })
})

test('干预中按 ⌃C：结束干预，⌃C 不发给会话；结束干预按钮带 ⌃C 提示；只读时 ⌃C 不处理', async () => {
  const page = app.window
  // 在干预中（上一个用例结束时的状态）；记录 ptyWrite 调用
  await expect(page.getByTestId('terminal-pane')).toHaveAttribute('data-mode', 'intervene')
  const hint = page.locator('.terminal-bar .kbd-hint')
  await expect(hint).toHaveText('⌃C')
  await page.evaluate(() => {
    const api = (globalThis as unknown as { flagship: { ptyWrite: (n: string, d: string) => Promise<void> } }).flagship
    const w = globalThis as unknown as { __writes: string[] }
    w.__writes = []
    const orig = api.ptyWrite.bind(api)
    api.ptyWrite = (n, d) => {
      w.__writes.push(d)
      return orig(n, d)
    }
  })
  await page.locator('.xterm-helper-textarea').focus()
  await page.keyboard.press('Control+c')
  await expect(page.getByTestId('terminal-pane')).toHaveAttribute('data-mode', 'readonly')
  await expect(page.getByRole('button', { name: '我要干预' })).toBeVisible()
  expect(await page.evaluate(() => (globalThis as unknown as { __writes: string[] }).__writes.includes('\x03'))).toBe(false)
  // 只读下 ⌃C 不处理（仍是只读，不报错）
  await page.keyboard.press('Control+c')
  await expect(page.getByTestId('terminal-pane')).toHaveAttribute('data-mode', 'readonly')
  await page.screenshot({ path: screenshotPath('98-ctrl-c-ended') })
})
