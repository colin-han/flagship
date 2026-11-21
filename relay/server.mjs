// Flagship 手机远程中继（docs/requirements/mobile.md 第 3、6、9 节，TK-265）。
// Node ≥ 20，零依赖，单文件：同一份代码既能 `node server.mjs` 运行（自建服务器），也能作为阿里云 FC Web 函数部署。
// 中继只见密文：按通道保存"最新快照"和"指令队列"，并顺带提供手机网页静态文件（/m/）。
// 存储层可替换：memory（测试）/ file（自建服务器）/ oss（FC 部署，用函数角色的 STS 临时凭据，代码里没有 AccessKey）。
// 所有配置走环境变量，见 README.md。日志只记方法、路径（通道 id 打码）、状态码、耗时，绝不记正文和 token。
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ---- 限制（第 6 节）----
export const SNAPSHOT_MAX_BYTES = 512 * 1024
export const COMMAND_MAX_BYTES = 16 * 1024
export const QUEUE_MAX = 50
export const COMMAND_TTL_MS = 10 * 60_000
export const CHANNEL_RATE_PER_MIN = 60
export const ADMIN_RATE_PER_MIN = 5
export const WAIT_MAX_SEC = 30

const CHANNEL_ID_RE = /^[A-Za-z0-9_-]{16,64}$/
const HASH_RE = /^[0-9a-f]{64}$/
const sha256Hex = (s) => createHash('sha256').update(s).digest('hex')

/** 常量时间比较两个 SHA-256 十六进制串。 */
function hashEquals(a, b) {
  const x = Buffer.from(a, 'utf8')
  const y = Buffer.from(b, 'utf8')
  return x.length === y.length && timingSafeEqual(x, y)
}

// ---- 存储层：get / put / del，值都是字符串；key 形如 channels/<id>/meta.json ----

export function createMemoryStorage() {
  const m = new Map()
  return {
    kind: 'memory',
    async get(key) {
      return m.get(key)
    },
    async put(key, value) {
      m.set(key, value)
    },
    async del(key) {
      m.delete(key)
    },
    /** 测试用：全部内容 */
    dump: () => JSON.stringify([...m.entries()])
  }
}

export function createFileStorage(dir) {
  const path = (key) => {
    const p = resolve(dir, key)
    if (!p.startsWith(resolve(dir) + sep)) throw new Error('非法 key')
    return p
  }
  return {
    kind: 'file',
    async get(key) {
      try {
        return await readFile(path(key), 'utf8')
      } catch (e) {
        if (e && e.code === 'ENOENT') return undefined
        throw e
      }
    },
    async put(key, value) {
      const p = path(key)
      await mkdir(dirname(p), { recursive: true })
      const tmp = `${p}.${process.pid}.tmp`
      await writeFile(tmp, value, { mode: 0o600 })
      await rename(tmp, p)
    },
    async del(key) {
      await rm(path(key), { force: true })
    }
  }
}

/**
 * 阿里云 OSS（V1 签名，HMAC-SHA1，自己用 node:crypto 签，不引入 SDK：只需要 GET / PUT / DELETE 三个对象操作）。
 * 凭据由 `getCreds()` 提供（FC 运行时注入的 STS 临时凭据：AccessKeyId / AccessKeySecret / SecurityToken）；
 * 凭据只在内存里，不写日志、不落盘；`fetchFn` 可注入（测试用 mock）。
 */
