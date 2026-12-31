/** 主工作目录不干净的明细与隔离区（TK-487 / D-102）：主进程与界面共用的类型。 */

/** 巡检告警的标签；界面据此识别「主工作目录不干净」的告警并提供处理入口。 */
export const MAIN_WORK_DIR_DIRTY_LABEL = '主工作目录不干净'

/** 明细最多列出的项数，超出写「还有 N 项」。 */
export const DIRTY_DETAIL_LIMIT = 20
/** 隔离区只保留最近这么多批。 */
export const QUARANTINE_KEEP = 20

export type DirtyKind = 'untracked' | 'modified' | 'added' | 'deleted' | 'renamed' | 'conflict' | 'other'

export const DIRTY_KIND_LABEL: Record<DirtyKind, string> = {
  untracked: '未跟踪',
  modified: '已修改',
  added: '已暂存新增',
  deleted: '已删除',
  renamed: '已重命名',
  conflict: '冲突',
  other: '其他改动'
}

export interface DirtyItem {
  /** 相对主工作目录的路径（`/` 分隔） */
  path: string
  /** 重命名前的路径 */
  from?: string
  kind: DirtyKind
  /** 文件大小（字节）；已删除 / 目录 / 读不到时为空 */
  size?: number
  /** 修改时间（ISO）；已删除 / 读不到时为空 */
  mtime?: string
}

export interface MainWorkDirDirtyDetail {
  /** 主工作目录绝对路径 */
  dir: string
  branch: string
  mainBranch: string
  /** 正在合并（存在 MERGE_HEAD） */
  merging: boolean
  /** 明细（最多 DIRTY_DETAIL_LIMIT 项，未跟踪文件在前） */
  items: DirtyItem[]
  /** 超出明细上限没列出的项数 */
  extra: number
  total: number
  untrackedCount: number
  /** 已跟踪文件的改动项数（修改 / 删除 / 重命名 / 暂存 / 冲突） */
  trackedCount: number
  /** 是否提供「移到隔离区」：有未跟踪文件，且在主工作分支上、没有正在进行的合并 */
  canQuarantine: boolean
  /** 不提供自动处理时的建议（有已跟踪改动 / 正在合并 / 不在主工作分支） */
  advice?: string
  /** 将被移动的未跟踪文件（全部，不受明细上限限制） */
  untracked: string[]
}

export interface QuarantineEntry {
  path: string
  size: number
  mtime: string
}

export interface QuarantineManifest {
  /** 批次 id（时间戳目录名） */
  id: string
  movedAt: string
  /** 谁点的（界面操作者） */
  actor: string
  dir: string
  entries: QuarantineEntry[]
}

export interface QuarantineBatch extends QuarantineManifest {
  /** 批次目录绝对路径 */
  batchDir: string
}

export interface QuarantineResult {
  batch: QuarantineBatch
  /** 移动后主工作目录是否已干净 */
  clean: boolean
}

/** 视图：明细（干净时为空）+ 隔离区批次。 */
export interface MainWorkDirDirtyView {
  detail?: MainWorkDirDirtyDetail
  batches: QuarantineBatch[]
}
