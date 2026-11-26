import { expect, test, _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { NO_WINDOW_RESTORE_ARGS } from './helpers/app'
import { screenshotPath } from './helpers/env'

/**
 * 手机远程页冒烟（TK-268）：本地静态服务（模拟中继的 /m/ 与 /v1/）+ mock 快照，手机视口（412×915）。
 * 页面跑在 Electron 自带的 Chromium 里（e2e/helpers/mobileHost.cjs 开一个隐藏的手机尺寸窗口），不依赖单独下载的 Playwright 浏览器。
 * 覆盖：未配对提示、配对片段入库并清除、首页 / 项目页、三类指令（回答 / 消息 / 会话操作 + 二次确认）、已发送→已执行、离线提示、体积。
 * 快照与指令真的走 AES-256-GCM（Node crypto 一侧），因此同时验证页面的 WebCrypto 与协议互通。
 */
const MOBILE_DIR = resolve(__dirname, '../mobile')
const CHANNEL = 'chan-e2e'
const KEY = randomBytes(32)
const TOKEN = 'phone-token-e2e'

const encrypt = (kind: 'snapshot' | 'command', seq: number, value: unknown): { v: 1; seq: number; iv: string; ct: string } => {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', KEY, iv)
  c.setAAD(Buffer.from(`${CHANNEL}|${kind}|${seq}`))
  const ct = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final(), c.getAuthTag()])
  return { v: 1, seq, iv: iv.toString('base64url'), ct: ct.toString('base64url') }
}
const decryptCommand = (msg: { seq: number; iv: string; ct: string }): Record<string, unknown> => {
  const raw = Buffer.from(msg.ct, 'base64url')
  const d = createDecipheriv('aes-256-gcm', KEY, Buffer.from(msg.iv, 'base64url'))
  d.setAAD(Buffer.from(`${CHANNEL}|command|${msg.seq}`))
  d.setAuthTag(raw.subarray(raw.length - 16))
  return JSON.parse(Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString('utf8')) as Record<string, unknown>
}

const snapshot = (acks: unknown[]): unknown => ({
  v: 1,
  generatedAt: new Date().toISOString(),
  appVersion: '0.0.0-e2e',
  quota: { fiveHour: { usedPct: 72, resetsAt: '2026-11-21T10:00:00.000Z' }, weekly: { usedPct: 35, resetsAt: '2026-11-25T00:00:00.000Z' }, updatedAt: new Date().toISOString(), source: 'e2e' },
  projects: [
    {
      slug: 'demo',
      name: 'Demo 项目',
      state: 'running',
      needsUser: [
        {
          id: 'D-7',
          title: '选择方案',
          body: '请选择发布方式，并说明原因。',
          since: new Date(Date.now() - 5 * 60_000).toISOString(),
          questions: [
            { id: 'q1', prompt: '用哪个方案？', type: 'single', options: ['方案 A', '方案 B'], recommended: [0] },
            { id: 'q2', prompt: '补充说明', type: 'text' }
          ]
        }
      ],
      sessions: [
        { name: 'demo-worker-1', role: 'worker-1', status: 'busy', tier: 'M', task: 'TK-9' },
        { name: 'demo-architect', role: 'architect', status: 'idle' },
        { name: 'demo-worker-2', role: 'worker-2', status: 'offline', tier: 'L', problem: '意外离线' }
      ],
      active: [{ id: 'TK-9', title: '做点事情', status: 'in_progress', assignee: 'demo-worker-1', level: 3 }],
      pendingCount: 1,
      roadmap: [{ id: 'P-1', title: '稳定性', status: 'active', finished: 3, total: 8 }],
      monitorAlerts: [{ monitor: 'health-monitor', ts: new Date(Date.now() - 3600_000).toISOString(), text: '巡检：某个会话长时间无输出' }]
    },
    { slug: 'quiet', name: '安静项目', state: 'hibernated', needsUser: [], sessions: [], active: [], pendingCount: 0, roadmap: [], monitorAlerts: [] }
  ],
  acks
})

interface Relay {
  server: Server
  base: string
  state: { acks: unknown[]; seq: number; receivedAt: number; commands: Record<string, unknown>[] }
}