export function createOssStorage({ bucket, endpoint, prefix = '', getCreds, fetchFn = fetch, now = Date.now, scheme = 'https' }) {
  const request = async (method, key, body) => {
    const creds = getCreds()
    if (!creds) throw new Error('OSS 凭据不可用（函数未配置 RAM 角色？）')
    const objectKey = prefix + key
    const date = new Date(now()).toUTCString()
    const ossHeaders = creds.securityToken ? { 'x-oss-security-token': creds.securityToken } : {}
    const contentType = body === undefined ? '' : 'application/json'
    const canonHeaders = Object.entries(ossHeaders)
      .map(([k, v]) => `${k.toLowerCase()}:${v}\n`)
      .sort()
      .join('')
    const stringToSign = `${method}\n\n${contentType}\n${date}\n${canonHeaders}/${bucket}/${objectKey}`
    const signature = createHmac('sha1', creds.accessKeySecret).update(stringToSign).digest('base64')
    const url = `${scheme}://${bucket}.${endpoint}/${objectKey.split('/').map(encodeURIComponent).join('/')}`
    const res = await fetchFn(url, {
      method,
      headers: { Date: date, Authorization: `OSS ${creds.accessKeyId}:${signature}`, ...(contentType ? { 'Content-Type': contentType } : {}), ...ossHeaders },
      ...(body !== undefined ? { body } : {})
    })
    return res
  }
  const fail = (op, status) => new Error(`OSS ${op}失败：HTTP ${status}`)
  return {
    kind: 'oss',
    async get(key) {
      const res = await request('GET', key)
      if (res.status === 404) return undefined
      if (!res.ok) throw fail('读取', res.status)
      return await res.text()
    },
    async put(key, value) {
      const res = await request('PUT', key, value)
      if (!res.ok) throw fail('写入', res.status)
    },
    async del(key) {
      const res = await request('DELETE', key)
      if (!res.ok && res.status !== 404) throw fail('删除', res.status)
    }
  }
}

// ---- 静态文件（手机网页）----
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
}

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff'
}

/** 找手机网页目录：显式配置 → 与 server.mjs 同目录的 mobile/（FC 部署包）→ 仓库里的 ../mobile。 */
export function findStaticDir(explicit, here = dirname(fileURLToPath(import.meta.url))) {
  if (explicit) return resolve(explicit)
  for (const c of [join(here, 'mobile'), join(here, '..', 'mobile')]) if (existsSync(join(c, 'index.html'))) return c
  return join(here, '..', 'mobile')
}

/**
 * 创建中继。返回 { handler, close, waiters }：handler 是 (req, res) 处理函数，可挂在任何 http(s) 服务上。
 * opts: storage、adminToken（明文，仅用来算 SHA-256，随后丢弃）、now、setTimer / clearTimer、log、staticDir、ignoreWait。
 */
