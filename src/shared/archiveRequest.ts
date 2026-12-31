/**
 * 归档前沟通（用户 12-18，#22339；docs/requirements/project-archive.md §11）——主进程与界面共用的类型与纯函数。
 * 有 architect 的项目点「归档」不再直接弹确认框：app 建归档请求 AR-n 和一个讨论，architect 与用户确认
 * 「要打包的内容」和「要删除清理的内容」，用 archive_plan_set 提交清单并定论后，再弹确认框，用户确认才归档。
 */
import { formatBytes, type ArchivePreview } from './projectArchive'
import { FLAGSHIP_EVENT } from './messagePrefix'

/** 清单里的一项：绝对路径 + 理由。 */
export interface ArchivePlanItem {
  path: string
  reason: string
}

/** architect 提交的最终清单（app 校验过的；路径都已规范成绝对路径）。 */
export interface ArchivePlan {
  /** 额外打包的路径（打包到压缩包的 extra/ 下，恢复时放回原路径） */
  include: ArchivePlanItem[]
  /** 归档时删除的路径（在删除 worktree 之前删） */
  cleanup: ArchivePlanItem[]
  submittedAt: string
  submittedBy: string
}

/** discussing：沟通中；confirming：待确认（确认框）；archiving：归档中；done：已归档；cancelled：已取消。 */
export type ArchiveRequestStatus = 'discussing' | 'confirming' | 'archiving' | 'done' | 'cancelled'

export interface ArchiveRequest {
  /** AR-n */
  id: string
  slug: string
  status: ArchiveRequestStatus
  /** 项目看板上的「归档准备」讨论 D-n */
  discussionId?: string
  /** 发起归档的窗口（webContents.id）；agent 发起时缺省 → 确认框在总览窗口弹 */
  origin?: number
  createdAt: string
  updatedAt: string
  plan?: ArchivePlan
  /** 取消原因 */
  cancelReason?: string
  /** 最近一次归档失败的原因（回到 confirming，可重试） */
  lastError?: string
}

export const ARCHIVE_REQUEST_STATUS_LABEL: Record<ArchiveRequestStatus, string> = {
  discussing: '归档沟通中',
  confirming: '归档待确认',
  archiving: '归档中',
  done: '已归档',
  cancelled: '已取消'
}

/** 允许的状态迁移。 */
const TRANSITIONS: Record<ArchiveRequestStatus, readonly ArchiveRequestStatus[]> = {
  discussing: ['confirming', 'cancelled'],
  // 提交了新清单 / 讨论重新打开：回到沟通中
  confirming: ['discussing', 'archiving', 'cancelled'],
  // 归档失败或用户在「有 agent 正在工作」确认框里取消：回到待确认
  archiving: ['confirming', 'done'],
  done: [],
  cancelled: []
}

export function canTransition(from: ArchiveRequestStatus, to: ArchiveRequestStatus): boolean {
  return TRANSITIONS[from].includes(to)
}

/** 进行中（同一项目同时只能有一个）。 */
export function isActiveRequest(r: Pick<ArchiveRequest, 'status'>): boolean {
  return r.status === 'discussing' || r.status === 'confirming' || r.status === 'archiving'
}

export function activeRequestOf<T extends Pick<ArchiveRequest, 'slug' | 'status'>>(list: readonly T[], slug: string): T | undefined {
  return list.find((r) => r.slug === slug && isActiveRequest(r))
}

/**
 * 启动时恢复：上次退出时还在「归档中」的请求——项目已标记归档就算完成，否则回到「待确认」并写明原因（可以再次确认）。
 * 其余状态原样保留（沟通中的讨论还在项目看板上，待确认的下次在总览 / 侧栏点「继续归档」）。
 */
export function recoverRequests(list: readonly ArchiveRequest[], isArchived: (slug: string) => boolean, now: string): ArchiveRequest[] {
  return list.map((r) => {
    if (r.status !== 'archiving') return r
    if (isArchived(r.slug)) return { ...r, status: 'done', updatedAt: now }
    return { ...r, status: 'confirming', updatedAt: now, lastError: 'app 在归档过程中退出，归档没有完成；可以重新确认' }
  })
}

/** 编号：AR-<n>。 */
export function requestId(n: number): string {
  return `AR-${n}`
}

/** 讨论标题。 */
export function archiveDiscussionTitle(projectName: string): string {
  return `归档准备：${projectName}`
}

/** 默认清单（预检结果）：打包数据目录与未提交改动，清理全部 worktree。 */
export function defaultPlanLines(p: ArchivePreview): { include: string[]; cleanup: string[] } {
  const existing = p.worktrees.filter((w) => w.exists)
  const dirty = existing.filter((w) => w.dirtyFiles > 0)
  return {
    include: [
      `项目数据目录（任务、讨论、事件日志、附件、memory 等）：${formatBytes(p.dataBytes)}`,
      ...(dirty.length > 0 ? dirty.map((w) => `${w.label} 的未提交改动：${w.dirtyFiles} 个文件（恢复时放回）`) : ['（各 worktree 都没有未提交改动）'])
    ],
    cleanup: existing.length > 0 ? existing.map((w) => `${w.label} 的 worktree \`${w.path}\`：${formatBytes(w.bytes)}`) : ['（没有需要删除的 worktree）']
  }
}

