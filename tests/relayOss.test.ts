import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createOssStorage, createRelay, buildFromEnv } from '../relay/server.mjs'
import { manualClock } from './helpers/clock'

/** OSS 存储（TK-265）：mock fetch 当作 OSS，验证签名、STS token、读写 / 删除、重启后数据仍在，以及凭据不进日志与错误。 */

const CREDS = { accessKeyId: 'STS.AKID_TEST', accessKeySecret: 'SECRET_KEY_TEST_VALUE', securityToken: 'SECURITY_TOKEN_TEST_VALUE' }
const NOW = Date.parse('2026-11-21T10:00:00Z')

interface Seen {
  method: string
  url: string
  headers: Record<string, string>
}

function mockOss(): { fetchFn: typeof fetch; objects: Map<string, string>; seen: Seen[] } {
  const objects = new Map<string, string>()
  const seen: Seen[] = []
  const fetchFn = (async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    seen.push({ method: init.method, url, headers: init.headers })
    const key = new URL(url).pathname
    if (init.method === 'PUT') {
      objects.set(key, init.body ?? '')
      return new Response('', { status: 200 })
    }
    if (init.method === 'DELETE') {
      objects.delete(key)
      return new Response(null, { status: 204 })
    }
    const v = objects.get(key)
    return v === undefined ? new Response('<Error/>', { status: 404 }) : new Response(v, { status: 200 })
  }) as unknown as typeof fetch
  return { fetchFn, objects, seen }
}

const make = (m: ReturnType<typeof mockOss>, creds: typeof CREDS | null = CREDS): ReturnType<typeof createOssStorage> =>
  createOssStorage({ bucket: 'my-bucket', endpoint: 'oss-cn-hangzhou-internal.aliyuncs.com', prefix: 'flagship-relay/', getCreds: () => creds ?? undefined, fetchFn: m.fetchFn, now: () => NOW })

describe('createOssStorage', () => {
  it('读 / 写 / 删：对象路径带前缀，不存在读到 undefined，删除不存在的对象不报错', async () => {
    const m = mockOss()
    const s = make(m)
    expect(await s.get('channels/a/meta.json')).toBeUndefined()
    await s.put('channels/a/meta.json', '{"a":1}')
    expect(m.seen[1].url).toBe('https://my-bucket.oss-cn-hangzhou-internal.aliyuncs.com/flagship-relay/channels/a/meta.json')
    expect(await s.get('channels/a/meta.json')).toBe('{"a":1}')
    await s.del('channels/a/meta.json')
    await s.del('channels/a/meta.json')
    expect(await s.get('channels/a/meta.json')).toBeUndefined()
  })

  it('V1 签名：Authorization = OSS <AK>:<HMAC-SHA1(StringToSign)>，STS token 走 x-oss-security-token 并计入签名', async () => {
    const m = mockOss()
    await make(m).put('channels/a/snapshot.json', 'x')
    const h = m.seen[0].headers
    const date = new Date(NOW).toUTCString()
    const sts = `PUT\n\napplication/json\n${date}\nx-oss-security-token:${CREDS.securityToken}\n/my-bucket/flagship-relay/channels/a/snapshot.json`
    const sig = createHmac('sha1', CREDS.accessKeySecret).update(sts).digest('base64')
    expect(h.Authorization).toBe(`OSS ${CREDS.accessKeyId}:${sig}`)
    expect(h['x-oss-security-token']).toBe(CREDS.securityToken)
    expect(h.Date).toBe(date)
    expect(Object.values(h).join('|')).not.toContain(CREDS.accessKeySecret)
  })

  it('没有凭据（函数没配 RAM 角色）：报错说明原因；失败状态码只报 HTTP 码', async () => {
    const m = mockOss()
    await expect(make(m, null).get('k')).rejects.toThrow('OSS 凭据不可用')
    const bad = createOssStorage({ bucket: 'b', endpoint: 'e', getCreds: () => CREDS, fetchFn: (async () => new Response('AccessDenied secret-details', { status: 403 })) as unknown as typeof fetch })
    const e = await bad.get('k').catch((x: Error) => x)
    expect((e as Error).message).toBe('OSS 读取失败：HTTP 403')
  })
})

