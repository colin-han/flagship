import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

/**
 * Artifact 的 MCP 工具已取消（D-74）：Artifact 迁移成了「绑定仓库文件的讨论」。
 * 旧会话 / 旧提示词仍可能调用这些名字，所以保留注册，统一返回明确的错误并指向对应的讨论工具。
 */

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError: true }

/** 各旧工具对应的新做法。 */
export const ARTIFACT_TOOL_REPLACEMENTS: Record<string, string> = {
  artifact_list: 'discussion_list(bound=true) 列出绑定了仓库文件的讨论（带路径）',
  artifact_get: 'discussion_get(id) 读取绑定该文件的讨论（主题就是文件内容）；文件还没有讨论时直接读仓库里的文件',
  artifact_reply: 'discussion_reply(id, body) 在绑定该文件的讨论里回复',
  artifact_write: 'discussion_update_topic(id, reason, …) 修改主题（本机草稿），方案稳定后 discussion_reply(status="settled") 定论，由 app 写进文件并提交一次；文件还没有讨论时先 discussion_bind(id, repoPath) 或 discussion_create(…, repoPath)。大改动拆成任务，worker 在任务分支上直接改文件',
  artifact_rename: 'discussion_bind(id, <新路径>) 改路径（app 执行 git mv 并提交）'
}

export const artifactRetiredText = (tool: string): string =>
  `${tool} 已取消（D-74）：Artifact 已迁移为「绑定仓库文件的讨论」。请改用：${ARTIFACT_TOOL_REPLACEMENTS[tool] ?? '讨论工具（discussion_*）'}`

export function registerArtifactTools(server: McpServer): void {
  const retired = (tool: string): ToolResult => ({ content: [{ type: 'text', text: artifactRetiredText(tool) }], isError: true })
  // 参数一律可选、不校验：旧调用无论带什么参数都得到同一条指引，而不是参数错误
  const loose = { doc: z.string().optional(), query: z.string().optional(), body: z.string().optional(), files: z.array(z.unknown()).optional(), summary: z.string().optional(), newPath: z.string().optional(), task: z.string().optional() }
  for (const tool of Object.keys(ARTIFACT_TOOL_REPLACEMENTS)) {
    server.registerTool(tool, { description: `【已取消，D-74】Artifact 已迁移为绑定仓库文件的讨论；调用会返回错误。改用：${ARTIFACT_TOOL_REPLACEMENTS[tool]}`, inputSchema: loose }, () => retired(tool))
  }
}
