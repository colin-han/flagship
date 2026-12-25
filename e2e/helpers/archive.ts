import { expect } from '@playwright/test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AppInstance } from './app'

/**
 * 归档前沟通（docs/requirements/project-archive.md §11）的 e2e 辅助：claude 是 stub，不会自己干活，
 * 这里用项目 architect 会话的 MCP 配置（token 与地址）直接调工具，模拟 architect 提交清单并定论——走的是同一条服务端路径。
 */

interface McpConfig {
  url: string
  headers: Record<string, string>
}

function sessionMcp(app: AppInstance, slug: string, file: RegExp): McpConfig | undefined {
  const dir = join(app.env.dataDir, 'projects', slug, 'mcp')
  if (!existsSync(dir)) return undefined
  const found = readdirSync(dir).find((f) => file.test(f))
  if (!found) return undefined
  return (JSON.parse(readFileSync(join(dir, found), 'utf8')) as { mcpServers: { flagship: McpConfig } }).mcpServers.flagship
}

let rpcSeq = 0

/** 以某个会话的身份调一个 flagship MCP 工具（按它的 MCP 配置文件名找），返回文本结果；工具报错时抛出。 */
export async function sessionCall(app: AppInstance, slug: string, file: RegExp, name: string, args: Record<string, unknown>): Promise<string> {
  await expect.poll(() => sessionMcp(app, slug, file) !== undefined, { message: '会话的 MCP 配置应已写出', timeout: 60_000 }).toBe(true)
  const mcp = sessionMcp(app, slug, file) as McpConfig
  const res = await fetch(mcp.url, {
    method: 'POST',
    headers: { ...mcp.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcSeq, method: 'tools/call', params: { name, arguments: args } })
  })
  const body = (await res.json()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message?: string } }
  const text = body.result?.content?.[0]?.text ?? body.error?.message ?? ''
  if (body.error || body.result?.isError) throw new Error(`${name} 失败：${text}`)
  return text
}

/** 以 architect 身份调用。 */
export const architectCall = (app: AppInstance, slug: string, name: string, args: Record<string, unknown>): Promise<string> => sessionCall(app, slug, /architect\.json$/, name, args)

/** 等到项目有进行中的归档请求（点「归档」后），返回请求号与讨论号。 */
export async function activeArchiveRequest(app: AppInstance, slug: string): Promise<{ id: string; discussionId: string }> {
  let found: { id: string; discussionId: string } | undefined
  await expect
    .poll(
      async () => {
        const list = await app.window.evaluate(() => window.flagship.listArchiveRequests())
        const r = list.find((x) => x.slug === slug && x.discussionId)
        found = r ? { id: r.id, discussionId: r.discussionId as string } : undefined
        return found !== undefined
      },
      { message: `${slug} 应有进行中的归档请求`, timeout: 60_000 }
    )
    .toBe(true)
  return found as { id: string; discussionId: string }
}

/** 模拟 architect：提交清单 → 主题写好结论 → 讨论定论（定论后 app 弹确认框）。 */
export async function settleArchivePlan(app: AppInstance, slug: string, plan: { include: Array<{ path: string; reason: string }>; cleanup: Array<{ path: string; reason: string }> } = { include: [], cleanup: [] }): Promise<{ id: string; discussionId: string }> {
  const req = await activeArchiveRequest(app, slug)
  await architectCall(app, slug, 'archive_plan_set', { requestId: req.id, ...plan })
  await architectCall(app, slug, 'discussion_update_topic', {
    id: req.discussionId,
    reason: '用户已确认归档清单',
    content: `归档清单已和用户确认（打包 ${plan.include.length} 项、清理 ${plan.cleanup.length} 项）。\n\n## 结论\n\n按已提交的清单归档。\n`
  })
  await architectCall(app, slug, 'discussion_reply', { id: req.discussionId, body: '清单已确认，定论。', status: 'settled' })
  return req
}
