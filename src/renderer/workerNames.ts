import type { SessionConfig } from '@shared/types'
import { workerRef } from '@shared/workerIdentity'

/** 对外显示：`text` 为主文本（显示名，没有则 `W-n`），`ref` 为弱标签 `W-n`；非会话名（用户、系统等）原样返回、没有 ref。 */
export interface NameLabel {
  text: string
  ref?: string
  /** 悬浮提示 / 纯文本场景用：`W-n（显示名）` 或原名 */
  full: string
}

export type NameBook = ReadonlyMap<string, NameLabel>

/** 会话名（`<slug>-<role>`）→ 标签。配置里没有编号的会话（Monitor 等）不入表，保持原名。 */
export function buildNameBook(sessions: readonly Pick<SessionConfig, 'role' | 'workerId' | 'displayName'>[], sessionNames: Readonly<Record<string, string>>): NameBook {
  const book = new Map<string, NameLabel>()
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
  return book.get(name) ?? { text: name, full: name }
}

/** 候选搜索用：会话的 `W-n` 与显示名（小写），不带编号的返回空数组。 */
export function searchKeysOf(s: Pick<SessionConfig, 'workerId' | 'displayName'>): string[] {
  if (s.workerId === undefined) return []
  return [workerRef(s.workerId).toLowerCase(), ...(s.displayName ? [s.displayName.toLowerCase()] : [])]
}
