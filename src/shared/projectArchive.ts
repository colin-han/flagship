/**
 * 项目归档：释放磁盘空间（D-69，docs/requirements/project-archive.md）——主进程与界面共用的类型与纯函数。
 */

import type { SubRepoRisk } from './subRepoRisk'

/** 归档时用户确认「不要了」的子仓库内容（记进清单与 archive.json）。 */
export type ArchiveDiscardedSubRepo = Pick<SubRepoRisk, 'worktree' | 'repo' | 'kind' | 'count' | 'details'>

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
  /** 未提交改动文件数（`git status --porcelain` 行数），归档时打包保存（TK-521） */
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
  /** 子仓库里删除 worktree 会丢的内容（TK-665）；逐项确认后才能归档 */
  risks?: SubRepoRisk[]
}

/** 归档时保存下来的未提交改动（TK-521；路径都是压缩包内的相对路径）。 */
export interface ArchiveSavedChanges {
  /** 已跟踪文件的改动：`git diff --binary HEAD` 的 patch；没有已跟踪文件的改动时缺省 */
  patch?: string
  /** 未跟踪、未被忽略的文件所在目录（其下按原相对路径存放）；没有这类文件时缺省 */
  filesDir?: string
  /** 未跟踪文件在 worktree 里的相对路径 */
  files: string[]
}

/** 压缩包内保存某个 worktree 未提交改动的目录：`worktrees/<会话名>`（会话名里的非法字符换成 -）。 */
export function savedChangesDir(session: string): string {
  return `worktrees/${session.replace(/[^A-Za-z0-9._-]/g, '-')}`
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
  /** 保存下来的未提交改动（清单 version 2 起；没有改动 / 旧版清单缺省） */
  savedChanges?: ArchiveSavedChanges
}

/** 归档前沟通（§11）里额外打包的一项：原绝对路径 → 压缩包内 `extra/` 下的相对路径。 */
export interface ArchiveExtra {
  /** 原绝对路径（恢复时放回这里） */
  path: string
  /** 压缩包内的相对路径（`extra/<序号>-<名字>`） */
  archived: string
  kind: 'file' | 'dir'
  reason: string
}

/** 压缩包里额外打包项所在的顶层目录；恢复时不当作项目数据放回。 */
export const EXTRA_ROOT = 'extra'
/** 压缩包里保存各 worktree 未提交改动的顶层目录（TK-521）；恢复时不当作项目数据放回 */
export const SAVED_CHANGES_ROOT = 'worktrees'

/** 额外打包项在压缩包里的相对路径：`extra/<序号>-<名字>`（名字里的非法字符换成 -）。 */
export function extraArchivedPath(index: number, original: string): string {
  const base = original.split(/[\\/]/).filter((s) => s !== '').pop() ?? 'item'
  return `${EXTRA_ROOT}/${index}-${base.replace(/[^A-Za-z0-9._-]/g, '-')}`
}

/** 压缩包内的清单（manifest.json）。 */
export interface ArchiveManifest {
  /** 1：未提交改动直接丢弃；2（TK-521）：未提交改动随包保存（worktrees[].savedChanges）；3（§11）：多了 extras / cleaned */
  version: 1 | 2 | 3
  slug: string
  archivedAt: string
  appVersion: string
  repoPath: string
  mainBranch: string
  worktrees: ArchiveManifestWorktree[]
  /** 打包的文件数（不含 manifest.json 自身） */
  files: number
  /** 额外打包的路径（version 3 起；旧版缺省） */
  extras?: ArchiveExtra[]
  /** 归档时要清理（删除）的路径（version 3 起，只作记录，恢复时不重建） */
  cleanup?: Array<{ path: string; reason: string }>
  /** 子仓库里用户确认不要了的内容（没有时缺省） */
  discardedNested?: ArchiveDiscardedSubRepo[]
}

