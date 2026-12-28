import type { SessionConfig } from '@shared/types'
import type { MonitorView } from '@shared/monitor'
import { monitorRef } from '@shared/monitorIdentity'
import { workerRef } from '@shared/workerIdentity'
import { RESEARCH_ACTOR, RESEARCH_LABEL } from '@shared/research'

/** 对外显示：`text` 为主文本（显示名，没有则 `W-n`），`ref` 为弱标签 `W-n`；非会话名（用户、系统等）原样返回、没有 ref。 */
export interface NameLabel {
  text: string
  ref?: string
  /** 悬浮提示 / 纯文本场景用：`W-n（显示名）` 或原名 */
  full: string
}

export type NameBook = ReadonlyMap<string, NameLabel>

/** 会话名（`<slug>-<role>`）→ 标签。配置里没有编号的会话（Monitor 等）不入表，保持原名。 */
export function buildNameBook(
  sessions: readonly Pick<SessionConfig, 'role' | 'workerId' | 'displayName'>[],
  sessionNames: Readonly<Record<string, string>>,
  monitors: readonly Pick<MonitorView, 'name' | 'sessionName' | 'config'>[] = []
): NameBook {
  const book = new Map<string, NameLabel>()
  // Monitor：会话名 / 内部名 → 显示名 + M-n（D-56）
  for (const m of monitors) {
    if (m.config.monitorId === undefined) continue
    const ref = monitorRef(m.config.monitorId)
    const l: NameLabel = { text: m.config.displayName || ref, ref: m.config.displayName ? ref : undefined, full: m.config.displayName ? `${ref}（${m.config.displayName}）` : ref }
    book.set(m.sessionName, l)
    book.set(m.name, l)
  }
  for (const s of sessions) {
    const name = sessionNames[s.role]
    if (name === undefined || s.workerId === undefined) continue
    const ref = workerRef(s.workerId)
    const text = s.displayName || ref
    book.set(name, { text, ref: s.displayName ? ref : undefined, full: s.displayName ? `${ref}（${s.displayName}）` : ref })
    book.set(s.role, book.get(name) as NameLabel)
  }
  return book
}

export function labelOf(name: string, book: NameBook): NameLabel {
  if (name === RESEARCH_ACTOR) return { text: RESEARCH_LABEL, full: RESEARCH_LABEL }
  return book.get(name) ?? { text: name, full: name }
}

/** 候选搜索用：会话的 `W-n` 与显示名（小写），不带编号的返回空数组。 */
export function searchKeysOf(s: Pick<SessionConfig, 'workerId' | 'displayName'>): string[] {
  if (s.workerId === undefined) return []
  return [workerRef(s.workerId).toLowerCase(), ...(s.displayName ? [s.displayName.toLowerCase()] : [])]
}

/** 名字表 → 「会话名 / 内部角色名 → 显示名」（只含带显示名的会话，且排除 architect 等没有编号后缀的纯角色名）。 */
export function displayNameMap(book: NameBook): Map<string, string> {
  const m = new Map<string, string>()
  for (const [k, l] of book) if (l.ref && /^.+-.+$/.test(k) && !/^(architect|reviewer|triage|task-manager)$/.test(k)) m.set(k, l.text)
  return m
}
