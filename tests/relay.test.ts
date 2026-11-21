import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { COMMAND_MAX_BYTES, COMMAND_TTL_MS, createFileStorage, createMemoryStorage, createRelay, QUEUE_MAX, SNAPSHOT_MAX_BYTES } from '../relay/server.mjs'
import { manualClock, type ManualClock } from './helpers/clock'
import { waitFor } from './helpers/waitFor'

/**
 * 手机远程中继（TK-265）：真实 HTTP（本机回环）+ 注入时钟，不 sleep。
 * 覆盖：鉴权、大小上限、队列上限与 TTL、长轮询、限流、日志不含正文 / token、静态文件、持久化（重启不丢）、并发出队不重复。
 */

const ADMIN = 'admin-secret-value'
const sha = (s: string): string => createHash('sha256').update(s).digest('hex')
const CH = 'AAAAAAAAAAAAAAAAAAAAAA'
const DESK = 'desk-token-xxxxxxxxxxxxxxxxxxxx'
const PHONE = 'phone-token-yyyyyyyyyyyyyyyyyyy'
const wire = (seq: number, ct = 'Y3Q'): { v: 1; seq: number; iv: string; ct: string } => ({ v: 1, seq, iv: 'aXY', ct })

interface Ctx {
  url: string
  clock: ManualClock
  logs: string[]
  relay: ReturnType<typeof createRelay>
  server: Server
  storage: ReturnType<typeof createMemoryStorage>
}

let tmp: string
let ctx: Ctx
const servers: Server[] = []

async function start(over: { storage?: ReturnType<typeof createMemoryStorage>; clock?: ManualClock; ignoreWait?: boolean; staticDir?: string } = {}): Promise<Ctx> {
  const clock = over.clock ?? manualClock(Date.parse('2026-11-21T10:00:00Z'))
  const logs: string[] = []
  const storage = over.storage ?? createMemoryStorage()
  const relay = createRelay({
    storage,
    adminToken: ADMIN,
    now: clock.now,
    setTimer: clock.setTimer as (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
    clearTimer: clock.clearTimer as (t: ReturnType<typeof setTimeout>) => void,
    log: (l: string) => void logs.push(l),
    staticDir: over.staticDir ?? tmp,
    ignoreWait: over.ignoreWait ?? false
  })
  const server = createServer(relay.handler)
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, clock, logs, relay, server, storage }
}

const call = (path: string, token?: string, init: { method?: string; body?: unknown; raw?: string } = {}): Promise<Response> =>
  fetch(ctx.url + path, {
    method: init.method ?? 'GET',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.body !== undefined || init.raw !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(init.raw !== undefined ? { body: init.raw } : init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
  })

const createChannel = (id = CH): Promise<Response> => call('/v1/channels', ADMIN, { method: 'POST', body: { channelId: id, deskTokenHash: sha(DESK), phoneTokenHash: sha(PHONE) } })
const putSnap = (m: unknown, token = DESK): Promise<Response> => call(`/v1/channels/${CH}/snapshot`, token, { method: 'PUT', body: m })
const postCmd = (m: unknown, token = PHONE): Promise<Response> => call(`/v1/channels/${CH}/commands`, token, { method: 'POST', body: m })
const getCmds = (qs = '', token = DESK): Promise<Response> => call(`/v1/channels/${CH}/commands${qs}`, token)

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'fs-relay-'))
  await writeFile(join(tmp, 'index.html'), '<!doctype html><title>m</title>')
  await mkdir(join(tmp, 'sub'))
  await writeFile(join(tmp, 'sub', 'a.js'), 'export {}')
  ctx = await start()
})

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))))
  await rm(tmp, { recursive: true, force: true })
})

