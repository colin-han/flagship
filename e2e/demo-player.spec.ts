import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { NO_WINDOW_RESTORE_ARGS } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 演示播放器（D-115）：把中性示例剧本构建成单个 HTML，用 file:// 打开，在真实界面上播放。
 * 页面跑在 Electron 自带的 Chromium 里（用 helpers/pageHost.cjs 的隐藏窗口），不启动 Flagship 本身。
 */
const root = resolve(__dirname, '..')
let dir: string
let host: ElectronApplication
let page: Page
const errors: string[] = []

test.beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'flagship-demo-'))
  execFileSync(process.execPath, [join(root, 'demo/build.mjs'), join(root, 'demo/examples/demo.ts'), dir], { cwd: root, stdio: 'pipe' })
  host = await electron.launch({ args: [join(__dirname, 'helpers/pageHost.cjs'), ...NO_WINDOW_RESTORE_ARGS] })
  page = await host.firstWindow()
  await page.setViewportSize({ width: 1440, height: 900 })
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('request', (r) => !/^(file|data|blob):/.test(r.url()) && errors.push(`网络请求 ${r.url()}`))
})

test.afterAll(async () => {
  await host?.evaluate(({ app }) => app.exit(0)).catch(() => undefined)
  if (dir) await rm(dir, { recursive: true, force: true })
})

const ready = async (step: number): Promise<void> => {
  await expect(page.locator(`body[data-demo-step="${step}"][data-demo-ready="true"]`)).toBeAttached()
  await expect(page.locator('.demo-cover')).toHaveCount(0)
}

/** 界面的完整状态：DOM、输入框内容、滚动位置。React 自动生成的 id 每次装载不同，替换掉。 */
const uiState = (): Promise<{ html: string; values: string[]; scroll: number[] }> =>
  page.evaluate(() => {
    const app = document.querySelector('.demo-app')
    if (!app) throw new Error('没有界面')
    return {
      html: app.innerHTML.replace(/_?r_?[0-9a-z]+_/g, 'ID').replace(/(mermaid-)[\w-]+/g, '$1ID'),
      values: [...app.querySelectorAll<HTMLInputElement>('input, textarea')].map((el) => (el.type === 'checkbox' || el.type === 'radio' ? String(el.checked) : el.value)),
      scroll: [...app.querySelectorAll('*')].map((el) => el.scrollTop).filter((n) => n > 0)
    }
  })

/** 示例剧本每一步的编号，下标 = 总序号 - 1 */
const CODES = ['1-1', '1-2', '1-3', '1-4', '1-5', '2-1', '2-2']

const jump = async (n: number): Promise<void> => {
  await page.getByRole('button', { name: `跳到 ${CODES[n - 1]}：` }).click()
  await ready(n)
}

test('顺序走、回退、跳转到第 n 步，界面状态一致；全程没有报错和网络请求', async () => {
  await page.goto(pathToFileURL(join(dir, 'index.html')).href)
  await expect(page.getByTestId('demo-next')).toHaveText('开始 ▶')
  const total = Number((await page.getByTestId('demo-count').innerText()).split('/')[1])

  const forward: Array<Awaited<ReturnType<typeof uiState>>> = []
  for (let n = 1; n <= total; n++) {
    await page.keyboard.press('ArrowRight')
    // 动画进行中也看得到编号
    await expect(page.getByTestId('demo-code')).toHaveText(CODES[n - 1] ?? '')
    await ready(n)
    forward.push(await uiState())
    if (n === 4 || n === total) await page.screenshot({ path: screenshotPath(`demo-player-step-${n}`) })
  }
  for (let n = total - 1; n >= 1; n--) {
    await page.keyboard.press('ArrowLeft')
    await ready(n)
    expect(await uiState(), `回退到第 ${n} 步`).toEqual(forward[n - 1])
  }
  for (const n of [5, 2, 7, 4, 1, 6, 3]) {
    await jump(n)
    expect(await uiState(), `跳到第 ${n} 步`).toEqual(forward[n - 1])
  }
  expect(errors).toEqual([])
})

test('观众可以点开内容、写输入框；翻步后回到剧情', async () => {
  await jump(5)
  const before = await uiState()
  await page.locator('.demo-app').getByText('搜索范围').last().click()
  await expect(page.getByTestId('detail-drawer')).toBeVisible()
  // 焦点在输入框里：← → 移动光标，不翻步；写操作不报错
  const reply = page.getByTestId('detail-drawer').locator('.drawer-reply textarea')
  await reply.fill('观众写的')
  await reply.press('ArrowLeft')
  await expect(page.getByTestId('demo-count')).toHaveText('5 / 7')
  await reply.press('Enter')
  await expect(reply).toHaveValue('')
  await jump(6)
  await jump(5)
  expect(await uiState()).toEqual(before)
  expect(errors).toEqual([])
})

test('「预想」标记整幕显示；控制条不盖住界面', async () => {
  for (const [step, imagined] of [[5, false], [6, true], [7, true]] as const) {
    await jump(step)
    await expect(page.getByTestId('demo-imagined')).toHaveCount(imagined ? 1 : 0)
  }
  for (const [width, height] of [[1440, 900], [1920, 1080]] as const) {
    await page.setViewportSize({ width, height })
    const box = await page.evaluate(() => ({ stage: document.querySelector('#demo-stage')?.getBoundingClientRect().bottom, bar: document.querySelector('#demo-controls')?.getBoundingClientRect().top, end: document.querySelector('#demo-controls')?.getBoundingClientRect().bottom }))
    expect(box).toEqual({ stage: box.bar, bar: box.stage, end: height })
  }
})

test('编号：目录按幕列出并可跳转；网址可用编号或总序号直达', async () => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByTestId('demo-menu-toggle').click()
  const items = page.getByTestId('demo-menu').getByRole('button')
  await expect(items.locator('span')).toHaveText(CODES)
  await page.screenshot({ path: screenshotPath('demo-player-menu') })
  await items.filter({ hasText: '2-1' }).click()
  await ready(6)

  const url = pathToFileURL(join(dir, 'index.html')).href
  for (const [hash, n] of [['1-3', 3], ['7', 7], ['2-1', 6]] as const) {
    // 先离开页面：只改 # 后面的部分不会重新加载
    await page.goto('about:blank')
    await page.goto(`${url}#step=${hash}`)
    await ready(n)
    await expect(page.getByTestId('demo-code')).toHaveText(CODES[n - 1] ?? '')
    await expect(page.getByTestId('demo-count')).toHaveText(`${n} / 7`)
  }
  // 页面开着时改网址也跳
  await page.evaluate(() => void (location.hash = '#step=1-2'))
  await ready(2)
  expect(errors).toEqual([])
})