/** 归档后项目数据目录里的 archive.json（界面展示用，不必解包）。 */
export interface ArchiveInfo {
  /** 压缩包里 `._*` 都是真实文件，不是 macOS 元数据条目；旧压缩包没有这个字段 */
  literal?: boolean
  archivePath: string
  archivedAt: string
  /** 释放的空间（字节，估算：删除的 worktree + 数据目录 − 压缩包） */
  freedBytes: number
  worktreeCount: number
  /** 被丢弃的未提交改动（TK-521 之前的归档）：worktree 标签 → 文件数 */
  discarded: Array<{ label: string; files: number }>
  /** 随包保存的未提交改动（TK-521 起）：worktree 标签 → 文件数 */
  saved?: Array<{ label: string; files: number }>
  /** 删除失败的 worktree / 清理项（数据都已在压缩包里，恢复时复用已存在的目录） */
  failed: Array<{ path: string; reason: string }>
  /** 额外打包的路径数（归档前沟通，§11） */
  extras?: number
  /** 已清理（删除）的路径 */
  cleaned?: string[]
  /** 子仓库里用户确认不要了的内容 */
  discardedNested?: ArchiveDiscardedSubRepo[]
}

export interface ArchiveResult {
  slug: string
  archivePath: string
  freedBytes: number
  removed: string[]
  failed: Array<{ path: string; reason: string }>
  /** 停止项目时未能停止的会话 */
  unstopped: string[]
  /** 额外打包的路径数（§11） */
  extras?: number
  /** 已清理的路径（§11） */
  cleaned?: string[]
}

/** 恢复时一个额外打包项的结果：restored = 已放回（已存在的文件不覆盖）；failed = 没能放回。 */
export interface UnarchiveExtraResult {
  path: string
  status: 'restored' | 'failed'
  /** 因已存在而没有覆盖的文件数 */
  skippedExisting?: number
  reason?: string
}

/** 恢复时一个 worktree 的结果。 */
export interface UnarchiveWorktreeResult {
  label: string
  path: string
  status: 'created' | 'reused' | 'skipped'
  reason?: string
  /** worktreeSetup 钩子失败的原因 */
  setupError?: string
  /** 未提交改动的恢复情况（TK-521）：applied = 已放回；kept = 没能放回，patch / 文件保留在 keptAt */
  changes?: 'applied' | 'kept'
  /** changes 为 kept 时：保留的目录（绝对路径）与原因 */
  keptAt?: string
  changesReason?: string
}

export interface UnarchiveResult {
  slug: string
  /** 改名后的压缩包（*.restored.tar.gz） */
  restoredArchivePath: string
  worktrees: UnarchiveWorktreeResult[]
  /** 额外打包项的恢复结果（§11；没有额外项时缺省） */
  extras?: UnarchiveExtraResult[]
  /** 恢复后是否已打开项目（TK-523，经「恢复并打开」入口才有）；打开失败时为 false 并带 openError */
  opened?: boolean
  openError?: string
}

/** 进度推送：阶段 + 当前项。 */
export type ArchivePhase = 'closing' | 'scanning' | 'saving-changes' | 'collecting-extras' | 'packing' | 'verifying' | 'cleaning-extra' | 'removing-worktrees' | 'cleaning' | 'extracting' | 'restoring-data' | 'restoring-worktrees' | 'setup' | 'restoring-extras' | 'done'

export interface ArchiveProgress {
  slug: string
  op: 'archive' | 'unarchive'
  phase: ArchivePhase
  item?: string
}

export const ARCHIVE_PHASE_LABEL: Record<ArchivePhase, string> = {
  closing: '停止项目',
  scanning: '检查 worktree',
  'saving-changes': '保存未提交改动',
  'collecting-extras': '收集额外打包项',
  packing: '打包数据目录',
  verifying: '校验压缩包',
  'cleaning-extra': '清理指定路径',
  'removing-worktrees': '删除 worktree',
  cleaning: '清理数据目录',
  extracting: '解包',
  'restoring-data': '还原数据',
  'restoring-worktrees': '重建 worktree',
  setup: '初始化 worktree',
  'restoring-extras': '放回额外打包项',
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

/** 预检摘要（agent 确认弹窗 / 日志用）：worktree 数、会打包保存的未提交改动、预计释放空间、压缩包位置。 */
export function archivePreviewSummary(p: ArchivePreview): string {
  const existing = p.worktrees.filter((w) => w.exists)
  const dirty = existing.filter((w) => w.dirtyFiles > 0)
  const parts = [
    `删除 ${existing.length} 个 worktree`,
    dirty.length > 0 ? `未提交改动打包保存（恢复时放回）：${dirty.map((w) => `${w.label} ${w.dirtyFiles} 个文件`).join('、')}` : '没有未提交改动',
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
