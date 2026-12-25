import type { EventLog } from '../store/eventLog'

/** 促成它的对话全部列出，其余只列最近这么多条；过长的截断：原文在主时间线里 */
const MAX = 20
const MAX_CHARS = 2000

const ROLE_TEXT: Readonly<Record<string, string>> = { origin: '促成它的对话', reply: '在主入口的答复', posted: '发给它的消息', mention: '发给它的消息' }

/** 属于该对象、但不在它自己的记录里的消息（TK-560）；没有或项目还没启用数据库时为空串。 */
export function relatedText(events: Pick<EventLog, 'timeline'>, object: string, label: (session: string) => string): string {
  const all = events.timeline()?.relatedMessages(object) ?? []
  if (all.length === 0) return ''
  const rest = all.filter((m) => m.role !== 'origin').slice(-MAX)
  const shown = all.filter((m) => m.role === 'origin' || rest.includes(m))
  const lines = shown.map((m) => {
    const body = m.body.trim()
    return `### #${m.seq} · ${m.ts} · ${m.author === 'user' ? '用户' : label(m.author)}（${ROLE_TEXT[m.role] ?? m.role}）\n\n${body.length > MAX_CHARS ? `${body.slice(0, MAX_CHARS)}…（已截断）` : body}`
  })
  return `\n\n## 相关对话\n\n${all.length > shown.length ? `（另有 ${all.length - shown.length} 条较早的没有列出）\n\n` : ''}${lines.join('\n\n')}`
}