/** 讨论主题（markdown）：预检结果 + 默认清单 + 可调整的范围 + 后续步骤。 */
export function archiveDiscussionTopic(req: Pick<ArchiveRequest, 'id'>, p: ArchivePreview): string {
  const lines = defaultPlanLines(p)
  return [
    `用户要归档项目 **${p.name}**（归档请求 ${req.id}）。归档会停止项目、把数据打包成压缩包，再删除 worktree 释放磁盘空间；主仓库、分支与提交都不动，以后可以恢复。`,
    '',
    '请 architect 调查项目里还有哪些运行数据（运行日志、测试产物、缓存、Claude Code 会话记录等），和用户确认「要一起打包的内容」和「要删除清理的内容」，再用 `archive_plan_set` 提交最终清单并定论。定论后 app 会弹出确认框，用户确认才开始归档。',
    '',
    '## 预检结果',
    '',
    `- 预计释放：${formatBytes(p.estimatedFreedBytes)}`,
    `- 压缩包：\`${p.archivePath}\`（目标卷剩余 ${formatBytes(p.freeBytes)}）`,
    '',
    '## 默认打包',
    '',
    ...lines.include.map((l) => `- ${l}`),
    '',
    '## 默认清理',
    '',
    ...lines.cleanup.map((l) => `- ${l}`),
    '',
    '## 可以调整的范围',
    '',
    '- **可额外打包**：项目仓库与各 worktree 里的任意路径（包括被 .gitignore 忽略的日志、`test-results/` 等）；本项目各会话的 Claude Code 会话记录目录。',
    '- **可额外清理**：仓库 / worktree 里被 .gitignore 忽略的路径（缓存、构建产物、日志）；本项目的 Claude Code 会话记录（必须同时打包）。',
    '- **绝不清理**：已跟踪的文件、`.git`、主仓库目录本身、仓库外的其他路径。'
  ].join('\n')
}

/** 给 architect 的事件（注入）。 */
export function archiveRequestMessage(req: Pick<ArchiveRequest, 'id' | 'discussionId'>, projectName: string): string {
  return [
    `${FLAGSHIP_EVENT} 归档请求 ${req.id}：用户要归档项目「${projectName}」。app 已在本项目建讨论 ${req.discussionId ?? ''}（已订阅你），主题里有预检结果和默认清单。`,
    `请先 guide(topic="archive") 读步骤：调查项目里的运行数据，在 ${req.discussionId ?? '该讨论'} 里和用户确认要打包、要清理的内容，用 archive_plan_set(requestId="${req.id}", include, cleanup) 提交最终清单，再把讨论定论（settled）。定论后 app 弹确认框，用户确认才归档。`
  ].join('\n')
}

/** 讨论定论了却没有提交清单时提醒 architect。 */
export function missingPlanMessage(req: Pick<ArchiveRequest, 'id' | 'discussionId'>): string {
  return `${FLAGSHIP_EVENT} 归档请求 ${req.id} 的讨论 ${req.discussionId ?? ''} 已定论，但还没有提交清单，确认框不会弹出。请用 archive_plan_set(requestId="${req.id}", include, cleanup) 补交最终清单（没有额外项就传两个空数组），提交后 app 立即弹出确认框。`
}

/** 清单里一项在确认框里的展示（含大小）。 */
export interface ArchivePlanViewItem extends ArchivePlanItem {
  /** 字节数；计算失败 / 不存在为 0 */
  bytes: number
}

/** 确认框的数据：预检 + 清单（各项大小）+ 预计压缩包大小与释放空间。 */
export interface ArchivePlanView {
  request: ArchiveRequest
  preview: ArchivePreview
  include: ArchivePlanViewItem[]
  cleanup: ArchivePlanViewItem[]
  /** 预计压缩包大小 = 数据目录 + 额外打包项 */
  estimatedArchiveBytes: number
  /** 预计释放 = worktree + 数据目录 + 清理项 − 预计压缩包 */
  estimatedFreedBytes: number
}

/** 按清单重新估算压缩包大小与释放空间（纯函数）。 */
export function planEstimates(preview: Pick<ArchivePreview, 'worktrees' | 'dataBytes'>, include: readonly { bytes: number }[], cleanup: readonly { bytes: number }[]): { estimatedArchiveBytes: number; estimatedFreedBytes: number } {
  const wt = preview.worktrees.filter((w) => w.exists).reduce((s, w) => s + w.bytes, 0)
  const extra = include.reduce((s, i) => s + i.bytes, 0)
  const cleaned = cleanup.reduce((s, i) => s + i.bytes, 0)
  const estimatedArchiveBytes = preview.dataBytes + extra
  return { estimatedArchiveBytes, estimatedFreedBytes: Math.max(0, wt + preview.dataBytes + cleaned - estimatedArchiveBytes) }
}

/** 开始归档的结果：没有 architect → 退回原流程（直接预检 + 确认）；否则返回归档请求（新建或已有的）。 */
export type ArchiveStartResult = { kind: 'direct' } | { kind: 'request'; request: ArchiveRequest }

/** 主进程推送：确认框可以弹出了（overview=true：发起窗口已关闭，由总览窗口弹）。 */
export interface ArchiveConfirmPush {
  slug: string
  requestId: string
  overview?: boolean
}