export function createRelay(opts) {
  const { storage } = opts
  const now = opts.now ?? Date.now
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t))
  const log = opts.log ?? ((line) => console.log(line))
  const staticDir = opts.staticDir ?? findStaticDir()
  const ignoreWait = opts.ignoreWait ?? false
  if (!opts.adminToken) throw new Error('必须配置管理口令')
  const adminHash = sha256Hex(opts.adminToken)

  // 限流：固定一分钟窗口计数；只对已登记的通道和管理接口计数，map 不会被随机 id 撑大。
  const windows = new Map()
  const hit = (bucket, limit) => {
    const t = now()
    const w = windows.get(bucket)
    if (!w || t - w.start >= 60_000) {
      windows.set(bucket, { start: t, n: 1 })
      if (windows.size > 5000) for (const [k, v] of windows) if (t - v.start >= 60_000) windows.delete(k)
      return true
    }
    w.n++
    return w.n <= limit
  }

  // 同一通道的"读-改-写"串行（FC 最大实例数 1，进程内加锁即可）
  const locks = new Map()
  const withLock = (id, fn) => {
    const prev = locks.get(id) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.catch(() => undefined)
    locks.set(id, tail)
    void tail.then(() => {
      if (locks.get(id) === tail) locks.delete(id)
    })
    return run
  }

  // 长轮询等待者：通道 id → 回调集合
  const waiters = new Map()
  const waiterCount = () => [...waiters.values()].reduce((n, s) => n + s.size, 0)

  const keyOf = (id, name) => `channels/${id}/${name}`
  const readJson = async (key) => {
    const text = await storage.get(key)
    if (text === undefined) return undefined
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  }

  const json = (res, status, body, extra = {}) => {
    const text = body === undefined ? '' : JSON.stringify(body)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra })
    res.end(text)
  }
  const err = (res, status, message) => json(res, status, { error: message })

  const bearer = (req) => {
    const h = req.headers.authorization
    const m = typeof h === 'string' ? /^Bearer (.+)$/.exec(h) : null
    return m ? m[1] : undefined
  }

  /** 读请求正文，超过上限立即中止并返回 undefined（调用方回 413）。 */
  const readBody = (req, limit) =>
    new Promise((resolveBody) => {
      const declared = Number(req.headers['content-length'])
      if (Number.isFinite(declared) && declared > limit) {
        req.resume()
        return resolveBody(undefined)
      }
      const chunks = []
      let size = 0
      let over = false
      req.on('data', (c) => {
        size += c.length
        if (size > limit) over = true
        else chunks.push(c)
      })
      req.on('end', () => resolveBody(over ? undefined : Buffer.concat(chunks).toString('utf8')))
      req.on('error', () => resolveBody(undefined))
    })

  /** 线上消息的形状校验：{ v:1, seq:整数, iv:字符串, ct:字符串 }（中继不解密，只保证结构）。 */
  const parseWire = (text) => {
    try {
      const m = JSON.parse(text)
      if (!m || typeof m !== 'object' || Array.isArray(m)) return undefined
      if (m.v !== 1 || !Number.isSafeInteger(m.seq) || m.seq < 0 || typeof m.iv !== 'string' || typeof m.ct !== 'string') return undefined
      return { v: 1, seq: m.seq, iv: m.iv, ct: m.ct }
    } catch {
      return undefined
    }
  }

  const pruneQueue = (queue) => queue.filter((c) => now() - c.at < COMMAND_TTL_MS)

  // ---- 路由 ----
  async function handleApi(req, res, url) {
    const path = url.pathname
    // POST /v1/channels：管理口令
    if (path === '/v1/channels') {
      if (req.method !== 'POST') return err(res, 405, '方法不允许')
      if (!hit('admin', ADMIN_RATE_PER_MIN)) return err(res, 429, '管理接口请求太频繁')
      const token = bearer(req)
      if (!token || !hashEquals(sha256Hex(token), adminHash)) return err(res, 401, '管理口令不正确')
      const body = await readBody(req, 4096)
      let p
      try {
        p = body === undefined ? undefined : JSON.parse(body)
      } catch {
        p = undefined
      }
      if (!p || typeof p.channelId !== 'string' || !CHANNEL_ID_RE.test(p.channelId) || !HASH_RE.test(p.deskTokenHash ?? '') || !HASH_RE.test(p.phoneTokenHash ?? '')) return err(res, 400, '通道参数不合法')
      return withLock(p.channelId, async () => {
        if ((await storage.get(keyOf(p.channelId, 'meta.json'))) !== undefined) return err(res, 409, '通道已存在')
        await storage.put(keyOf(p.channelId, 'meta.json'), JSON.stringify({ deskTokenHash: p.deskTokenHash, phoneTokenHash: p.phoneTokenHash, createdAt: now() }))
        return json(res, 201, { ok: true })
      })
    }

    const m = /^\/v1\/channels\/([^/]+)(?:\/(snapshot|commands))?$/.exec(path)
    if (!m) return err(res, 404, '未找到')
    const id = m[1]
    const sub = m[2]
    if (!CHANNEL_ID_RE.test(id)) return err(res, 404, '通道不存在')
    const meta = await readJson(keyOf(id, 'meta.json'))
    if (!meta) return err(res, 404, '通道不存在')
    if (!hit(`ch:${id}`, CHANNEL_RATE_PER_MIN)) return err(res, 429, '请求太频繁')
    const token = bearer(req)
    const tokenHash = token ? sha256Hex(token) : undefined
    const isDesk = tokenHash !== undefined && hashEquals(tokenHash, meta.deskTokenHash)
    const isPhone = tokenHash !== undefined && hashEquals(tokenHash, meta.phoneTokenHash)

    if (!sub) {
      if (req.method !== 'DELETE') return err(res, 405, '方法不允许')
      if (!isDesk) return err(res, 401, '鉴权失败')
      return withLock(id, async () => {
        await Promise.all(['meta.json', 'snapshot.json', 'commands.json'].map((n) => storage.del(keyOf(id, n))))
        return json(res, 200, { ok: true })
      })
    }

    if (sub === 'snapshot') {
      if (req.method === 'PUT') {
        if (!isDesk) return err(res, 401, '鉴权失败')
        const body = await readBody(req, SNAPSHOT_MAX_BYTES)
        if (body === undefined) return err(res, 413, '快照超过 512KB')
        const msg = parseWire(body)
        if (!msg) return err(res, 400, '消息格式不对')
        await storage.put(keyOf(id, 'snapshot.json'), JSON.stringify({ msg, receivedAt: now() }))
        return json(res, 200, { ok: true })
      }
      if (req.method === 'GET') {
        if (!isPhone) return err(res, 401, '鉴权失败')
        const snap = await readJson(keyOf(id, 'snapshot.json'))
        if (!snap) return err(res, 404, '还没有快照')
        return json(res, 200, { msg: snap.msg, receivedAt: snap.receivedAt, now: now() })
      }
      return err(res, 405, '方法不允许')
    }

    // commands
    if (req.method === 'POST') {
      if (!isPhone) return err(res, 401, '鉴权失败')
      const body = await readBody(req, COMMAND_MAX_BYTES)
      if (body === undefined) return err(res, 413, '指令超过 16KB')
      const msg = parseWire(body)
      if (!msg) return err(res, 400, '消息格式不对')
      return withLock(id, async () => {
        const queue = pruneQueue((await readJson(keyOf(id, 'commands.json'))) ?? [])
        if (queue.length >= QUEUE_MAX) return err(res, 429, '指令队列已满')
        queue.push({ msg, at: now() })
        await storage.put(keyOf(id, 'commands.json'), JSON.stringify(queue))
        // 唤醒该通道挂起的长轮询
        for (const wake of [...(waiters.get(id) ?? [])]) wake()
        return json(res, 202, { ok: true, queued: queue.length })
      })
    }
    if (req.method === 'GET') {
      if (!isDesk) return err(res, 401, '鉴权失败')
      const take = () =>
        withLock(id, async () => {
          const queue = pruneQueue((await readJson(keyOf(id, 'commands.json'))) ?? [])
          if (queue.length === 0) return []
          await storage.put(keyOf(id, 'commands.json'), JSON.stringify([]))
          return queue.map((c) => c.msg)
        })
      let commands = await take()
      const wait = Math.min(Math.max(Number(url.searchParams.get('wait')) || 0, 0), WAIT_MAX_SEC)
      if (commands.length === 0 && wait > 0 && !ignoreWait) {
        // 长轮询：挂起到有新指令、超时或客户端断开（FC 部署 ignoreWait，立即返回空列表）
        await new Promise((done) => {
          const set = waiters.get(id) ?? new Set()
          waiters.set(id, set)
          let timer
          const finish = () => {
            clearTimer(timer)
            set.delete(finish)
            if (set.size === 0) waiters.delete(id)
            res.off('close', finish)
            done()
          }
          timer = setTimer(finish, wait * 1000)
          set.add(finish)
          res.on('close', finish)
        })
        if (res.destroyed) return undefined
        commands = await take()
      }
      return json(res, 200, { commands })
    }
    return err(res, 405, '方法不允许')
  }

  async function handleStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return err(res, 405, '方法不允许')
    if (url.pathname === '/m') {
      res.writeHead(301, { Location: '/m/', ...SECURITY_HEADERS })
      return res.end()
    }
    let rel
    try {
      rel = decodeURIComponent(url.pathname.slice('/m/'.length))
    } catch {
      return err(res, 400, '路径不合法')
    }
    if (rel === '' || rel.endsWith('/')) rel += 'index.html'
    const file = normalize(join(staticDir, rel))
    if (rel.includes('\0') || (file !== staticDir && !file.startsWith(staticDir + sep))) return err(res, 404, '未找到')
    try {
      const st = await stat(file)
      if (!st.isFile()) return err(res, 404, '未找到')
      const data = await readFile(file)
      // service worker 与页面外壳不长缓存，更新才能及时生效
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache', 'Content-Length': data.length, ...SECURITY_HEADERS })
      return res.end(req.method === 'HEAD' ? undefined : data)
    } catch {
      return err(res, 404, '未找到')
    }
  }

  const handler = async (req, res) => {
    const started = now()
    const url = new URL(req.url ?? '/', 'http://relay.local')
    // 日志里的通道 id 打码，不记查询串、正文、token
    const logPath = url.pathname.replace(/^(\/v1\/channels\/)[^/]+/, '$1…')
    res.on('finish', () => log(`${req.method} ${logPath} ${res.statusCode} ${now() - started}ms`))
    try {
      opts.beforeRequest?.(req)
      if (url.pathname === '/m' || url.pathname.startsWith('/m/')) return await handleStatic(req, res, url)
      if (url.pathname === '/v1/channels' || url.pathname.startsWith('/v1/channels/')) return await handleApi(req, res, url)
      if (url.pathname === '/healthz') return json(res, 200, { ok: true })
      return err(res, 404, '未找到')
    } catch (e) {
      // 内部错误只记类别，不透出细节（可能含存储请求信息）
      log(`ERROR ${req.method} ${logPath} ${e instanceof Error ? e.message.slice(0, 120) : 'unknown'}`)
      if (!res.headersSent) return err(res, 500, '中继内部错误')
      res.end()
    }
  }

  return { handler, waiters: waiterCount }
}

