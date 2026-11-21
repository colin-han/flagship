import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RemoteService } from '../../../src/main/remote/remoteService'
import { decryptMessage, encryptMessage, parseWire } from '../../../src/main/remote/remoteCrypto'
import { SecretStore } from '../../../src/main/session/secretStore'
import type { SnapshotProjectInput } from '../../../src/main/remote/remoteSnapshot'
import type { OverviewProject } from '../../../src/shared/overview'
import type { Discussion } from '../../../src/shared/types'
import type { RemoteCommand, RemoteSnapshot } from '../../../src/shared/remote'
import type { RemoteQuota } from '../../../src/shared/quotaUsage'
import { manualClock, type ManualClock } from '../../helpers/clock'
import { fakeCipher } from '../../helpers/fakeCipher'
import { startFakeRelay, type FakeRelay } from '../../helpers/fakeRelay'
import { waitFor } from '../../helpers/waitFor'
import { REAL_PROCESS_TIMEOUT_MS } from '../../helpers/timeouts'

/**
 * 手机远程端到端（TK-267）：RemoteService ↔ 本地假中继（真实 HTTP，mobile.md 第 6 节）。
 * 真实中继 TK-265 尚未完成，用 tests/helpers/fakeRelay.ts 代替。时间用手动时钟：waitFor 每轮推进 1 秒，网络往返照常进行。
 */

const PROJECT_NAME = '机密项目甲'
const DISCUSSION_TEXT = '要不要把数据库换成某某方案'

const overview: OverviewProject = {
  slug: 'alpha',
  name: PROJECT_NAME,
  state: 'running',
  needsUser: [{ id: 'D-1', title: '选型讨论', since: '2026-11-21T00:00:00.000Z' }],
  active: [],
  pending: [],
  sessions: [],
  watchers: [],
  roadmap: []
} as unknown as OverviewProject

const discussion = { id: 'D-1', title: '选型讨论', status: 'needs-user', body: DISCUSSION_TEXT } as unknown as Discussion

let tmp: string
let relay: FakeRelay
let clock: ManualClock
let svc: RemoteService
let logs: string[]
let qrTexts: string[]
let executed: RemoteCommand[]
let audits: string[]
let quotaNow: RemoteQuota | undefined

function makeService(): RemoteService {
  return new RemoteService({
    dataDir: tmp,
    secrets: new SecretStore(tmp, fakeCipher(), (m) => logs.push(m), 'remote-secrets.json'),
    fetch: (url, init) => fetch(url, init),
    collect: async (): Promise<SnapshotProjectInput[]> => [{ overview, discussions: [discussion] }],
    quota: () => quotaNow,
    execute: async (cmd) => {
      executed.push(cmd)
      if (cmd.type === 'session') throw new Error('会话不存在')
      return '已发到主入口（#7）'
    },
    audit: async (_p, text) => void audits.push(text),
    qrSvg: (text) => {
      qrTexts.push(text)
      return '<svg/>'
    },
    appVersion: '0.0.0-test',
    now: clock.now,
    setTimer: clock.setTimer as (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
    clearTimer: clock.clearTimer as (t: ReturnType<typeof setTimeout>) => void,
    log: (m) => logs.push(m)
  })
}

/** 每轮推进 1 秒（触发到期的上传 / 轮询定时器），直到条件成立。 */
const until = <T>(fn: () => T): Promise<T> =>
  waitFor(() => {
    clock.advance(1000)
    return fn()
  })

function parsePairing(text: string): { c: string; k: string; t: string } {
  const m = /^http:\/\/127\.0\.0\.1:\d+\/m\/#c=([A-Za-z0-9_-]+)&k=([A-Za-z0-9_-]+)&t=([A-Za-z0-9_-]+)$/.exec(text)
  if (!m) throw new Error(`二维码内容格式不对：${text}`)
  return { c: m[1], k: m[2], t: m[3] }
}

function latestSnapshot(c: string, k: string): RemoteSnapshot | undefined {
  const raw = relay.snapshot(c)
  if (!raw) return undefined
  return JSON.parse(decryptMessage(k, c, 'snapshot', parseWire(raw))) as RemoteSnapshot
}

let cmdSeq = 1
function command(p: { c: string; k: string }, body: Record<string, unknown>, opts: { channel?: string } = {}): unknown {
  return encryptMessage(p.k, opts.channel ?? p.c, 'command', cmdSeq++, JSON.stringify({ ts: new Date(clock.now()).toISOString(), project: 'alpha', ...body }))
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'fs-remote-'))
  relay = await startFakeRelay()
  clock = manualClock(Date.now())
  logs = []
  qrTexts = []
  executed = []
  audits = []
  quotaNow = undefined
  svc = makeService()
})

