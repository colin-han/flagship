import type { Discussion, Phase, ProjectConfig, Scheduler, SessionRuntime, Task } from '@shared/types'
import type { MonitorView } from '@shared/monitor'
import { findCoordinatorRefs } from '@shared/coordinator'
import { monitorRef } from '@shared/monitorIdentity'
import { workerRef } from '@shared/workerIdentity'
import { MONITOR_REF_PREFIX, WORKER_REF_PREFIX } from './components/labels'

/**
 * 详情里的对象引用（TK-459）：把 Markdown 文本里出现的 `TK-n` / `D-n` / `P-n` / `W-n` / `M-n` / `S-n`、
 * worker 与 Monitor 的当前显示名、已绑定讨论的仓库文件路径识别出来，变成可点击的链接。
 * 只链接**当前项目里实际存在**的对象；代码块 / 行内代码 / 已有链接里的文本不处理（见 remarkRefLinks）。
 * 纯函数，数据由调用方（useRefIndex）从 store 里取。
 */

/** 链接的 href 前缀：`flagship-ref:<详情引用>`（Markdown 组件据此识别，点击调用 openDetail）。 */
export const REF_HREF_PREFIX = 'flagship-ref:'
/** 跨项目引用：`flagship-xref:<项目标识>/<编号>` */
export const COORDINATOR_REF_PREFIX = 'flagship-xref:'

export interface RefTarget {
  /** 详情面板的引用（`TK-3`、`D-5`、`session:<会话名>` …） */
  ref: string
  /** 悬停提示：对象的标题 / 显示名 */
  title: string
}

export interface RefIndex {
  /** 大写编号（`TK-3`）→ 目标 */
  ids: ReadonlyMap<string, RefTarget>
  /** 显示名（区分大小写，按长度降序）→ 目标 */
  names: readonly { name: string; target: RefTarget }[]
  /** 绑定讨论的仓库文件路径 → 目标（点击打开绑定的讨论） */
  files: readonly { path: string; target: RefTarget }[]
}

export const EMPTY_REF_INDEX: RefIndex = { ids: new Map(), names: [], files: [] }

export interface RefSources {
  tasks: readonly Pick<Task, 'id' | 'title'>[]
  discussions: readonly Pick<Discussion, 'id' | 'title' | 'repoPath'>[]
  phases: readonly Pick<Phase, 'id' | 'title'>[]
  schedulers: readonly Pick<Scheduler, 'id' | 'title' | 'name'>[]
  monitors: readonly Pick<MonitorView, 'name' | 'config'>[]
  /** 当前项目配置里的会话（带 W-n 与显示名） */
  sessionConfigs: readonly Pick<NonNullable<ProjectConfig['sessions']>[number], 'role' | 'workerId' | 'displayName'>[]
  /** 运行中的会话（role → 会话名，用来拼 `session:<会话名>`） */
  runtimes: readonly Pick<SessionRuntime, 'role' | 'name'>[]
}

/** 显示名太短（单字符）容易误伤正文，不按名字链接（编号照常）。 */
const MIN_NAME_LENGTH = 2

export function buildRefIndex(src: RefSources): RefIndex {
  const ids = new Map<string, RefTarget>()
  const nameList: { name: string; target: RefTarget }[] = []
  for (const t of src.tasks) ids.set(t.id.toUpperCase(), { ref: t.id, title: `${t.id} ${t.title}` })
  for (const d of src.discussions) ids.set(d.id.toUpperCase(), { ref: d.id, title: `${d.id} ${d.title}` })
  for (const p of src.phases) ids.set(p.id.toUpperCase(), { ref: p.id, title: `${p.id} ${p.title}` })
  for (const s of src.schedulers) ids.set(s.id.toUpperCase(), { ref: s.id, title: s.name ? `${s.id}（${s.name}）${s.title}` : `${s.id} ${s.title}` })
  const sessionOf = new Map(src.runtimes.map((r) => [r.role, r.name]))
  for (const c of src.sessionConfigs) {
    const sessionName = sessionOf.get(c.role)
    if (c.workerId === undefined || sessionName === undefined) continue
    const target: RefTarget = { ref: `${WORKER_REF_PREFIX}${sessionName}`, title: c.displayName ? `${workerRef(c.workerId)}（${c.displayName}）` : workerRef(c.workerId) }
    ids.set(workerRef(c.workerId), target)
    if (c.displayName && c.displayName.length >= MIN_NAME_LENGTH) nameList.push({ name: c.displayName, target })
  }
  for (const m of src.monitors) {
    if (m.config.monitorId === undefined || m.config.archived) continue
    const ref = monitorRef(m.config.monitorId)
    const target: RefTarget = { ref: `${MONITOR_REF_PREFIX}${m.name}`, title: m.config.displayName ? `${ref}（${m.config.displayName}）` : ref }
    ids.set(ref, target)
    if (m.config.displayName && m.config.displayName.length >= MIN_NAME_LENGTH) nameList.push({ name: m.config.displayName, target })
  }
  const files = src.discussions.flatMap((d) => (d.repoPath ? [{ path: d.repoPath, target: { ref: d.id, title: `${d.id} ${d.title}` } }] : []))
  nameList.sort((a, b) => b.name.length - a.name.length)
  files.sort((a, b) => b.path.length - a.path.length)
  return { ids, names: nameList, files }
}

