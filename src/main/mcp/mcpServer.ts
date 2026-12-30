import { timingSafeEqual } from 'node:crypto'
import { mkdir, writeFile, chmod } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { registerAssistantTools, type AssistantToolContext } from '../research/assistantTools'
import { registerTools, type ToolContext } from './tools'
import { EXTERNAL_PATH } from '../../shared/externalMessages'
import { COORDINATOR_MCP_PROJECT, registerCoordinatorTools, type CoordinatorToolContext } from '../coordinator/tools'
import { registerSetupTools, SETUP_MCP_PROJECT, type SetupToolContext } from './setupTools'

export type { ToolContext } from './tools'

export interface McpServerOptions {
  port: number
  resolve: (project: string, session: string, token: string) => ToolContext | undefined | Promise<ToolContext | undefined>
  /** 建项目助手会话（项目段为 SETUP_MCP_PROJECT，TK-472）：只注册 setup_* 工具；缺省时这类请求一律 401 */
  resolveSetup?: (session: string, token: string) => SetupToolContext | undefined
  /** 跨项目协调者（项目段为 COORDINATOR_MCP_PROJECT）：只注册它自己的只读工具 */
  resolveCoordinator?: (session: string, token: string) => CoordinatorToolContext | undefined
  /** 调研助手（research/）：只注册它自己的只读工具；凭证只在那次调研运行期间有效 */
  resolveResearch?: (project: string, session: string, token: string) => AssistantToolContext | undefined
  /** `flagship` 命令行的接口（D-117）：独立路径、独立凭证，只有发消息与列会话；缺省时一律 401 */
  external?: ExternalApi
}

export interface ExternalApi {
  token: string
  send: (body: unknown) => Promise<unknown>
  sessions: (body: unknown) => Promise<unknown>
}

/** 常量时间比较（先比长度）；供 resolve 实现使用。 */
export function tokenMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected)
  const b = Buffer.from(actual)
  return a.length === b.length && timingSafeEqual(a, b)
}

const MAX_BODY = 4 * 1024 * 1024

const OVERSIZE_DRAIN_TIMEOUT_MS = 10_000

class BodyTooLargeError extends Error {}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooBig = false
    req.on('data', (c: Buffer) => {
      if (tooBig) return
      size += c.length
      if (size > MAX_BODY) {
        // 继续读完并丢弃剩余上传，'end' 后再报 413：带着未读数据响应并关闭连接会触发
        // RST/EPIPE，客户端既读不到 413 也会报写错误。慢速/无限上传由超时兜底断开。
        tooBig = true
        chunks.length = 0
        const timer = setTimeout(() => req.destroy(), OVERSIZE_DRAIN_TIMEOUT_MS)
        timer.unref()
        req.once('close', () => clearTimeout(timer))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (tooBig) return reject(new BodyTooLargeError('请求体过大'))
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
  resolve: McpServerOptions['resolve'],
  resolveSetup?: McpServerOptions['resolveSetup'],
  resolveResearch?: McpServerOptions['resolveResearch'],
  resolveCoordinator?: McpServerOptions['resolveCoordinator'],
  external?: ExternalApi
): Promise<void> {
  // 未认证可达：任何路径/编码错误都与"未知会话/错误 token"返回完全相同的 401。
  let names: [string, string] | undefined
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const m = /^\/mcp\/([^/]+)\/([^/]+)$/.exec(url.pathname)
    if (m) names = [decodeURIComponent(m[1]), decodeURIComponent(m[2])]
  } catch {
    names = undefined
  }
  const auth = req.headers.authorization ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : ''
  const action = req.url === EXTERNAL_PATH.send ? external?.send : req.url === EXTERNAL_PATH.sessions ? external?.sessions : undefined
  if (external && action && req.method === 'POST' && tokenMatches(external.token, token)) {
    try {
      return sendJson(res, 200, await action(await readBody(req)))
    } catch (e) {
      return sendJson(res, e instanceof BodyTooLargeError ? 413 : 400, { error: e instanceof Error ? e.message : String(e) })
    }
  }
  let register: ((server: McpServer) => void) | undefined
  if (names !== undefined && token !== '') {
    if (names[0] === SETUP_MCP_PROJECT) {
      const setup = resolveSetup?.(names[1], token)
      if (setup) register = (server) => registerSetupTools(server, setup)
    } else if (names[0] === COORDINATOR_MCP_PROJECT) {
      const coordinator = resolveCoordinator?.(names[1], token)
      if (coordinator) register = (server) => registerCoordinatorTools(server, coordinator)
    } else {
      const assistant = resolveResearch?.(names[0], names[1], token)
      const ctx = assistant ? undefined : await resolve(names[0], names[1], token)
      if (assistant) register = (server) => registerAssistantTools(server, assistant)
      else if (ctx) register = (server) => registerTools(server, ctx)
    }
  }
  if (!register) return sendJson(res, 401, { error: 'unauthorized' })
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return sendJson(res, 405, { error: 'method not allowed' })
  }

  let body: unknown
  try {
    body = await readBody(req)
  } catch (e) {
    if (e instanceof BodyTooLargeError) {
      return sendJson(res, 413, { error: e.message })
    }
    return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) })
  }

  // 无状态模式：每个请求新建 server + transport。
  const server = new McpServer({ name: 'flagship', version: '0.1.0' })
  register(server)
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  })
  res.on('close', () => {
    // server.close() 会一并关闭 transport。
    server.close().catch((e: unknown) => {
      console.error('[MCP] 关闭请求资源失败：', e instanceof Error ? e.message : String(e))
    })
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, body)
}

export async function startMcpServer(opts: McpServerOptions): Promise<{ close(): Promise<void> }> {
  const httpServer = createServer((req, res) => {
    handle(req, res, opts.resolve, opts.resolveSetup, opts.resolveResearch, opts.resolveCoordinator, opts.external).catch((e: unknown) => {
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
  for (const [label, v] of [['项目', opts.project], ['会话', opts.session]] as const) {
    if (v === '' || /[/\\]/.test(v) || v.includes('..')) {
      throw new Error(`非法的${label}名称：${v}（不能为空，也不能包含 / \\ 或 ..）`)
    }
  }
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