// ---- 启动（node server.mjs）----

/** FC 运行时注入的 STS 凭据：优先取每个请求头里的（FC 3.0 Web 函数），其次环境变量。只留内存。 */
function credsFrom(env, headers) {
  const id = headers?.['x-fc-access-key-id'] ?? env.ALIBABA_CLOUD_ACCESS_KEY_ID
  const secret = headers?.['x-fc-access-key-secret'] ?? env.ALIBABA_CLOUD_ACCESS_KEY_SECRET
  const token = headers?.['x-fc-security-token'] ?? env.ALIBABA_CLOUD_SECURITY_TOKEN
  return typeof id === 'string' && typeof secret === 'string' ? { accessKeyId: id, accessKeySecret: secret, securityToken: typeof token === 'string' ? token : undefined } : undefined
}

export function buildFromEnv(env = process.env) {
  const adminToken = env.RELAY_ADMIN_TOKEN ?? (env.RELAY_ADMIN_TOKEN_FILE ? readFileSync(env.RELAY_ADMIN_TOKEN_FILE, 'utf8').trim() : undefined)
  if (!adminToken) throw new Error('缺少管理口令：设置 RELAY_ADMIN_TOKEN 或 RELAY_ADMIN_TOKEN_FILE')
  const kind = env.RELAY_STORAGE ?? (env.RELAY_OSS_BUCKET ? 'oss' : 'file')
  let latestCreds = credsFrom(env)
  let storage
  if (kind === 'oss') {
    if (!env.RELAY_OSS_BUCKET || !env.RELAY_OSS_ENDPOINT) throw new Error('OSS 存储需要 RELAY_OSS_BUCKET 与 RELAY_OSS_ENDPOINT')
    storage = createOssStorage({ bucket: env.RELAY_OSS_BUCKET, endpoint: env.RELAY_OSS_ENDPOINT, prefix: env.RELAY_OSS_PREFIX ?? 'flagship-relay/', getCreds: () => latestCreds })
  } else if (kind === 'memory') storage = createMemoryStorage()
  else storage = createFileStorage(resolve(env.RELAY_DATA_DIR ?? './data'))
  const relay = createRelay({
    storage,
    adminToken,
    staticDir: findStaticDir(env.RELAY_STATIC_DIR),
    ignoreWait: env.RELAY_IGNORE_WAIT === '1' || (env.RELAY_IGNORE_WAIT !== '0' && kind === 'oss'),
    beforeRequest: (req) => {
      latestCreds = credsFrom(env, req.headers) ?? latestCreds
    }
  })
  return { relay, storage, kind }
}

async function main() {
  const env = process.env
  const { relay, kind } = buildFromEnv(env)
  const tls = env.RELAY_TLS_CERT && env.RELAY_TLS_KEY ? { cert: readFileSync(env.RELAY_TLS_CERT), key: readFileSync(env.RELAY_TLS_KEY) } : undefined
  const server = tls ? createHttpsServer(tls, relay.handler) : createHttpServer(relay.handler)
  const onFc = Boolean(env.FC_FUNCTION_NAME || env.FC_SERVER_PORT)
  const port = Number(env.PORT ?? env.FC_SERVER_PORT ?? (tls ? 8443 : 8080))
  const host = env.HOST ?? (tls || onFc ? '0.0.0.0' : '127.0.0.1')
  server.listen(port, host, () => console.log(`relay 已启动 ${tls ? 'https' : 'http'}://${host}:${port}（存储：${kind}）`))
  const stop = () => server.close(() => process.exit(0))
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`relay 启动失败：${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  })
}
