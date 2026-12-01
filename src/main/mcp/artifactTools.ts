import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { safeRelPath, type ArtifactHistoryItem, type ArtifactListItem } from '../../shared/artifacts'
import { isWorker } from '../../shared/roles'
import type { ArtifactService } from '../artifacts/artifactService'
import type { BoardStore } from '../store/boardStore'
import type { ProjectConfig } from '../../shared/types'

/**
 * Artifact 的 MCP 工具（TK-339 / D-64）：
 * - 所有角色可读：artifact_list / artifact_get；
 * - 写（artifact_reply / artifact_write / artifact_rename）：architect；
 *   worker 只有在传入自己负责、执行中、且标题或正文提到该文档路径的任务（task=TK-n）时可写（architect 把大改动拆成任务时，在任务里写明文档路径）。
 * 文档写入与提交由 app 在集成目录持锁完成，agent 不直接改集成目录。
 */

export interface ArtifactToolContext {
  project: ProjectConfig
  session: string
  sessionNames: Record<string, string>
  board: BoardStore
  artifacts?: ArtifactService
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

async function guarded(fn: () => Promise<string>): Promise<ToolResult> {
  try {
    return { content: [{ type: 'text', text: await fn() }] }
  } catch (e) {
    return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
  }
}

const fmtTime = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').slice(0, 16)

const itemLine = (d: ArtifactListItem): string =>
  `- \`${d.id}\` ${d.title}（${d.kind}${d.folder ? '，文件夹文档' : ''}；更新 ${fmtTime(d.mtime)}${d.pinned ? '；Pin' : ''}${d.pending > 0 ? `；${d.pending} 条讨论未入库` : ''}）`

const historyText = (h: readonly ArtifactHistoryItem[]): string =>
  h.length === 0 ? '（无）' : h.map((m) => `### ${m.at.replace('T', ' ').slice(0, 16)} · ${m.actor}${m.pending ? '（未入库）' : ''}\n\n${m.body}`).join('\n\n')

/** 写权限：architect；worker 须带自己负责、执行中、提到该文档的任务 */
export async function assertArtifactWriter(ctx: ArtifactToolContext, doc: string, task: string | undefined): Promise<void> {
  const role = Object.entries(ctx.sessionNames).find(([, name]) => name === ctx.session)?.[0]
  if (role === 'architect') return
  const cfg = ctx.project.sessions.find((s) => s.role === role)
  if (!cfg || !isWorker(cfg)) throw new Error('只有 architect（及按任务授权的 worker）可以修改 artifact；其他角色只读')
  if (!task) throw new Error('worker 修改 artifact 须传 task=<你负责的 TK-n>，且该任务的标题或正文写明了文档路径')
  const t = await ctx.board.getTask(task)
  if (t.assignee !== ctx.session) throw new Error(`${t.id} 的负责人不是你，不能据此修改 artifact`)
  if (t.status !== 'in_progress') throw new Error(`${t.id} 不在执行中（${t.status}），不能据此修改 artifact`)
  const id = safeRelPath(doc) ?? doc
  if (!`${t.title}\n${t.body}`.includes(id)) throw new Error(`${t.id} 的标题和正文都没有提到文档 ${id}，不能据此修改它（请 architect 在任务里写明文档路径）`)
}

export function registerArtifactTools(server: McpServer, ctx: ArtifactToolContext): void {
  const svc = (): ArtifactService => {
    const a = ctx.artifacts
    if (!a?.enabled()) throw new Error('本项目没有配置 Artifact 目录（项目设置 → 基本信息 → Artifact 目录）')
    return a
  }
  const taskParam = z.string().optional().describe('worker 必填：你负责的执行中任务 TK-n，任务标题或正文须写明该文档路径；architect 不用传')

  server.registerTool(
    'artifact_list',
    { description: 'Artifact（项目 artifact 目录下的文档）列表：文档 id（相对路径）、标题、类型、更新时间、未入库讨论条数；query 按标题与内容搜索。所有角色可读', inputSchema: { query: z.string().optional() } },
    ({ query }) =>
      guarded(async () => {
        const a = svc()
        if (query?.trim()) {
          const hits = await a.search(query)
          return hits.length === 0 ? '（没有匹配的文档）' : hits.map((h) => `${itemLine(h.doc)}${h.snippet ? `\n  …${h.snippet}…` : ''}`).join('\n')
        }
        const list = await a.list()
        return list.length === 0 ? `（${ctx.project.artifactDir} 下还没有文档）` : `Artifact 目录：${ctx.project.artifactDir}（以集成目录 / 主工作分支为准）\n${list.map(itemLine).join('\n')}`
      })
  )

  server.registerTool(
    'artifact_get',
    { description: '读取文档：主文件全文与讨论历史（仓库里的 .discussion.json + 未入库的暂存）。doc 为文档 id 或主文件路径。所有角色可读', inputSchema: { doc: z.string() } },
    ({ doc }) =>
      guarded(async () => {
        const r = await svc().get(doc)
        const d = r.doc
        return [
          `# ${d.title}`,
          `文档 id：\`${d.id}\`；主文件：\`${ctx.project.artifactDir}/${d.main}\`（${d.kind}${d.folder ? '，文件夹文档，同目录其他文件是资源' : ''}）；讨论文件：\`${ctx.project.artifactDir}/${d.discussion}\``,
          `## 内容\n\n${r.content}`,
          `## 讨论历史\n\n${historyText(r.history)}`
        ].join('\n\n')
      })
  )

  server.registerTool(
    'artifact_reply',
    { description: '回答用户关于某个文档的提问：写入该文档的讨论（先暂存在 app 数据目录，文档更新时或每天 00:00 随 .discussion.json 入库）。用户在文档面板里看到。architect（及按任务授权的 worker）可用', inputSchema: { doc: z.string(), body: z.string().min(1), task: taskParam } },
    ({ doc, body, task }) =>
      guarded(async () => {
        const a = svc()
        await assertArtifactWriter(ctx, doc, task)
        const d = await a.addMessage(doc, ctx.session, body)
        return `已回复文档 ${d.id}（未入库讨论 ${d.pending} 条）`
      })
  )

  server.registerTool(
    'artifact_write',
    {
      description:
        '写入 / 新建文档并由 app 提交到主工作分支（集成目录；不走任务分支与合并请求）：files 的 path 相对 Artifact 目录，可一次写多个（文件夹文档的主文件与资源）；doc 为已有文档 id 时该文档的暂存讨论在同一提交入库，doc 为不存在的路径时视为新建。提交信息 `docs(artifact): <summary>`。集成目录正在合并 / 发布同步时会等待重试（最长约 10 分钟）。architect（及按任务授权的 worker）可用；不能直接写 .discussion.json',
      inputSchema: { doc: z.string(), files: z.array(z.object({ path: z.string(), content: z.string() })).min(1).max(50), summary: z.string().min(1).max(200), task: taskParam }
    },
    ({ doc, files, summary, task }) =>
      guarded(async () => {
        const a = svc()
        await assertArtifactWriter(ctx, doc, task)
        const r = await a.write(doc, files, summary)
        return r.commit ? `已写入并提交 ${r.doc.id}（${r.commit.slice(0, 7)}）` : `${r.doc.id} 内容没有变化，未提交`
      })
  )

  server.registerTool(
    'artifact_rename',
    { description: '改名 / 移动文档：app 用 git mv 同时移动文档与讨论文件（暂存讨论随之改键）并提交。单文件文档 newPath 为新文件路径（.md / .html），文件夹文档为新文件夹路径。architect（及按任务授权的 worker）可用', inputSchema: { doc: z.string(), newPath: z.string(), task: taskParam } },
    ({ doc, newPath, task }) =>
      guarded(async () => {
        const a = svc()
        await assertArtifactWriter(ctx, doc, task)
        const r = await a.rename(doc, newPath)
        return `已改名为 ${r.doc.id}${r.commit ? `（${r.commit.slice(0, 7)}）` : ''}`
      })
  )
}
