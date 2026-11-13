import type { FlagshipEvent } from '@shared/types'

export const MEMORY_MAX_BYTES = 16 * 1024

/** 某角色最近一次 memory 变化的事件编号（agent 或用户修改都会写 memory_updated 事件）；没有返回 0。 */
export function lastMemoryChange(events: readonly FlagshipEvent[], role: string): number {
  let seq = 0
  for (const e of events) if (e.kind === 'memory_updated' && e.ref === role && e.seq > seq) seq = e.seq
  return seq
}

export const memoryBytes = (text: string): number => new TextEncoder().encode(text).length

/** "最后修改"的展示：用户 / 会话名 + 时间（本地时间）。从未修改过返回 undefined。 */
export function describeUpdater(updatedBy: string | undefined, updatedAt: string | undefined, slug: string | null): string | undefined {
  if (!updatedBy) return undefined
  const who = updatedBy === 'user' ? '用户' : slug && updatedBy.startsWith(`${slug}-`) ? updatedBy.slice(slug.length + 1) : updatedBy
  const d = updatedAt ? new Date(updatedAt) : undefined
  const when = d && !Number.isNaN(d.getTime()) ? ` · ${d.toLocaleString('zh-CN', { hour12: false })}` : ''
  return `${who}${when}`
}

/** 保存前的本地校验：超过上限不提交。 */
export function memorySizeProblem(text: string): string | undefined {
  const bytes = memoryBytes(text)
  return bytes > MEMORY_MAX_BYTES ? `内容 ${bytes} 字节，超过 ${MEMORY_MAX_BYTES / 1024}KB 上限，请精简后再保存` : undefined
}
