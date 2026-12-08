import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { draftSummary, type DraftOp, type SetupDraft } from '../../shared/setupDraft'

/**
 * 建项目助手（D-96 场景一，TK-472）的专用 MCP 工具：只改窗口里的预览草案，绝不写看板。
 * 与团队会话的工具（tools.ts）完全分开：助手会话只能看到这里注册的 setup_* 工具。
 */

/** 助手会话 MCP 地址里的「项目」段：不是合法的项目标识（项目标识必须以字母开头），不会与真实项目冲突 */
export const SETUP_MCP_PROJECT = '_setup'

export interface SetupToolContext {
  /** 助手会话 id（setup-N） */
  id: string
  get(): SetupDraft
  /** 应用一个修改并推送给界面；不合法时抛错，草案不变 */
  apply(op: DraftOp): SetupDraft
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

export function registerSetupTools(server: McpServer, ctx: SetupToolContext): void {
  const run = (fn: () => SetupDraft): ToolResult => {
    try {
      return { content: [{ type: 'text', text: `已更新预览。\n${draftSummary(fn())}` }] }
    } catch (e) {
      return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
    }
  }

  server.registerTool(
    'setup_get',
    { description: '查看右侧预览里的草案全文（JSON：项目设置、D-1 需求初稿、讨论与任务草案及其 key）。用户可能在预览里改过，修改前先看一遍', inputSchema: {} },
    () => ({ content: [{ type: 'text', text: `${draftSummary(ctx.get())}\n\n${JSON.stringify(ctx.get(), null, 2)}` }] })
  )

  server.registerTool(
    'setup_settings',
    {
      description: '设置项目名称 / 主工作分支 / 项目目标（只传要改的字段）。主工作分支必须先和用户确认（分支不存在时创建时会询问是否从别的分支建）',
      inputSchema: { name: z.string().optional(), mainBranch: z.string().optional(), goal: z.string().optional() }
    },
    ({ name, mainBranch, goal }) =>
      run(() => ctx.apply({ op: 'settings', patch: { ...(name !== undefined ? { name } : {}), ...(mainBranch !== undefined ? { mainBranch } : {}), ...(goal !== undefined ? { goal } : {}) } }))
  )

  server.registerTool(
    'setup_requirement',
    { description: '写 D-1 需求初稿（markdown 全文，覆盖原稿）：项目是什么、要达到什么、已知约束', inputSchema: { text: z.string() } },
    ({ text }) => run(() => ctx.apply({ op: 'requirement', text }))
  )

  server.registerTool(
    'setup_discussion',
    {
      description: '新增一条首批讨论草案（不传 key），或按 key（如 d1）整体改写一条。讨论用于还需要和用户商量的议题',
      inputSchema: { key: z.string().optional(), title: z.string(), body: z.string() }
    },
    ({ key, title, body }) => run(() => ctx.apply({ op: 'discussion', ...(key !== undefined ? { key } : {}), title, body }))
  )

  server.registerTool(
    'setup_task',
    {
      description:
        '新增一条首批任务草案（不传 key），或按 key（如 t1）整体改写一条。body 用「## 背景 / ## 要做什么 / ## 验收条件」结构；priority 为 P0 / P1 / P2（缺省 P1），level 为 1–5（1 最难，缺省 3）',
      inputSchema: { key: z.string().optional(), title: z.string(), body: z.string(), priority: z.enum(['P0', 'P1', 'P2']).optional(), level: z.number().int().optional() }
    },
    ({ key, title, body, priority, level }) =>
      run(() => ctx.apply({ op: 'task', ...(key !== undefined ? { key } : {}), title, body, ...(priority ? { priority } : {}), ...(level !== undefined ? { level } : {}) }))
  )

  server.registerTool(
    'setup_remove',
    { description: '按 key 删除一条讨论或任务草案', inputSchema: { key: z.string() } },
    ({ key }) => run(() => ctx.apply({ op: 'remove', key }))
  )
}
