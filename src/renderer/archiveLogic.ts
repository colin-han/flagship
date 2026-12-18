import type { OverviewArchivedProject } from '@shared/overview'
import type { ArchiveConfirmPush, ArchiveRequest } from '@shared/archiveRequest'
import { ARCHIVE_PHASE_LABEL, formatBytes, type ArchiveInfo, type ArchiveProgress, type ArchiveResult, type ArchiveWorktreeInfo, type UnarchiveResult } from '@shared/projectArchive'

/** 归档按钮的文字：有进行中的归档请求（§11）时是「继续归档」。 */
export function archiveButtonText(req: Pick<ArchiveRequest, 'status'> | undefined): string {
  return req ? '继续归档' : '归档'
}

/** 收到「确认框可以弹出」（§11）：overview=true 只由总览窗口弹（发起窗口已关闭）；否则是主进程只发给发起窗口的，直接弹。 */
export function shouldPopConfirm(push: Pick<ArchiveConfirmPush, 'overview'>, overviewWindow: boolean): boolean {
  return push.overview === true ? overviewWindow : true
}

/** 进度文案：`阶段 · 当前项`；当前项缺省只显示阶段。 */
export function progressText(p: Pick<ArchiveProgress, 'phase' | 'item'>): string {
  const phase = ARCHIVE_PHASE_LABEL[p.phase]
  return p.item ? `${phase} · ${p.item}` : phase
}

/** 预检里的 worktree 分两组：会被删除的（目录存在）与不存在的（只在配置里，没有东西可删）。有未提交改动的排在前面，醒目标出。 */
export function groupWorktrees(list: readonly ArchiveWorktreeInfo[]): { existing: ArchiveWorktreeInfo[]; missing: ArchiveWorktreeInfo[]; dirty: ArchiveWorktreeInfo[] } {
  const existing = list.filter((w) => w.exists).sort((a, b) => Number(b.dirtyFiles > 0) - Number(a.dirtyFiles > 0))
  return { existing, missing: list.filter((w) => !w.exists), dirty: existing.filter((w) => w.dirtyFiles > 0) }
}

/** worktree 的分支描述：分支名或 detached HEAD（带短提交号）。 */
export function branchText(w: Pick<ArchiveWorktreeInfo, 'branch' | 'head'>): string {
  if (w.branch) return w.branch
  return w.head ? `detached HEAD ${w.head.slice(0, 7)}` : 'detached HEAD'
}

/** 归档完成的结果行（每行一条）：释放空间、压缩包、删除失败项、未能停止的会话。 */
export function archiveResultLines(r: ArchiveResult): string[] {
  const lines = [`释放约 ${formatBytes(r.freedBytes)}，删除 ${r.removed.length} 个 worktree`, `压缩包：${r.archivePath}`]
  if (r.extras) lines.push(`按清单额外打包 ${r.extras} 项（恢复时放回原路径）`)
  if (r.cleaned && r.cleaned.length > 0) lines.push(`已清理 ${r.cleaned.length} 项：${r.cleaned.join('、')}`)
  for (const f of r.failed) lines.push(`删除失败：${f.path}（${f.reason}）——数据已在压缩包里，恢复时会复用该目录`)
  if (r.unstopped.length > 0) lines.push(`以下会话未能停止，请用 claude agents 检查：${r.unstopped.join('、')}`)
  return lines
}

/** 恢复完成的结果行：重建 / 复用 / 跳过的 worktree（含原因与初始化失败）、保留的压缩包路径。旧式归档（没有压缩包）只说明已取消归档。 */
export function restoreResultLines(r: UnarchiveResult): string[] {
  if (r.restoredArchivePath === '') return ['这是旧式归档（没有压缩包），已取消归档标记']
  const lines: string[] = []
  const created = r.worktrees.filter((w) => w.status === 'created').length
  const reused = r.worktrees.filter((w) => w.status === 'reused').length
  lines.push(`重建 ${created} 个 worktree${reused > 0 ? `，复用已存在的 ${reused} 个` : ''}`)
  for (const w of r.worktrees) {
    if (w.status === 'skipped') lines.push(`跳过 ${w.label}（${w.path}）：${w.reason ?? '未知原因'}`)
    if (w.changes === 'kept') lines.push(`${w.label} 的未提交改动没能放回（${w.changesReason ?? '未知原因'}），已保留在：${w.keptAt ?? '（保留也失败了，改动仍在压缩包里）'}`)
    if (w.setupError) lines.push(`${w.label} 的 worktree 初始化失败：${w.setupError}`)
  }
  const extras = r.extras ?? []
  const restored = extras.filter((x) => x.status === 'restored')
  if (restored.length > 0) {
    const skipped = restored.reduce((n, x) => n + (x.skippedExisting ?? 0), 0)
    lines.push(`额外打包的 ${restored.length} 项已放回原路径${skipped > 0 ? `（${skipped} 个已存在的文件没有覆盖）` : ''}`)
  }
  for (const x of extras) if (x.status === 'failed') lines.push(`没能放回 ${x.path}：${x.reason ?? '未知原因'}（内容仍在压缩包的 extra/ 下）`)
  lines.push(`压缩包已保留为：${r.restoredArchivePath}（可自行删除）`)
  if (r.opened === true) lines.push('项目已打开，团队继续执行')
  if (r.opened === false) lines.push(`项目已恢复，但自动打开失败：${r.openError ?? '未知原因'}（可从项目切换菜单手动打开）`)
  return lines
}

/** 已归档项目的一行描述：归档时间与释放空间。 */
export function archiveInfoText(info: Pick<ArchiveInfo, 'archivedAt' | 'freedBytes'>): string {
  const t = new Date(info.archivedAt)
  const when = Number.isNaN(t.getTime()) ? info.archivedAt : t.toLocaleString()
  return `归档于 ${when}，释放约 ${formatBytes(info.freedBytes)}`
}

/** 总览「已归档」分组里一行的说明：归档时间与压缩包大小（有就显示）。 */
export function archivedRowMeta(p: Pick<OverviewArchivedProject, 'archivedAt' | 'archiveBytes'>): string {
  const parts: string[] = []
  if (p.archivedAt) {
    const t = new Date(p.archivedAt)
    parts.push(`归档于 ${Number.isNaN(t.getTime()) ? p.archivedAt : t.toLocaleString()}`)
  }
  if (p.archiveBytes !== undefined) parts.push(`压缩包 ${formatBytes(p.archiveBytes)}`)
  return parts.join(' · ')
}
