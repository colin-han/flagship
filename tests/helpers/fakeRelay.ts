import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * 测试用的最小中继（mobile.md 第 6 节的接口子集，TK-267）：真实中继 TK-265 尚未完成，电脑端的端到端测试用它代替。
 * 只在内存里保存通道、最新快照（密文）与指令队列；`dump()` 返回全部存储内容，测试据此断言中继只拿到密文。
 * 指令长轮询：有指令立即返回并出队，否则挂起到有新指令或客户端断开（不做 25 秒超时，避免测试依赖真实耗时）。
 */
export interface FakeRelay {
  url: string
  adminToken: string
  /** 中继存储的全部内容（JSON 文本）：通道登记、快照、指令队列 */
  dump: () => string
  /** 某通道最新快照的线上消息 */
  snapshot: (channelId: string) => unknown
  channels: () => string[]
  /** 某通道正挂起的长轮询数 */
  waiting: (channelId: string) => number
  /** 以手机身份投递一条指令（线上消息） */
  pushCommand: (channelId: string, phoneToken: string, msg: unknown) => Promise<number>
  /** 收到的请求（方法 + 去掉通道 id 的路径），用于断言没有多余请求 */
  requests: string[]
  page: string
  close: () => Promise<void>
}

interface Channel {
  deskTokenHash: string
  phoneTokenHash: string
  snapshot?: unknown
  commands: unknown[]
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex')

export async function startFakeRelay(adminToken = 'admin-secret'): Promise<FakeRelay> {
  const channels = new Map<string, Channel>()
  const waiters = new Map<string, Array<() => void>>()
  const requests: string[] = []
  const page = '<!doctype html><title>mobile</title>'

  const send = (res: ServerResponse, status: number, body?: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(body === undefined ? '' : JSON.stringify(body))
  }
  const readBody = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      let data = ''
      req.on('data', (c: Buffer) => (data += c.toString('utf8')))
      req.on('end', () => resolve(data))
    })
  const bearer = (req: IncomingMessage): string => (req.headers.authorization ?? '').replace(/^Bearer /, '')
  const wake = (id: string): void => {
    for (const w of waiters.get(id) ?? []) w()
    waiters.delete(id)
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://x')
      const m = /^\/v1\/channels(?:\/([^/]+)(?:\/(snapshot|commands))?)?$/.exec(url.pathname)
      requests.push(`${req.method} ${url.pathname.replace(/^(\/v1\/channels\/)[^/]+/, '$1:id')}`)
      if (url.pathname.startsWith('/m/')) return void res.writeHead(200, { 'content-type': 'text/html' }).end(page)
      if (!m) return send(res, 404, { error: 'not found' })
      const [, id, sub] = m
      const body = await readBody(req)
      if (!id) {
        if (req.method !== 'POST' || bearer(req) !== adminToken) return send(res, 401, { error: 'unauthorized' })
        const b = JSON.parse(body) as { channelId: string; deskTokenHash: string; phoneTokenHash: string }
        channels.set(b.channelId, { deskTokenHash: b.deskTokenHash, phoneTokenHash: b.phoneTokenHash, commands: [] })
        return send(res, 201, { ok: true })
      }
      const ch = channels.get(decodeURIComponent(id))
      if (!ch) return send(res, 404, { error: 'no channel' })
      const desk = sha(bearer(req)) === ch.deskTokenHash
      const phone = sha(bearer(req)) === ch.phoneTokenHash
      if (!sub && req.method === 'DELETE') {
        if (!desk) return send(res, 401, { error: 'unauthorized' })
        channels.delete(decodeURIComponent(id))
        wake(decodeURIComponent(id))
        return send(res, 200, { ok: true })
      }
      if (sub === 'snapshot' && req.method === 'PUT') {
        if (!desk) return send(res, 401, { error: 'unauthorized' })
        ch.snapshot = JSON.parse(body)
        return send(res, 200, { ok: true })
      }
      if (sub === 'commands' && req.method === 'POST') {
        if (!phone) return send(res, 401, { error: 'unauthorized' })
        ch.commands.push(JSON.parse(body))
        wake(decodeURIComponent(id))
        return send(res, 202, { ok: true })
      }
      if (sub === 'commands' && req.method === 'GET') {
        if (!desk) return send(res, 401, { error: 'unauthorized' })
        const deliver = (): void => {
          if (res.destroyed) return // 客户端已断开（如 app 退出时中止长轮询）：指令留在队列里
          const commands = ch.commands.splice(0)
          send(res, 200, { commands })
        }
        if (ch.commands.length > 0) return deliver()
        const list = waiters.get(decodeURIComponent(id)) ?? []
        list.push(deliver)
        waiters.set(decodeURIComponent(id), list)
        res.on('close', () => {
          const l = waiters.get(decodeURIComponent(id))
          if (l) waiters.set(decodeURIComponent(id), l.filter((w) => w !== deliver))
        })
        return
      }
      send(res, 405, { error: 'method not allowed' })
    })()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  const url = `http://127.0.0.1:${port}`
  return {
    url,
    adminToken,
    page,
    requests,
    dump: () => JSON.stringify([...channels]),
    snapshot: (id) => channels.get(id)?.snapshot,
    channels: () => [...channels.keys()],
    waiting: (id) => waiters.get(id)?.length ?? 0,
    pushCommand: async (id, phoneToken, msg) => {
      const r = await fetch(`${url}/v1/channels/${encodeURIComponent(id)}/commands`, { method: 'POST', headers: { authorization: `Bearer ${phoneToken}`, 'content-type': 'application/json' }, body: JSON.stringify(msg) })
      return r.status
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      })
  }
}