let memo: { deps: readonly unknown[]; index: RefIndex } | null = null

/** 按各数据数组的引用缓存最近一次的索引：所有 Markdown 实例共用一份，数据没变就不重建。 */
export function memoRefIndex(src: RefSources): RefIndex {
  const deps = [src.tasks, src.discussions, src.phases, src.schedulers, src.monitors, src.sessionConfigs, src.runtimes]
  if (memo === null || memo.deps.some((d, i) => d !== deps[i])) memo = { deps, index: buildRefIndex(src) }
  return memo.index
}

export interface RefMatch {
  start: number
  end: number
  target: RefTarget
}

const ID_RE = /(?<![\w-])(?:TK|D|P|W|M|S)-\d+(?![\w-])/gi
const WORD_CHAR = /[\p{L}\p{N}_]/u
const PATH_CHAR = /[\w./-]/

/** 找出文本里所有引用（按位置排序、互不重叠；重叠时取更长的）。 */
export function findRefs(text: string, index: RefIndex): RefMatch[] {
  if (index.ids.size === 0 && index.names.length === 0 && index.files.length === 0) return []
  const found: RefMatch[] = []
  for (const m of text.matchAll(ID_RE)) {
    const target = index.ids.get(m[0].toUpperCase())
    if (target) found.push({ start: m.index, end: m.index + m[0].length, target })
  }
  for (const { name, target } of index.names) {
    for (let from = text.indexOf(name); from !== -1; from = text.indexOf(name, from + name.length)) {
      const end = from + name.length
      // 纯字母数字的名字要求前后不是单词字符（避免 `Architects` 里的 `Architect`）；含 CJK 的名字不做边界限制
      const wordLike = /^[\w\s-]+$/.test(name)
      if (wordLike && ((from > 0 && WORD_CHAR.test(text[from - 1])) || (end < text.length && WORD_CHAR.test(text[end])))) continue
      found.push({ start: from, end, target })
    }
  }
  for (const { path, target } of index.files) {
    for (let from = text.indexOf(path); from !== -1; from = text.indexOf(path, from + path.length)) {
      const end = from + path.length
      if ((from > 0 && PATH_CHAR.test(text[from - 1])) || (end < text.length && PATH_CHAR.test(text[end]))) continue
      found.push({ start: from, end, target })
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start))
  const result: RefMatch[] = []
  let lastEnd = 0
  for (const f of found) {
    if (f.start < lastEnd) continue
    result.push(f)
    lastEnd = f.end
  }
  return result
}

// ---------- remark 插件：把文本节点里的引用换成链接节点 ----------

interface MdNode {
  type: string
  value?: string
  url?: string
  title?: string | null
  children?: MdNode[]
}

/** 这些节点里的文本不处理：已有链接。code / inlineCode 本身不是 text 节点，天然不会被处理。 */
const SKIP_PARENTS = new Set(['link', 'linkReference', 'definition'])

function linkify(node: MdNode, index: RefIndex): void {
  if (!node.children || SKIP_PARENTS.has(node.type)) return
  const out: MdNode[] = []
  for (const child of node.children) {
    if (child.type !== 'text' || child.value === undefined) {
      linkify(child, index)
      out.push(child)
      continue
    }
    const text = child.value
    const matches = findRefs(text, index)
    if (matches.length === 0) {
      out.push(child)
      continue
    }
    let pos = 0
    for (const m of matches) {
      if (m.start > pos) out.push({ type: 'text', value: text.slice(pos, m.start) })
      out.push({ type: 'link', url: `${REF_HREF_PREFIX}${m.target.ref}`, title: m.target.title, children: [{ type: 'text', value: text.slice(m.start, m.end) }] })
      pos = m.end
    }
    if (pos < text.length) out.push({ type: 'text', value: text.slice(pos) })
  }
  node.children = out
}

/** 协调者回答里的 `项目标识/编号`：换成跨项目链接。模型有时会写成行内代码，也认。 */
export function remarkCoordinatorRefs(slugs: ReadonlySet<string>): () => (tree: MdNode) => void {
  const walk = (node: MdNode): void => {
    if (!node.children || SKIP_PARENTS.has(node.type)) return
    node.children = node.children.flatMap((child): MdNode[] => {
      if ((child.type !== 'text' && child.type !== 'inlineCode') || child.value === undefined) {
        walk(child)
        return [child]
      }
      const text = child.value
      const refs = findCoordinatorRefs(text, slugs)
      if (refs.length === 0) return [child]
      const out: MdNode[] = []
      let pos = 0
      for (const r of refs) {
        if (r.start > pos) out.push({ type: child.type, value: text.slice(pos, r.start) })
        const label = text.slice(r.start, r.end)
        out.push({ type: 'link', url: `${COORDINATOR_REF_PREFIX}${label}`, title: `打开 ${label}`, children: [{ type: 'text', value: label }] })
        pos = r.end
      }
      if (pos < text.length) out.push({ type: child.type, value: text.slice(pos) })
      return out
    })
  }
  return () => walk
}

/** remark 插件工厂：index 变化（对象改名 / 新增）时重新创建。 */
export function remarkRefLinks(index: RefIndex): () => (tree: MdNode) => void {
  return () => (tree) => linkify(tree, index)
}
