import { createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerTools, type ToolContext } from './tools'

/**
 * MCP 工具定义的版本（TK-106）：会话启动时从 `tools/list` 拿到的工具名、描述与参数 schema 的内容哈希。
 *
 * 为什么需要：Claude Code 会话在**进程启动时**拉取一次工具列表并缓存；app 升级后 MCP 服务的工具参数变了
 * （如 task_update 新增 schedule），已在运行的会话仍用旧 schema。本服务是无状态 HTTP（没有会话 ID、GET 返回 405，
 * 无法推送 `notifications/tools/list_changed`），所以改为：把这个版本并入会话的"提示词版本"，落后的会话
 * 按 TK-65 的机制在空闲时自动重启（`--resume`，保留上下文；实测恢复的会话会重新拉取最新工具列表）。
 */
export function toolsVersionOf(tools: ReadonlyArray<{ name: string; description?: string; inputSchema?: unknown }>): string {
  const canonical = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? null }))
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 12)
}

let cached: Promise<string> | undefined

/** 当前 app 注册的全部 MCP 工具的版本（进程内只算一次）。 */
export function currentToolsVersion(): Promise<string> {
  cached ??= computeToolsVersion()
  return cached
}

async function computeToolsVersion(): Promise<string> {
  const server = new McpServer({ name: 'flagship', version: '0.1.0' })
  // 注册阶段只解构 ctx、看项目开关（处理函数才会真正用到它），列工具定义不需要真实上下文。
  registerTools(server, { board: undefined, events: undefined, session: '', project: {} } as unknown as ToolContext)
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'flagship-version', version: '0.1.0' })
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  try {
    const { tools } = await client.listTools()
    return toolsVersionOf(tools)
  } finally {
    await client.close()
    await server.close()
  }
}