describe('鉴权', () => {
  it('登记通道要管理口令；口令错 / 缺失 401；参数不合法 400；重复登记 409', async () => {
    expect((await call('/v1/channels', 'wrong', { method: 'POST', body: {} })).status).toBe(401)
    expect((await call('/v1/channels', undefined, { method: 'POST', body: {} })).status).toBe(401)
    expect((await call('/v1/channels', ADMIN, { method: 'POST', body: { channelId: 'x' } })).status).toBe(400)
    expect((await call('/v1/channels', ADMIN, { method: 'POST', raw: '{bad json' })).status).toBe(400)
    expect((await createChannel()).status).toBe(201)
    ctx.clock.advance(61_000)
    expect((await createChannel()).status).toBe(409)
  })

  it('desk / phone token 各管各的接口；缺 token、错 token 都是 401；通道不存在 404', async () => {
    expect((await putSnap(wire(1))).status).toBe(404)
    await createChannel()
    expect((await putSnap(wire(1), PHONE)).status).toBe(401)
    expect((await putSnap(wire(1), 'nope')).status).toBe(401)
    expect((await call(`/v1/channels/${CH}/snapshot`, undefined, { method: 'PUT', body: wire(1) })).status).toBe(401)
    expect((await putSnap(wire(1))).status).toBe(200)
    expect((await call(`/v1/channels/${CH}/snapshot`, DESK)).status).toBe(401) // desk 不能读快照
    expect((await postCmd(wire(1), DESK)).status).toBe(401) // desk 不能投指令
    expect((await getCmds('', PHONE)).status).toBe(401) // phone 不能取指令
    expect((await call(`/v1/channels/${CH}`, PHONE, { method: 'DELETE' })).status).toBe(401)
  })
})

describe('快照', () => {
  it('GET 返回 { msg, receivedAt, now }；覆盖旧快照；没有快照 404；格式不对 400', async () => {
    await createChannel()
    expect((await call(`/v1/channels/${CH}/snapshot`, PHONE)).status).toBe(404)
    expect((await putSnap({ v: 2 })).status).toBe(400)
    await putSnap(wire(1, 'b2xk'))
    const t0 = ctx.clock.now()
    ctx.clock.advance(5000)
    await putSnap(wire(2, 'bmV3'))
    ctx.clock.advance(7000)
    const body = (await (await call(`/v1/channels/${CH}/snapshot`, PHONE)).json()) as { msg: { seq: number; ct: string }; receivedAt: number; now: number }
    expect(body.msg).toMatchObject({ v: 1, seq: 2, ct: 'bmV3' })
    expect(body.receivedAt).toBe(t0 + 5000)
    expect(body.now).toBe(t0 + 12_000)
  })

  it('正文上限 512KB：恰好上限通过，多 1 字节 413', async () => {
    await createChannel()
    const overhead = JSON.stringify(wire(1, '')).length
    const ok = JSON.stringify(wire(1, 'a'.repeat(SNAPSHOT_MAX_BYTES - overhead)))
    expect(ok.length).toBe(SNAPSHOT_MAX_BYTES)
    expect((await call(`/v1/channels/${CH}/snapshot`, DESK, { method: 'PUT', raw: ok })).status).toBe(200)
    expect((await call(`/v1/channels/${CH}/snapshot`, DESK, { method: 'PUT', raw: `${ok} ` })).status).toBe(413)
  })
})