async function startRelay(): Promise<Relay> {
  const state: Relay['state'] = { acks: [], seq: 1, receivedAt: Date.now(), commands: [] }
  const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webmanifest': 'application/manifest+json', '.png': 'image/png' }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    // 与真实中继一致的严格 CSP：页面不能依赖内联脚本 / 样式
    res.setHeader('Content-Security-Policy', "default-src 'self'")
    if (url.pathname === '/m') {
      res.writeHead(302, { Location: '/m/' }).end()
      return
    }
    if (url.pathname.startsWith('/m/')) {
      const name = url.pathname === '/m/' ? 'index.html' : url.pathname.slice(3)
      try {
        const file = join(MOBILE_DIR, name)
        if (!file.startsWith(MOBILE_DIR)) throw new Error('越界')
        const ext = name.slice(name.lastIndexOf('.'))
        res.writeHead(200, { 'Content-Type': types[ext] ?? 'application/octet-stream' }).end(readFileSync(file))
      } catch {
        res.writeHead(404).end()
      }
      return
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401).end()
      return
    }
    if (url.pathname === `/v1/channels/${CHANNEL}/snapshot` && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ msg: encrypt('snapshot', state.seq, snapshot(state.acks)), receivedAt: state.receivedAt, now: Date.now() }))
      return
    }
    if (url.pathname === `/v1/channels/${CHANNEL}/commands` && req.method === 'POST') {
      let body = ''
      req.on('data', (c: Buffer) => (body += c.toString()))
      req.on('end', () => {
        state.commands.push(decryptCommand(JSON.parse(body) as { seq: number; iv: string; ct: string }))
        res.writeHead(202).end()
      })
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, state }
}

let relay: Relay
let host: ElectronApplication
let page: Page

test.beforeAll(async () => {
  relay = await startRelay()
  host = await electron.launch({ args: [join(__dirname, 'helpers/mobileHost.cjs'), ...NO_WINDOW_RESTORE_ARGS] })
  page = await host.firstWindow()
})

test.afterAll(async () => {
  await host?.evaluate(({ app }) => app.exit(0)).catch(() => undefined)
  await new Promise<void>((r) => (relay ? relay.server.close(() => r()) : r()))
})

test('没有配对：提示在电脑上扫码配对', async () => {
  await page.goto(`${relay.base}/m/`)
  await expect(page.locator('[data-testid="notice"]')).toHaveText('请在电脑上扫码配对')
  await page.screenshot({ path: screenshotPath('40-mobile-unpaired') })
})

test('配对：片段存进 IndexedDB 并立即从地址栏清掉；首页显示在线、额度、项目卡片', async () => {
  await page.goto(`${relay.base}/m/#c=${CHANNEL}&k=${KEY.toString('base64url')}&t=${TOKEN}`)
  await expect(page.locator('[data-testid="project-demo"]')).toBeVisible()
  expect(page.url()).toBe(`${relay.base}/m/`)
  expect(await page.evaluate(() => window.history.length > 0 && location.hash)).toBe('')
  // 密钥只在 IndexedDB 里
  const stored = await page.evaluate(
    () =>
      new Promise<{ c: string; k: string; t: string } | undefined>((resolve) => {
        const req = indexedDB.open('flagship-mobile', 1)
        req.onsuccess = () => {
          const get = req.result.transaction('kv').objectStore('kv').get('pairing')
          get.onsuccess = () => resolve(get.result as { c: string; k: string; t: string } | undefined)
        }
      })
  )
  expect(stored).toEqual({ c: CHANNEL, k: KEY.toString('base64url'), t: TOKEN })
  expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0)
  await expect(page.locator('[data-testid="online"]')).toHaveText('电脑在线')
  await expect(page.locator('[data-testid="quota"]')).toContainText('5 小时')
  await expect(page.locator('[data-testid="quota"]')).toContainText('72%')
  const card = page.locator('[data-testid="project-demo"]')
  await expect(card).toContainText('待确认 1')
  await expect(card).toContainText('异常 1')
  await expect(card).toContainText('执行中 1')
  await expect(card).toContainText('3/8')
  await expect(page.locator('[data-testid="project-quiet"]')).toContainText('休眠')
  await page.screenshot({ path: screenshotPath('41-mobile-home') })
})

