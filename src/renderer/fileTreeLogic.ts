/**
 * 右栏「文件」页（TK-32）：路径列表 → 树、自然排序、筛选、目录展开状态（按项目存储）、
 * 详情面板当前打开的文件在树里的定位与高亮。纯函数，便于单测。
 */
import { FILE_REF_PREFIX, normalizeFileRef, parseFileRef, type DirEntry, type DirListing, type GitChange, type GitChangeKind, type SubRepoInfo } from '@shared/fileRefs'
import type { KvStorage } from './rightPanelLogic'

/** 名字排序：不区分大小写、数字按数值（`2-` 排在 `10-` 前）。 */
export const naturalNameCompare = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: 'accent', numeric: true })

/** 树里的一行（TK-610：按磁盘目录逐层读出来的）。合并单目录时一行可能代表一条链。 */
export interface FileTreeRow {
  /** 显示名：链行是各目录名用 ` › ` 连接 */
  label: string
  /** 相对路径；链行是链末 */
  path: string
  /** 链首路径：展开状态按它记（链是读出来以后才知道的）；不是链行时同 path */
  head: string
  chain: boolean
  dir: boolean
  depth: number
  open: boolean
  link?: DirEntry['link']
  repo?: SubRepoInfo
  /** 自己或上级目录被忽略：变淡 */
  dimmed: boolean
}

const joinPath = (dir: string, name: string): string => (dir === '' ? name : `${dir}/${name}`)

/** 目录在前、文件在后，同类按名字自然排序。 */
export const sortEntries = (entries: readonly DirEntry[]): DirEntry[] => [...entries].sort((a, b) => (a.dir === b.dir ? naturalNameCompare(a.name, b.name) : a.dir ? -1 : 1))

export interface TreeState {
  /** 读到的目录内容（根目录为空串） */
  listings: Readonly<Record<string, DirListing>>
  expanded: Record<string, boolean>
  all?: AllDefault
  compact: boolean
  repos: readonly SubRepoInfo[]
}

/**
 * 已读到的目录 → 可见行。`wanted` = 展开了、但内容还没读的目录。
 * 默认展开一级目录；被忽略的、符号链接、子仓库默认收起，「全部展开」也跳过被忽略的和符号链接（子仓库算在内）。
 */
export function buildRows({ listings, expanded, all, compact, repos }: TreeState): { rows: FileTreeRow[]; wanted: string[] } {
  const rows: FileTreeRow[] = []
  const wanted: string[] = []
  const walk = (dir: string, depth: number, dimmed: boolean): void => {
    for (const e of sortEntries(listings[dir]?.entries ?? [])) {
      const head = joinPath(dir, e.name)
      const faded = dimmed || e.ignored === true
      if (!e.dir) {
        rows.push({ label: e.name, path: head, head, chain: false, dir: false, depth, open: false, dimmed: faded, ...(e.link ? { link: e.link } : {}) })
        continue
      }
      let label = e.name
      let path = head
      // 合并单目录：里面只有一个普通子目录时并成一行。子仓库和符号链接不合并，它们的标记要单独显示
      while (compact && !e.repo && !e.link) {
        const inside: readonly DirEntry[] = listings[path]?.entries ?? []
        const only = inside.length === 1 ? inside[0] : undefined
        if (!only?.dir || only.repo || only.link || (only.ignored === true) !== (e.ignored === true)) break
        label += ` › ${only.name}`
        path = joinPath(path, only.name)
      }
      const skip = faded || e.link !== undefined
      const open = expanded[head] ?? (all === 'closed' ? false : all === 'open' ? !skip : depth === 0 && !skip && !e.repo)
      const repo = e.repo ? (repos.find((r) => r.path === head) ?? { path: head }) : undefined
      rows.push({ label, path, head, chain: path !== head, dir: true, depth, open, dimmed: faded, ...(e.link ? { link: e.link } : {}), ...(repo ? { repo } : {}) })
      if (!open) continue
      if (listings[path] === undefined) wanted.push(path)
      else walk(path, depth + 1, faded)
    }
  }
  walk('', 0, false)
  return { rows, wanted }
}

export const GIT_CHANGE_LABEL: Record<GitChangeKind, string> = { M: '已修改', A: '新增（已暂存）', U: '未跟踪', R: '重命名', C: '有冲突', D: '已删除' }

/** 目录里（含各层子目录）的未提交改动数。 */
export interface DirChanges {
  count: number
  deleted: number
  conflict: boolean
}

export function changesByDir(changes: readonly GitChange[]): Map<string, DirChanges> {
  const out = new Map<string, DirChanges>()
  for (const c of changes) {
    const seg = c.path.split('/')
    for (let i = 1; i < seg.length; i++) {
      const dir = seg.slice(0, i).join('/')
      const cur = out.get(dir) ?? { count: 0, deleted: 0, conflict: false }
      cur.count++
      if (c.kind === 'D') cur.deleted++
      if (c.kind === 'C') cur.conflict = true
      out.set(dir, cur)
    }
  }
  return out
}

export const dirChangesTitle = (c: DirChanges): string => `含 ${c.count} 个未提交的改动${c.deleted > 0 ? `（其中删除 ${c.deleted} 个文件）` : ''}${c.conflict ? '，有冲突' : ''}`

/** 「合并单目录」开关的存储键（整个 app 通用，不按项目）。 */
export const compactStorageKey = 'flagship.fileTree.compact'