describe('指令队列', () => {
  it('取出即出队；没有指令返回 { commands: [] }；单条上限 16KB', async () => {
    await createChannel()
    expect(await (await getCmds()).json()).toEqual({ commands: [] })
    expect((await postCmd(wire(1, 'YQ'))).status).toBe(202)
    expect((await postCmd(wire(2, 'Yg'))).status).toBe(202)
    const got = (await (await getCmds()).json()) as { commands: Array<{ seq: number }> }
    expect(got.commands.map((c) => c.seq)).toEqual([1, 2])
    expect(await (await getCmds()).json()).toEqual({ commands: [] })
    const overhead = JSON.stringify(wire(1, '')).length
    const ok = JSON.stringify(wire(1, 'a'.repeat(COMMAND_MAX_BYTES - overhead)))
    expect((await call(`/v1/channels/${CH}/commands`, PHONE, { method: 'POST', raw: ok })).status).toBe(202)
    expect((await call(`/v1/channels/${CH}/commands`, PHONE, { method: 'POST', raw: `${ok} ` })).status).toBe(413)
  })

  it('队列最多 50 条（第 51 条 429）；每条保留 10 分钟，过期的取不到也不占位', async () => {
    await createChannel()
    // 限流每分钟 60：分批推进时钟
    for (let i = 0; i < QUEUE_MAX; i++) {
      if (i % 40 === 39) ctx.clock.advance(60_000)
      expect((await postCmd(wire(i))).status).toBe(202)
    }
    ctx.clock.advance(60_000)
    expect((await postCmd(wire(99))).status).toBe(429)
    ctx.clock.advance(COMMAND_TTL_MS)
    // 过期后：取到空，且新指令又能入队
    expect(await (await getCmds()).json()).toEqual({ commands: [] })
    expect((await postCmd(wire(100))).status).toBe(202)
    ctx.clock.advance(COMMAND_TTL_MS - 1)
    expect(((await (await getCmds()).json()) as { commands: unknown[] }).commands).toHaveLength(1)
  })

  it('并发入队与并发取出：不丢、不重复投递', async () => {
    await createChannel()
    await Promise.all(Array.from({ length: 20 }, (_, i) => postCmd(wire(i))))
    const all = await Promise.all(Array.from({ length: 5 }, () => getCmds().then((r) => r.json() as Promise<{ commands: Array<{ seq: number }> }>)))
    const seqs = all.flatMap((r) => r.commands.map((c) => c.seq)).sort((a, b) => a - b)
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i))
  })
})

describe('长轮询', () => {
  it('队列里已有指令：立即返回，不挂起', async () => {
    await createChannel()
    await postCmd(wire(1))
    const res = await getCmds('?wait=25')
    expect(((await res.json()) as { commands: unknown[] }).commands).toHaveLength(1)
    expect(ctx.relay.waiters()).toBe(0)
  })

  it('没有指令时挂起；新指令到达立即唤醒并返回', async () => {
    await createChannel()
    const pending = getCmds('?wait=25')
    await waitFor(() => expect(ctx.relay.waiters()).toBe(1))
    await postCmd(wire(7))
    const body = (await (await pending).json()) as { commands: Array<{ seq: number }> }
    expect(body.commands.map((c) => c.seq)).toEqual([7])
    expect(ctx.relay.waiters()).toBe(0)
  })

  it('超时（注入时钟推进 25 秒）返回空列表', async () => {
    await createChannel()
    const pending = getCmds('?wait=25')
    await waitFor(() => expect(ctx.relay.waiters()).toBe(1))
    ctx.clock.advance(24_999)
    expect(ctx.relay.waiters()).toBe(1)
    ctx.clock.advance(1)
    expect(await (await pending).json()).toEqual({ commands: [] })
  })

  it('FC 部署（ignoreWait）：忽略 wait，立即返回空列表', async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))))
    ctx = await start({ ignoreWait: true })
    await createChannel()
    expect(await (await getCmds('?wait=25')).json()).toEqual({ commands: [] })
    expect(ctx.relay.waiters()).toBe(0)
  })
})

describe('限流', () => {
  it('每通道每分钟 60 次，超出 429，过一分钟恢复；别的通道不受影响', async () => {
    await createChannel()
    await createChannel('BBBBBBBBBBBBBBBBBBBBBB')
    for (let i = 0; i < 60; i++) expect((await getCmds()).status).toBe(200)
    expect((await getCmds()).status).toBe(429)
    expect((await call('/v1/channels/BBBBBBBBBBBBBBBBBBBBBB/commands', 'x')).status).toBe(401) // 另一通道照常进入鉴权
    ctx.clock.advance(60_000)
    expect((await getCmds()).status).toBe(200)
  })

  it('管理接口每分钟 5 次（口令错的尝试也计数，防暴力猜测）', async () => {
    for (let i = 0; i < 5; i++) expect((await call('/v1/channels', 'wrong', { method: 'POST', body: {} })).status).toBe(401)
    expect((await call('/v1/channels', ADMIN, { method: 'POST', body: {} })).status).toBe(429)
    ctx.clock.advance(60_000)
    expect((await createChannel()).status).toBe(201)
  })
})

