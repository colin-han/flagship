import type { SearchAction, SearchGroup, SearchHit, SearchKind, SearchTab } from '@shared/search'
import { SEARCH_KIND_LABEL, SEARCH_TABS } from '@shared/search'

/**
 * ⌘P 搜索浮层的行模型（TK-320）：把分组结果 / 最近访问展开成可上下移动的行。
 * agent / Monitor 每个对象两行（终端在上、设置在下），其余对象一行；「全部」页签每组截断时末尾加「更多（N）」行。
 */
export type SearchRow =
  | { type: 'header'; key: string; kind: SearchKind; label: string }
  | { type: 'hit'; key: string; hit: SearchHit; action: SearchAction; /** 同一对象的第几行（0 起） */ sub: number }
  | { type: 'more'; key: string; kind: SearchKind; count: number }

const hitRows = (hit: SearchHit): SearchRow[] =>
  hit.doc.actions.map((action, sub) => ({ type: 'hit', key: `${hit.doc.kind}:${hit.doc.key}:${sub}`, hit, action, sub }))

/** 分组结果 → 行。showHeaders：「全部」页签显示分组标题与「更多」。 */
export function rowsOfGroups(groups: readonly SearchGroup[], showHeaders: boolean): SearchRow[] {
  return groups.flatMap((g) => [
    ...(showHeaders ? [{ type: 'header' as const, key: `h:${g.kind}`, kind: g.kind, label: `${SEARCH_KIND_LABEL[g.kind]}（${g.total}）` }] : []),
    ...g.hits.flatMap(hitRows),
    ...(showHeaders && g.total > g.hits.length ? [{ type: 'more' as const, key: `more:${g.kind}`, kind: g.kind, count: g.total }] : [])
  ])
}

/** 最近访问 → 行（按页签过滤）。 */
export function rowsOfRecent(recent: readonly SearchHit[], tab: SearchTab): SearchRow[] {
  return recent.filter((h) => tab === 'all' || h.doc.kind === tab).flatMap(hitRows)
}

/** 可高亮的行下标（跳过分组标题）。 */
export const selectable = (rows: readonly SearchRow[]): number[] => rows.flatMap((r, i) => (r.type === 'header' ? [] : [i]))

/** 上下移动高亮：在可选行之间循环。 */
export function moveHighlight(rows: readonly SearchRow[], current: number, delta: 1 | -1): number {
  const sel = selectable(rows)
  if (sel.length === 0) return -1
  const at = sel.indexOf(current)
  if (at < 0) return sel[0]
  return sel[(at + delta + sel.length) % sel.length]
}

/** ⌘← / ⌘→ 切换页签（循环）。 */
export function shiftTab(tab: SearchTab, delta: 1 | -1): SearchTab {
  const i = SEARCH_TABS.indexOf(tab)
  return SEARCH_TABS[(i + delta + SEARCH_TABS.length) % SEARCH_TABS.length]
}

/**
 * ↩ / ⇧↩ 要执行的动作：↩ 执行高亮行；⇧↩ 执行高亮对象的第二个动作（agent / Monitor 的设置），对象只有一个动作时同 ↩。
 * 返回 'more' 表示切到该类页签。
 */
export function actionOf(row: SearchRow | undefined, shift: boolean): { action: SearchAction } | { more: SearchKind } | undefined {
  if (!row || row.type === 'header') return undefined
  if (row.type === 'more') return { more: row.kind }
  if (shift && row.hit.doc.actions.length > 1) return { action: row.hit.doc.actions[1] }
  return { action: row.action }
}
