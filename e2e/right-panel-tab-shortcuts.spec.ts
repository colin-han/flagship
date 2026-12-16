import { expect, test, type Page } from '@playwright/test'
import { attachFailureScreenshots, closeApp, createProjectViaUi, launchApp, type AppInstance } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 右栏页签栏固定与页签快捷键（TK-512）：
 * - 右栏内容滚动时，页签栏与收起按钮仍在顶部；
 * - ⇧⌘B / ⇧⌘G / ⇧⌘F：右栏收起时展开并切到该页签；已在该页签时收起右栏；在别的页签时只切换，不收起；
 * - 主入口输入框聚焦时同样生效，且不往输入框里输入字符。
 */

let app: AppInstance

const rightPanel = (page: Page) => page.locator('.right-panel')
const tab = (page: Page, key: 'board' | 'git' | 'files') => page.getByTestId(`panel-tab-${key}`)

// Playwright 要求第一个参数必须是对象解构
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  await attachFailureScreenshots(app, testInfo)
})

test.beforeAll(async () => {
  app = await launchApp()
  await createProjectViaUi(app.window, { name: 'Tabs', repoPath: app.env.repoPath })
  await expect(app.window.getByTestId('project-switch')).toContainText('Tabs')
})

test.afterAll(async () => {
  await closeApp(app)
})

test('页签栏固定在右栏顶部：内容滚动到底时页签与收起按钮仍可见', async () => {
  const page = app.window
  await expect(rightPanel(page)).toBeVisible()
  // 撑出足够长的内容，保证右栏可滚动
  await page.evaluate(() => {
    const pageEl = document.querySelector('[data-testid="right-page-board"]')
    const filler = document.createElement('div')
    filler.style.height = '3000px'
    filler.setAttribute('data-testid', 'e2e-filler')
    pageEl?.appendChild(filler)
  })
  await page.evaluate(() => {
    const el = document.querySelector('.right-panel')
    if (el) el.scrollTop = el.scrollHeight
  })
  await expect.poll(() => page.evaluate(() => document.querySelector('.right-panel')?.scrollTop ?? 0)).toBeGreaterThan(100)
  const head = await page.locator('.right-panel-head').boundingBox()
  const panel = await rightPanel(page).boundingBox()
  expect(head && panel && Math.abs(head.y - panel.y) < 2).toBe(true)
  await expect(tab(page, 'board')).toBeInViewport()
  await expect(page.getByTestId('collapse-right')).toBeInViewport()
  await page.screenshot({ path: screenshotPath('73-right-tabs-sticky'), fullPage: true })
  await page.evaluate(() => document.querySelector('[data-testid="e2e-filler"]')?.remove())
})

test('⇧⌘G：右栏收起时展开并显示 Git；再按收起；在看板页时 ⇧⌘F 只切到文件，不收起', async () => {
  const page = app.window
  await page.keyboard.press('Meta+k') // 先收起右栏
  await expect(rightPanel(page)).toBeHidden()

  await page.keyboard.press('Meta+Shift+g')
  await expect(rightPanel(page)).toBeVisible()
  await expect(tab(page, 'git')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('right-page-git')).toBeVisible()
  await page.screenshot({ path: screenshotPath('74-tab-shortcut-git'), fullPage: true })

  await page.keyboard.press('Meta+Shift+g')
  await expect(rightPanel(page)).toBeHidden()

  // 右栏展开、当前在看板：⇧⌘F 切到文件，不收起
  await page.keyboard.press('Meta+Shift+b')
  await expect(rightPanel(page)).toBeVisible()
  await expect(tab(page, 'board')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Meta+Shift+f')
  await expect(rightPanel(page)).toBeVisible()
  await expect(tab(page, 'files')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('right-page-files')).toBeVisible()
})

test('页签按钮的 title 带快捷键；主入口输入框聚焦时快捷键同样生效且不输入字符', async () => {
  const page = app.window
  await expect(tab(page, 'git')).toHaveAttribute('title', /⇧⌘G/)
  await expect(tab(page, 'files')).toHaveAttribute('title', /⇧⌘F/)
  await expect(tab(page, 'board')).toHaveAttribute('title', /⇧⌘B/)

  const input = page.locator('textarea').first()
  await input.focus()
  await page.keyboard.press('Meta+Shift+g')
  await expect(tab(page, 'git')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Meta+Shift+g')
  await expect(rightPanel(page)).toBeHidden()
  await expect(input).toHaveValue('')
  await page.keyboard.press('Meta+Shift+b')
  await expect(rightPanel(page)).toBeVisible()
  await expect(tab(page, 'board')).toHaveAttribute('aria-selected', 'true')
})
