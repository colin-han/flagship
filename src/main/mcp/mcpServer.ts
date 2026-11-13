import { timingSafeEqual } from 'node:crypto'
import { mkdir, writeFile, chmod } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { registerTools, type ToolContext } from './tools'

export type { ToolContext } from './tools'

export interface McpServerOptions {
  port: number
  resolve: (project: string, session: string, token: string) => ToolContext | undefined
}

/** 常量时间比较（先比长度）；供 resolve 实现使用。 */
export function tokenMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected)
  const b = Buffer.from(actual)
  return a.length === b.length && timingSafeEqual(a, b)
}

const MAX_BODY = 4 * 1024 * 1024

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(raw === '' ? undefined : JSON.parse(raw))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  resolve: McpServerOptions['resolve']
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const m = /^\/mcp\/([^/]+)\/([^/]+)$/.exec(url.pathname)
  if (!m) return sendJson(res, 404, { error: 'not found' })
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return sendJson(res, 405, { error: 'method not allowed' })
  }
  const auth = req.headers.authorization ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : ''
  const ctx = token === '' ? undefined : resolve(decodeURIComponent(m[1]), decodeURIComponent(m[2]), token)
  if (!ctx) return sendJson(res, 401, { error: 'unauthorized' })

  let body: unknown
  try {
    body = await readBody(req)
  } catch (e) {
    return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) })
  }

  // 无状态模式：每个请求新建 server + transport。
  const server = new McpServer({ name: 'flagship', version: '0.1.0' })
  registerTools(server, ctx)
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, body)
}

export async function startMcpServer(opts: McpServerOptions): Promise<{ close(): Promise<void> }> {
  const httpServer = createServer((req, res) => {
    handle(req, res, opts.resolve).catch((e: unknown) => {
      console.error('[MCP] 处理请求失败：', e instanceof Error ? e.message : String(e))
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' })
      else res.end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(opts.port, '127.0.0.1', () => {
      httpServer.off('error', reject)
      resolve()
    })
  })
  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()))
        httpServer.closeAllConnections()
      })
  }
}

/** 写入会话的 --mcp-config 文件（权限 600）。token 由调用方（SessionManager）生成并传入，此处不生成。 */
export async function writeMcpConfig(
  dir: string,
  opts: { port: number; project: string; session: string; token: string }
): Promise<string> {
  const mcpDir = join(dir, 'mcp')
  await mkdir(mcpDir, { recursive: true })
  const file = join(mcpDir, `${opts.session}.json`)
  const config = {
    mcpServers: {
      flagship: {
        type: 'http',
        url: `http://127.0.0.1:${opts.port}/mcp/${encodeURIComponent(opts.project)}/${encodeURIComponent(opts.session)}`,
        headers: { Authorization: `Bearer ${opts.token}` }
      }
    }
  }
  await writeFile(file, JSON.stringify(config, null, 2), { mode: 0o600 })
  await chmod(file, 0o600)
  return file
}