describe('中继跑在 OSS 存储上', () => {
  const ADMIN = 'admin-oss'

  it('实例回收重启后数据仍在；日志和 OSS 对象里没有 AccessKey / STS token / 明文口令', async () => {
    const m = mockOss()
    const clock = manualClock(NOW)
    const logs: string[] = []
    const build = (): ReturnType<typeof createRelay> => createRelay({ storage: make(m), adminToken: ADMIN, now: clock.now, log: (l: string) => void logs.push(l), staticDir: '/nonexistent', ignoreWait: true })
    const { createServer } = await import('node:http')
    const { createHash } = await import('node:crypto')
    const h = (s: string): string => createHash('sha256').update(s).digest('hex')
    const CH = 'CCCCCCCCCCCCCCCCCCCCCC'
    const run = async <T>(relay: ReturnType<typeof createRelay>, fn: (base: string) => Promise<T>): Promise<T> => {
      const server = createServer(relay.handler)
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      try {
        const addr = server.address() as { port: number }
        return await fn(`http://127.0.0.1:${addr.port}`)
      } finally {
        await new Promise((r) => server.close(r))
      }
    }
    await run(build(), async (base) => {
      const auth = (t: string): Record<string, string> => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' })
      expect((await fetch(`${base}/v1/channels`, { method: 'POST', headers: auth(ADMIN), body: JSON.stringify({ channelId: CH, deskTokenHash: h('d'), phoneTokenHash: h('p') }) })).status).toBe(201)
      expect((await fetch(`${base}/v1/channels/${CH}/snapshot`, { method: 'PUT', headers: auth('d'), body: JSON.stringify({ v: 1, seq: 3, iv: 'aXY', ct: 'Y3Q' }) })).status).toBe(200)
      expect((await fetch(`${base}/v1/channels/${CH}/commands`, { method: 'POST', headers: auth('p'), body: JSON.stringify({ v: 1, seq: 4, iv: 'aXY', ct: 'Y21k' }) })).status).toBe(202)
    })
    // "实例被回收"：新建 relay，存储（OSS）里的数据还在
    await run(build(), async (base) => {
      const snap = (await (await fetch(`${base}/v1/channels/${CH}/snapshot`, { headers: { authorization: 'Bearer p' } })).json()) as { msg: { seq: number } }
      expect(snap.msg.seq).toBe(3)
      const cmds = (await (await fetch(`${base}/v1/channels/${CH}/commands?wait=25`, { headers: { authorization: 'Bearer d' } })).json()) as { commands: Array<{ seq: number }> }
      expect(cmds.commands.map((c) => c.seq)).toEqual([4])
      // 出队后不会重复投递
      expect(await (await fetch(`${base}/v1/channels/${CH}/commands`, { headers: { authorization: 'Bearer d' } })).json()).toEqual({ commands: [] })
    })
    const dump = JSON.stringify({ logs, objects: [...m.objects.values()], urls: m.seen.map((s) => s.url) })
    for (const secret of [CREDS.accessKeyId, CREDS.accessKeySecret, CREDS.securityToken, ADMIN]) expect(dump).not.toContain(secret)
    expect(logs.join('\n')).not.toContain(CH)
  })

  it('buildFromEnv：缺管理口令报错；OSS 缺 bucket / endpoint 报错；有 RELAY_OSS_BUCKET 默认选 oss', () => {
    expect(() => buildFromEnv({})).toThrow('缺少管理口令')
    expect(() => buildFromEnv({ RELAY_ADMIN_TOKEN: 'a', RELAY_STORAGE: 'oss' })).toThrow('RELAY_OSS_BUCKET')
    expect(buildFromEnv({ RELAY_ADMIN_TOKEN: 'a', RELAY_OSS_BUCKET: 'b', RELAY_OSS_ENDPOINT: 'e', ALIBABA_CLOUD_ACCESS_KEY_ID: 'i', ALIBABA_CLOUD_ACCESS_KEY_SECRET: 's' }).kind).toBe('oss')
    expect(buildFromEnv({ RELAY_ADMIN_TOKEN: 'a', RELAY_STORAGE: 'memory' }).kind).toBe('memory')
  })
})