afterEach(async () => {
  svc.dispose()
  await relay.close()
  await rm(tmp, { recursive: true, force: true })
})

describe('手机远程端到端（假中继，TK-267）', () => {
  it(
    '快照带 Claude 额度（TK-271）：加密上传后手机能读到数字，中继与日志里没有 token',
    async () => {
      quotaNow = { fiveHour: { usedPct: 33, resetsAt: '2026-11-21T15:00:00.000Z' }, weekly: { usedPct: 70 }, updatedAt: new Date(clock.now()).toISOString(), source: 'oauth-usage' }
      svc.start()
      await svc.setRelayUrl(relay.url)
      svc.setAdminToken(relay.adminToken)
      await svc.pair('我的手机')
      const p = parsePairing(qrTexts[0])
      const snap = await until(() => {
        const s = latestSnapshot(p.c, p.k)
        expect(s).toBeDefined()
        return s as RemoteSnapshot
      })
      expect(snap.quota).toMatchObject({ fiveHour: { usedPct: 33 }, weekly: { usedPct: 70 }, source: 'oauth-usage' })
      expect(logs.join('\n')).not.toMatch(/sk-ant|token/i)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '没有配对时不发任何请求',
    async () => {
      svc.start()
      await svc.setRelayUrl(relay.url)
      for (let i = 0; i < 120; i++) clock.advance(1000)
      expect(relay.requests).toEqual([])
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '配对 → 加密上传 → 指令执行 / 审计 / ack → 防重放 → 撤销；中继只存密文，密钥不落明文',
    async () => {
      svc.start()
      await svc.setRelayUrl(relay.url)
      svc.setAdminToken(relay.adminToken)
      await expect(svc.pair('我的手机')).resolves.toMatchObject({ label: '我的手机', qrSvg: '<svg/>' })

      // 二维码内容：<中继>/m/#c=..&k=..&t=..（base64url），通道已登记
      expect(qrTexts).toHaveLength(1)
      const p = parsePairing(qrTexts[0])
      expect(Buffer.from(p.c, 'base64url')).toHaveLength(16)
      expect(Buffer.from(p.k, 'base64url')).toHaveLength(32)
      expect(relay.channels()).toEqual([p.c])

      // 立即上传一次快照：手机能解密，中继存储里没有项目名与讨论正文
      const first = await until(() => {
        const s = latestSnapshot(p.c, p.k)
        expect(s).toBeDefined()
        return s as RemoteSnapshot
      })
      expect(first.projects[0].name).toBe(PROJECT_NAME)
      expect(first.projects[0].needsUser[0].body).toBe(DISCUSSION_TEXT)
      expect(relay.dump()).not.toContain(PROJECT_NAME)
      expect(relay.dump()).not.toContain(DISCUSSION_TEXT)
      expect(relay.dump()).not.toContain(p.k)

      // 手机发一条 message 指令：执行、审计、ack 出现在之后的快照里
      expect(await relay.pushCommand(p.c, p.t, command(p, { id: 'cmd-0001-aaaa', type: 'message', text: '手机上发的消息' }))).toBe(202)
      await until(() => expect(executed.map((c) => c.id)).toEqual(['cmd-0001-aaaa']))
      expect(audits[0]).toMatch(/^来自手机（我的手机）：主入口消息：手机上发的消息 —— 已执行：已发到主入口（#7）/)
      await until(() => expect(latestSnapshot(p.c, p.k)?.acks).toEqual([expect.objectContaining({ cmdId: 'cmd-0001-aaaa', ok: true, message: '已发到主入口（#7）' })]))
      expect(relay.dump()).not.toContain('手机上发的消息')

      // 重放同一条：拒绝，不再执行
      await relay.pushCommand(p.c, p.t, command(p, { id: 'cmd-0001-aaaa', type: 'message', text: '手机上发的消息' }))
      await until(() => expect(svc.state().acks.at(-1)).toMatchObject({ cmdId: 'cmd-0001-aaaa', ok: false, message: '拒绝：重复的指令' }))
      expect(executed).toHaveLength(1)

      // 白名单外的指令：拒绝；AAD 不对（用别的通道加密）的直接丢弃、不回 ack；执行失败的回失败 ack
      await relay.pushCommand(p.c, p.t, command(p, { id: 'cmd-0002-bbbb', type: 'shell', cmd: 'ls' }))
      await relay.pushCommand(p.c, p.t, command(p, { id: 'cmd-0003-cccc', type: 'message', text: 'x' }, { channel: 'other-channel' }))
      await relay.pushCommand(p.c, p.t, command(p, { id: 'cmd-0004-dddd', type: 'session', session: 'alpha-worker-1', action: 'restart' }))
      await until(() => expect(svc.state().acks.at(-1)).toMatchObject({ cmdId: 'cmd-0004-dddd', ok: false, message: '会话不存在' }))
      const acks = svc.state().acks.map((a) => a.cmdId)
      expect(acks).toContain('cmd-0002-bbbb')
      expect(acks).not.toContain('cmd-0003-cccc')
      expect(executed.map((c) => c.id)).toEqual(['cmd-0001-aaaa', 'cmd-0004-dddd'])
      expect(logs.some((l) => l.includes('无法解密'))).toBe(true)

      // 密钥与 token 只在 remote-secrets.json（加密），不进 remote.json / 日志 / 状态
      const config = await readFile(join(tmp, 'remote.json'), 'utf8')
      const secretsFile = await readFile(join(tmp, 'remote-secrets.json'), 'utf8')
      const stateText = JSON.stringify(svc.state())
      for (const secret of [p.k, p.t, relay.adminToken]) {
        expect(config).not.toContain(secret)
        expect(secretsFile).not.toContain(secret)
        expect(logs.join('\n')).not.toContain(secret)
        expect(stateText).not.toContain(secret)
      }
      expect(stateText).not.toContain(p.c)
      expect(await readdir(tmp)).not.toContain('settings.json')

      // 撤销：中继删除通道，本地删除密钥，之后不再请求
      const id = svc.state().devices[0].id
      await expect(svc.revoke(id)).resolves.toEqual({ relayOk: true, message: '已撤销配对' })
      expect(relay.channels()).toEqual([])
      expect(svc.state().devices).toEqual([])
      expect(Object.keys(new SecretStore(tmp, fakeCipher(), () => undefined, 'remote-secrets.json').getAll())).toEqual(['RELAY_ADMIN_TOKEN'])
      const before = relay.requests.length
      for (let i = 0; i < 120; i++) clock.advance(1000)
      expect(relay.requests.length).toBe(before)
    },
    REAL_PROCESS_TIMEOUT_MS
  )

  it(
    '配对的前置条件：中继地址、管理口令；已有配对时不能换中继；重启 app 后恢复已配对的手机',
    async () => {
      svc.start()
      await expect(svc.pair('x')).rejects.toThrow(/管理口令/)
      svc.setAdminToken(relay.adminToken)
      await expect(svc.pair('x')).rejects.toThrow(/中继地址/)
      await expect(svc.setRelayUrl('http://example.com')).rejects.toThrow(/https/)
      await svc.setRelayUrl(relay.url)
      svc.setAdminToken('wrong')
      await expect(svc.pair('x')).rejects.toThrow(/401/)
      expect(svc.state().devices).toEqual([])
      svc.setAdminToken(relay.adminToken)
      await svc.pair('手机一')
      await expect(svc.setRelayUrl('https://other.example.com')).rejects.toThrow(/撤销/)
      const p = parsePairing(qrTexts[0])
      await until(() => expect(latestSnapshot(p.c, p.k)).toBeDefined())

      // 模拟重启：新实例从 remote.json + 密钥库恢复，继续上传与取指令。
      // 等中继察觉旧实例的长轮询已断开、新实例的长轮询挂上后再投递（否则指令可能交给正在断开的旧连接）
      svc.dispose()
      await waitFor(() => expect(relay.waiting(p.c)).toBe(0))
      svc = makeService()
      svc.start()
      expect(svc.state().devices.map((d) => d.label)).toEqual(['手机一'])
      await until(() => expect(relay.waiting(p.c)).toBe(1))
      await relay.pushCommand(p.c, p.t, command(p, { id: 'cmd-0101-aaaa', type: 'message', text: 'hi' }))
      await until(() => expect(executed.map((c) => c.id)).toEqual(['cmd-0101-aaaa']))
      expect((await svc.pageHash()).length).toBe(64)
    },
    REAL_PROCESS_TIMEOUT_MS
  )
})