test('项目页：待确认表单、会话、任务、Monitor 告警；回答后“已发送，等待电脑执行”→ 收到 ack 变“已执行”', async () => {
  await page.locator('[data-testid="project-demo"]').click()
  await expect(page.locator('[data-testid="question-D-7"]')).toBeVisible()
  await expect(page.locator('[data-testid="session-demo-worker-1"]')).toBeVisible()
  await expect(page.getByText('TK-9 做点事情')).toBeVisible()
  await expect(page.getByText('巡检：某个会话长时间无输出')).toBeVisible()
  const submit = page.locator('[data-testid="question-D-7"] [data-testid="answer-send"]')
  await expect(submit).toBeDisabled() // 文字题还没填
  await page.locator('[data-testid="question-D-7"] label.opt', { hasText: '方案 B' }).click()
  await page.locator('[data-testid="question-D-7"] input[placeholder="文字回答…"]').fill('先小范围')
  await expect(submit).toBeEnabled()
  await page.screenshot({ path: screenshotPath('42-mobile-project') })
  await submit.click()
  await expect(page.locator('[data-testid="sent"]')).toContainText('已发送，等待电脑执行')
  await expect.poll(() => relay.state.commands.length).toBe(1)
  const cmd = relay.state.commands[0]
  expect(cmd).toMatchObject({ type: 'answer', project: 'demo', discussionId: 'D-7', answers: { q1: { picked: [1], text: '' }, q2: { picked: [], text: '先小范围' } } })
  expect(typeof cmd.id).toBe('string')
  expect(Date.now() - Date.parse(cmd.ts as string)).toBeLessThan(60_000)
  // 电脑执行后 ack 出现在下一次快照里
  relay.state.acks = [{ cmdId: cmd.id, ok: true, message: '已回答 D-7', at: new Date().toISOString() }]
  relay.state.seq++
  relay.state.receivedAt = Date.now()
  await expect(page.locator('[data-testid="sent"]')).toContainText('已执行：已回答 D-7', { timeout: 20_000 })
  await page.screenshot({ path: screenshotPath('43-mobile-acked') })
})

test('会话操作：先二次确认再发指令；非 worker 只有重启', async () => {
  const w1 = page.locator('[data-testid="session-demo-worker-1"]')
  await expect(w1.locator('[data-testid="action-pause"]')).toBeVisible()
  await expect(w1.locator('[data-testid="action-restart"]')).toBeVisible()
  await expect(page.locator('[data-testid="session-demo-architect"] [data-testid="action-pause"]')).toHaveCount(0)
  await w1.locator('[data-testid="action-pause"]').click()
  await expect(w1).toContainText('确认暂停？')
  expect(relay.state.commands).toHaveLength(1) // 确认前不发
  await page.screenshot({ path: screenshotPath('44-mobile-confirm') })
  await w1.locator('[data-testid="confirm-yes"]').click()
  await expect.poll(() => relay.state.commands.length).toBe(2)
  expect(relay.state.commands[1]).toMatchObject({ type: 'session', project: 'demo', session: 'demo-worker-1', action: 'pause' })
})

test('底部输入框：发消息到项目主入口', async () => {
  const box = page.locator('textarea[id="msg:demo"]')
  await expect(page.locator('[data-testid="message-send"]')).toBeDisabled()
  await box.fill('请汇报进展')
  await page.locator('[data-testid="message-send"]').click()
  await expect.poll(() => relay.state.commands.length).toBe(3)
  expect(relay.state.commands[2]).toMatchObject({ type: 'message', project: 'demo', text: '请汇报进展' })
  await expect(box).toHaveValue('') // 发出后清空
})

test('电脑超过 180 秒没有上传快照：显示离线（自 hh:mm）', async () => {
  relay.state.receivedAt = Date.now() - 200_000
  await page.reload()
  await expect(page.locator('[data-testid="online"]')).toContainText('电脑离线（自 ')
  await page.screenshot({ path: screenshotPath('45-mobile-offline') })
})

test('PWA：manifest 与 service worker 可用，页面外壳 < 150KB', async () => {
  const manifest = (await (await page.request.get(`${relay.base}/m/manifest.webmanifest`)).json()) as { display: string; icons: Array<{ src: string }> }
  expect(manifest.display).toBe('standalone')
  expect(manifest.icons.length).toBeGreaterThanOrEqual(2)
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.scope ?? '')).toBe(`${relay.base}/m/`)
  const total = readdirSync(MOBILE_DIR).reduce((n, f) => n + statSync(join(MOBILE_DIR, f)).size, 0)
  expect(total).toBeLessThan(150 * 1024)
})
