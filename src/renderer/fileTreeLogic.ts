/**
 * 右栏「文件」页（TK-32）：路径列表 → 树、自然排序、筛选、目录展开状态（按项目存储）、
 * 详情面板当前打开的文件在树里的定位与高亮。纯函数，便于单测。
 */
import { FILE_REF_PREFIX, normalizeFileRef, parseFileRef } from '@shared/fileRefs'
import type { KvStorage } from './rightPanelLogic'

/** 树节点：dir = 目录；文件 children 为空。 */
export interface FileTreeNode {
  name: string
  /** 相对路径（目录不带尾斜杠） */
  path: string
  dir: boolean
  children: FileTreeNode[]
}

/** 名字排序：不区分大小写、数字按数值（`2-` 排在 `10-` 前）。 */
export const naturalNameCompare = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: 'accent', numeric: true })

/** 路径列表 → 树：目录在前、文件在后，同类按名字自然排序；不修改入参。 */
export function buildFileTree(files: readonly string[]): FileTreeNode[] {
  const root: FileTreeNode = { name: '', path: '', dir: true, children: [] }
  const dirByPath = new Map<string, FileTreeNode>([['', root]])
  const ensureDir = (path: string): FileTreeNode => {
    const existing = dirByPath.get(path)
    if (existing) return existing
    const slash = path.lastIndexOf('/')
    const parent = ensureDir(slash < 0 ? '' : path.slice(0, slash))
    const node: FileTreeNode = { name: slash < 0 ? path : path.slice(slash + 1), path, dir: true, children: [] }
    dirByPath.set(path, node)
    parent.children.push(node)
    return node
  }
  for (const raw of files) {
    const slash = raw.lastIndexOf('/')
    const parent = ensureDir(slash < 0 ? '' : raw.slice(0, slash))
    parent.children.push({ name: slash < 0 ? raw : raw.slice(slash + 1), path: raw, dir: false, children: [] })
  }
  const sortRec = (node: FileTreeNode): void => {
    node.children.sort((a, b) => (a.dir === b.dir ? naturalNameCompare(a.name, b.name) : a.dir ? -1 : 1))
    for (const c of node.children) if (c.dir) sortRec(c)
  }
  sortRec(root)
  return root.children
}

/** 路径筛选：不区分大小写的子串匹配，返回完整相对路径；空 / 纯空白查询不筛选（返回空，界面显示全量树）。 */
export function filterFiles(files: readonly string[], query: string): string[] {
  const q = query.trim().toLowerCase()
  if (q === '') return []
  return files.filter((f) => f.toLowerCase().includes(q))
}

/** 目录展开状态的存储键（按项目）。 */
export const expandedKey = (slug: string): string => `flagship.fileTree.expanded:${slug}`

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

/** 目录行是否展开：用户没动过的按默认（一级目录展开，其余折叠）。 */
export const isDirExpanded = (path: string, topLevel: boolean, saved: Record<string, boolean>): boolean => saved[path] ?? topLevel

/** 一次讨论引用的形状（store 里的 discussions 子集）。 */
type DiscussionLike = { id: string; repoPath?: string }

const normalizePath = (p: string): string => normalizeFileRef(p)?.path ?? p

/**
 * 详情面板当前引用对应的文件：`file:<路径>` 直接取路径；引用是绑定了文件的讨论 id 时取该讨论的 repoPath。
 * 其余（普通讨论、任务、Git 引用、空）返回 undefined。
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

/** 该路径在树里是否应高亮：detailRef 直接指向它（file: 引用），或 detailRef 是绑定了它的讨论。 */
export function isActiveFile(ref: string | null | undefined, path: string, discussions: readonly DiscussionLike[]): boolean {
  const t = fileTreeTarget(ref, discussions)
  return t?.path === path
}

/** detailRef 是直接的文件引用（不是经讨论）时返回它，供「点击文件 → 高亮」与现有 detailRef 判断复用。 */
export const directFileRefPrefix = FILE_REF_PREFIX