describe('日志与响应头', () => {
  it('日志只有方法、路径（通道 id 打码）、状态码、耗时：没有正文、token、通道 id、口令', async () => {
    await createChannel()
    await putSnap(wire(1, 'U0VDUkVUQk9EWQ'))
    await postCmd(wire(2, 'Q09NTUFORA'))
    await getCmds('?wait=0')
    await call(`/v1/channels/${CH}/snapshot`, 'bad-token-zzz')
    const dump = ctx.logs.join('\n')
    for (const secret of ['U0VDUkVUQk9EWQ', 'Q09NTUFORA', DESK, PHONE, ADMIN, 'bad-token-zzz', CH]) expect(dump).not.toContain(secret)
    expect(ctx.logs).toContain('PUT /v1/channels/…/snapshot 200 0ms')
    expect(ctx.logs.every((l) => /^(GET|PUT|POST|DELETE) \S+ \d{3} \d+ms$/.test(l))).toBe(true)
  })

  it('所有响应带 CSP / Referrer-Policy / nosniff', async () => {
    for (const res of [await call('/v1/channels/unknown-channel-id-00/snapshot', PHONE), await call('/m/'), await call('/healthz')]) {
      expect(res.headers.get('content-security-policy')).toBe("default-src 'self'")
      expect(res.headers.get('referrer-policy')).toBe('no-referrer')
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    }
  })
})

describe('静态文件 /m/', () => {
  it('/m/ → index.html；子目录文件；/m 重定向；不存在 404；路径穿越被拒', async () => {
    const index = await call('/m/')
    expect(index.status).toBe(200)
    expect(index.headers.get('content-type')).toContain('text/html')
    expect(await index.text()).toContain('<title>m</title>')
    const js = await call('/m/sub/a.js')
    expect(js.headers.get('content-type')).toContain('text/javascript')
    expect((await fetch(`${ctx.url}/m`, { redirect: 'manual' })).status).toBe(301)
    expect((await call('/m/nope.css')).status).toBe(404)
    // 原始请求里的 ../（fetch 会规范化 URL，这里直接发编码形式）
    expect((await call('/m/%2e%2e/%2e%2e/etc/passwd')).status).toBe(404)
    expect((await call('/m/..%2f..%2fetc/passwd')).status).toBe(404)
  })
})

describe('撤销与持久化', () => {
  it('DELETE 删除通道全部数据，之后 404', async () => {
    await createChannel()
    await putSnap(wire(1))
    await postCmd(wire(1))
    expect((await call(`/v1/channels/${CH}`, DESK, { method: 'DELETE' })).status).toBe(200)
    expect((await putSnap(wire(2))).status).toBe(404)
    expect(JSON.parse(ctx.storage.dump())).toEqual([])
  })

  it('实例重启（新建 relay 复用同一存储）：通道、快照、指令都还在；限流计数清零可接受', async () => {
    await createChannel()
    await putSnap(wire(5, 'c25hcA'))
    await postCmd(wire(6, 'Y21k'))
    const { storage, clock } = ctx
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))))
    ctx = await start({ storage, clock })
    expect(((await (await call(`/v1/channels/${CH}/snapshot`, PHONE)).json()) as { msg: { seq: number } }).msg.seq).toBe(5)
    expect(((await (await getCmds()).json()) as { commands: Array<{ seq: number }> }).commands[0].seq).toBe(6)
  })

  it('文件存储：写入落盘、重启后可读、路径不能越出数据目录', async () => {
    const dir = join(tmp, 'data')
    const fileStorage = createFileStorage(dir)
    await fileStorage.put('channels/a/meta.json', '{"x":1}')
    expect(await createFileStorage(dir).get('channels/a/meta.json')).toBe('{"x":1}')
    expect(await fileStorage.get('channels/none.json')).toBeUndefined()
    await fileStorage.del('channels/a/meta.json')
    expect(await fileStorage.get('channels/a/meta.json')).toBeUndefined()
    await expect(fileStorage.get('../outside')).rejects.toThrow()
  })
})
