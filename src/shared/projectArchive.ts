/**
 * 项目归档：释放磁盘空间（D-69，docs/requirements/project-archive.md）——主进程与界面共用的类型与纯函数。
 */

/** 预检时一个 worktree 的情况。 */
export interface ArchiveWorktreeInfo {
  /** 会话角色（role） */
  role: string
  /** 会话名（SendMessage / 记录用） */
  session: string
  /** 界面展示名（W-n（显示名）或角色名） */
  label: string
  path: string
  /** 目录是否存在、且是该仓库登记的 worktree */
  exists: boolean
  /** 检出的分支；detached HEAD 时缺省 */
  branch?: string
  /** HEAD 提交 */
  head?: string
  /** 未提交改动文件数（`git status --porcelain` 行数），归档时会被丢弃 */
  dirtyFiles: number
  /** 目录大小（字节）；计算失败 / 不存在为 0 */
  bytes: number
}

/** 预检结果（只读，归档确认弹窗展示）。 */
export interface ArchivePreview {
  slug: string
  name: string
  worktrees: ArchiveWorktreeInfo[]
  /** 项目数据目录大小（字节） */
  dataBytes: number
  /** 预计压缩包大小（按数据目录大小粗估） */
  estimatedArchiveBytes: number
  /** 预计释放空间 = worktree + 数据目录 − 预计压缩包 */
  estimatedFreedBytes: number
  /** 压缩包将要写到的路径 */
  archivePath: string
  /** 目标卷剩余空间（字节） */
  freeBytes: number
}

/** 清单里的一个 worktree（manifest.json）。 */
export interface ArchiveManifestWorktree {
  role: string
  session: string
  label: string
  path: string
  /** 分支；detached 时为 null */
  branch: string | null
  head: string
  /** detached 且提交不在任何分支上时建的保护 ref（refs/flagship-archive/<slug>/<会话名>） */
  detachedRef: string | null
  dirtyFiles: number
}

/** 压缩包内的清单（manifest.json）。 */
export interface ArchiveManifest {
  version: 1
  slug: string
  archivedAt: string
  appVersion: string
  repoPath: string
  mainBranch: string
  worktrees: ArchiveManifestWorktree[]
  /** 打包的文件数（不含 manifest.json 自身） */
  files: number
}

/** 归档后项目数据目录里的 archive.json（界面展示用，不必解包）。 */
export interface ArchiveInfo {
  archivePath: string
  archivedAt: string
  /** 释放的空间（字节，估算：删除的 worktree + 数据目录 − 压缩包） */
  freedBytes: number
  worktreeCount: number
  /** 被丢弃的未提交改动：worktree 标签 → 文件数 */
  discarded: Array<{ label: string; files: number }>
  /** 删除失败的 worktree（数据都已在压缩包里，恢复时复用已存在的目录） */
  failed: Array<{ path: string; reason: string }>
}

export interface ArchiveResult {
  slug: string
  archivePath: string
  freedBytes: number
  removed: string[]
  failed: Array<{ path: string; reason: string }>
  /** 关闭项目时未能停止的会话 */
  unstopped: string[]
}

/** 恢复时一个 worktree 的结果。 */
export interface UnarchiveWorktreeResult {
  label: string
  path: string
  status: 'created' | 'reused' | 'skipped'
  reason?: string
  /** worktreeSetup 钩子失败的原因 */
  setupError?: string
}

export interface UnarchiveResult {
  slug: string
  /** 改名后的压缩包（*.restored.tar.gz） */
  restoredArchivePath: string
  worktrees: UnarchiveWorktreeResult[]
}

/** 进度推送：阶段 + 当前项。 */
export type ArchivePhase = 'closing' | 'scanning' | 'packing' | 'verifying' | 'removing-worktrees' | 'cleaning' | 'extracting' | 'restoring-data' | 'restoring-worktrees' | 'setup' | 'done'

export interface ArchiveProgress {
  slug: string
  op: 'archive' | 'unarchive'
  phase: ArchivePhase
  item?: string
}

export const ARCHIVE_PHASE_LABEL: Record<ArchivePhase, string> = {
  closing: '关闭项目',
  scanning: '检查 worktree',
  packing: '打包数据目录',
  verifying: '校验压缩包',
  'removing-worktrees': '删除 worktree',
  cleaning: '清理数据目录',
  extracting: '解包',
  'restoring-data': '还原数据',
  'restoring-worktrees': '重建 worktree',
  setup: '初始化 worktree',
  done: '完成'
}

/** 字节数的简写：`1.2 GB`、`340 MB`、`12 KB`。 */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

/** 预检摘要（agent 确认弹窗 / 日志用）：worktree 数、会被丢弃的未提交改动、预计释放空间、压缩包位置。 */
export function archivePreviewSummary(p: ArchivePreview): string {
  const existing = p.worktrees.filter((w) => w.exists)
  const dirty = existing.filter((w) => w.dirtyFiles > 0)
  const parts = [
    `删除 ${existing.length} 个 worktree`,
    dirty.length > 0 ? `丢弃未提交改动：${dirty.map((w) => `${w.label} ${w.dirtyFiles} 个文件`).join('、')}` : '没有未提交改动',
    `预计释放 ${formatBytes(p.estimatedFreedBytes)}`,
    `压缩包 ${p.archivePath}`
  ]
  return parts.join('；')
}

/** 压缩包文件名：`<slug>-<时间戳>.tar.gz`（时间戳去掉冒号与毫秒，便于文件名）。 */
export function archiveFileName(slug: string, at: Date): string {
  return `${slug}-${at.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[:]/g, '')}.tar.gz`
}

/** 恢复后压缩包的新名字：`x.tar.gz` → `x.restored.tar.gz`。 */
export function restoredName(file: string): string {
  return file.endsWith('.tar.gz') ? `${file.slice(0, -'.tar.gz'.length)}.restored.tar.gz` : `${file}.restored`
}

/** detached HEAD 保护 ref：`refs/flagship-archive/<slug>/<会话名>`（会话名里的非法字符换成 -）。 */
export function detachedRefName(slug: string, session: string): string {
  return `refs/flagship-archive/${slug}/${session.replace(/[^A-Za-z0-9._-]/g, '-')}`
}