/** 读开关（缺省开）；值不是 '0' 都按开处理。 */
export function loadCompactEnabled(storage: Pick<KvStorage, 'getItem'>): boolean {
  try {
    return storage.getItem(compactStorageKey) !== '0'
  } catch {
    return true
  }
}

export function saveCompactEnabled(storage: Pick<KvStorage, 'setItem'>, enabled: boolean): void {
  try {
    storage.setItem(compactStorageKey, enabled ? '1' : '0')
  } catch {
    // 存储不可用时仅在本次运行内有效
  }
}

/** 路径筛选：不区分大小写的子串匹配，返回完整相对路径；空 / 纯空白查询不筛选（返回空，界面显示全量树）。 */
export function filterFiles(files: readonly string[], query: string): string[] {
  const q = query.trim().toLowerCase()
  if (q === '') return []
  return files.filter((f) => f.toLowerCase().includes(q))
}

/** 目录展开状态的存储键（按项目）。 */
export const expandedKey = (slug: string): string => `flagship.fileTree.expanded:${slug}`

/** 「全部展开 / 全部收起」的整体默认值（本机看板 TK-45）：按项目存储，单个目录的覆盖表叠加在它上面。 */
export type AllDefault = 'open' | 'closed'

/** 整体默认值的存储键（按项目；与覆盖表分开存，旧数据只有覆盖表、读出来就是未设置 = 旧行为）。 */
export const allDefaultKey = (slug: string): string => `flagship.fileTree.expandedDefault:${slug}`

/** 读整体默认值；缺失 / 损坏返回 undefined（未设置 = 旧行为：一级目录展开，其余折叠）。 */
export function loadAllDefault(storage: Pick<KvStorage, 'getItem'>, slug: string): AllDefault | undefined {
  try {
    const v = storage.getItem(allDefaultKey(slug))
    return v === 'open' || v === 'closed' ? v : undefined
  } catch {
    return undefined
  }
}

/** 写整体默认值；undefined = 清除（回到未设置）。 */
export function saveAllDefault(storage: Pick<KvStorage, 'setItem'>, slug: string, v: AllDefault | undefined): void {
  try {
    storage.setItem(allDefaultKey(slug), v ?? '')
  } catch {
    // 存储不可用时仅在本次运行内有效
  }
}

/** 读某项目的目录展开覆盖表（路径 → 是否展开）；缺失 / 损坏返回空表（一级目录默认展开，其余默认折叠）。 */
export function loadExpandedFor(storage: Pick<KvStorage, 'getItem'>, slug: string): Record<string, boolean> {
  try {
    const raw = storage.getItem(expandedKey(slug))
    if (!raw) return {}
    const p: unknown = JSON.parse(raw)
    if (typeof p !== 'object' || p === null || Array.isArray(p)) return {}
    return Object.fromEntries(Object.entries(p).filter(([, v]) => typeof v === 'boolean')) as Record<string, boolean>
  } catch {
    return {}
  }
}

export function saveExpandedFor(storage: Pick<KvStorage, 'setItem'>, slug: string, state: Record<string, boolean>): void {
  try {
    storage.setItem(expandedKey(slug), JSON.stringify(state))
  } catch {
    // 存储不可用时仅在本次运行内有效
  }
}

/**
 * 目录行是否展开（本机看板 TK-45）：单个覆盖 → 整体默认值（全部展开 / 全部收起）→ 默认（一级目录展开，其余折叠）。
 * 「全部展开 / 收起」只写整体默认值并清空覆盖表（不把几千个目录路径逐个写进存储）；之后单点某个目录才产生新的覆盖。
 */
export const isDirExpanded = (path: string, topLevel: boolean, saved: Record<string, boolean>, all?: AllDefault): boolean =>
  saved[path] ?? (all !== undefined ? all === 'open' : topLevel)

/** 一次话题引用的形状（store 里的 discussions 子集）。 */
type DiscussionLike = { id: string; repoPath?: string }

const normalizePath = (p: string): string => normalizeFileRef(p)?.path ?? p

/**
 * 详情面板当前引用对应的文件：`file:<路径>` 直接取路径；引用是绑定了文件的话题 id 时取该话题的 repoPath。
 * 其余（普通话题、任务、Git 引用、空）返回 undefined。
 */
export function fileTreeTarget(ref: string | null | undefined, discussions: readonly DiscussionLike[]): { path: string; dirs: string[] } | undefined {
  let path: string | undefined
  if (ref !== null && ref !== undefined && ref !== '') {
    const parsed = parseFileRef(ref)
    if (parsed) path = normalizePath(parsed.path)
    else {
      const d = discussions.find((x) => x.id === ref)
      if (d?.repoPath !== undefined && d.repoPath !== '') path = normalizePath(d.repoPath)
    }
  }
  if (path === undefined || path === '') return undefined
  const dirs: string[] = []
  const seg = path.split('/')
  for (let i = 1; i < seg.length; i++) dirs.push(seg.slice(0, i).join('/'))
  return { path, dirs }
}

/** 该路径在树里是否应高亮：detailRef 直接指向它（file: 引用），或 detailRef 是绑定了它的话题。 */
export function isActiveFile(ref: string | null | undefined, path: string, discussions: readonly DiscussionLike[]): boolean {
  const t = fileTreeTarget(ref, discussions)
  return t?.path === path
}

/** detailRef 是直接的文件引用（不是经话题）时返回它，供「点击文件 → 高亮」与现有 detailRef 判断复用。 */
export const directFileRefPrefix = FILE_REF_PREFIX
