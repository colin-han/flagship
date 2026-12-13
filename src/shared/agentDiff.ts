import { sameJson, type AgentOp, type JsonValue } from './agentControl'
import { lineDiff } from '@flagship/board-core'

/** 对照里一侧的一行：mark = 该行相对另一侧是被删（左栏）/ 新增（右栏）的。 */
export interface AgentDiffLine {
  text: string
  mark?: 'add' | 'del'
}

/** 一组改前 / 改后对照（弹窗与时间线卡片共用）：标题「对象 · 字段[ · 子键]」，左栏改前、右栏改后。 */
export interface AgentChange {
  key: string
  title: string
  warn: boolean
  before: AgentDiffLine[]
  after: AgentDiffLine[]
}

/** 对象值里没有变化的 key，折叠成一行「未变：a、b」。 */
export interface AgentUnchanged {
  title: string
  keys: string[]
}

export interface AgentChangeView {
  changes: AgentChange[]
  unchanged: AgentUnchanged[]
}

const UNSET = '（未设置）'

const isPlainObject = (v: JsonValue | undefined): v is { [key: string]: JsonValue } => typeof v === 'object' && v !== null && !Array.isArray(v)

/** 一侧值的显示文本：字符串按原文（保留换行），对象 / 数组缩进展开，空的改前显示（未设置）；密钥只显示是否设置。 */
export function agentValueText(v: JsonValue | undefined, side: 'before' | 'after', secret?: boolean): string {
  if (secret) return v === null || v === '' || v === undefined ? UNSET : '（已设置）'
  if (v === undefined) return side === 'before' ? UNSET : '（无）'
  if (v === null) return side === 'before' ? UNSET : '（无）'
  if (typeof v === 'string') return v === '' ? (side === 'before' ? UNSET : '（空）') : v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v, null, 2)
}

const isPlaceholder = (text: string): boolean => text.startsWith('（') && text.endsWith('）')

function sides(before: JsonValue | undefined, after: JsonValue | undefined, secret?: boolean): { before: AgentDiffLine[]; after: AgentDiffLine[] } {
  const b = agentValueText(before, 'before', secret)
  const a = agentValueText(after, 'after', secret)
  const plain = (t: string): AgentDiffLine[] => t.split('\n').map((text) => ({ text }))
  // 两侧都是真实文本（非密钥、非占位）时做行级差异高亮
  if (secret || isPlaceholder(b) || isPlaceholder(a)) return { before: plain(b), after: plain(a) }
  const lines = lineDiff(b, a)
  return {
    before: lines.filter((l) => l.kind !== 'add').map((l) => (l.kind === 'del' ? { text: l.text, mark: 'del' as const } : { text: l.text })),
    after: lines.filter((l) => l.kind !== 'del').map((l) => (l.kind === 'add' ? { text: l.text, mark: 'add' as const } : { text: l.text }))
  }
}

/** 空值（未设置）当作空对象，使「从无到有 / 从有到无」的对象也能按 key 拆开。 */
const asKeyed = (v: JsonValue): { [key: string]: JsonValue } | undefined => (isPlainObject(v) ? v : v === null || v === '' ? {} : undefined)

/**
 * 把改动展开成对照：普通值一组；对象值（如按角色分段的 extraPrompts）按 key 拆开，只列有变化的 key，
 * 没变化的 key 折叠进 `unchanged`。需特别留意的改动（warn）整体显示、不拆分，避免红色标记落到无关的 key 上。
 */
export function agentChangeView(ops: readonly AgentOp[]): AgentChangeView {
  const changes: AgentChange[] = []
  const unchanged: AgentUnchanged[] = []
  for (const op of ops) {
    const title = `${op.targetLabel} · ${op.fieldLabel}`
    const warn = op.warn === true
    const bo = asKeyed(op.before)
    const ao = asKeyed(op.after)
    if (!op.secret && !warn && bo && ao && (isPlainObject(op.before) || isPlainObject(op.after))) {
      const keys = [...new Set([...Object.keys(bo), ...Object.keys(ao)])]
      const changed = keys.filter((k) => !sameJson(bo[k], ao[k]))
      for (const k of changed) changes.push({ key: `${op.target}.${op.field}.${k}`, title: `${title} · ${k}`, warn, ...sides(bo[k], ao[k]) })
      const same = keys.filter((k) => !changed.includes(k))
      if (same.length > 0) unchanged.push({ title, keys: same })
      continue
    }
    changes.push({ key: `${op.target}.${op.field}`, title, warn, ...sides(op.before, op.after, op.secret) })
  }
  return { changes, unchanged }
}
