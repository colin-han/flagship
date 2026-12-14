import type { Discussion, BoardTask as Task, TaskStatus } from './types'

/**
 * 讨论 ↔ 任务的关联与「结论」段（D-95 A + B，TK-468）。纯函数，主进程与界面共用。
 *
 * - 任务的关联讨论 = `discussions` 字段 ∪ 挂起等待的讨论（`blockedOn.discussions`，waitFor 自动算关联）；
 * - 讨论主题末尾约定一段 `## 结论`：agent 定论（settled）前必须写好，定论时 app 把它附到关联的未收尾任务上。
 */

/** 讨论编号格式。 */
export const DISCUSSION_ID_RE = /^D-\d+$/

/** 未收尾的任务状态：用户在关联讨论里的回复 / 定论结论只同步到这些任务。 */
export const OPEN_TASK_STATUSES: readonly TaskStatus[] = ['todo', 'in_progress', 'review', 'rejected', 'blocked']

export const isOpenTask = (status: TaskStatus): boolean => OPEN_TASK_STATUSES.includes(status)

/** 任务关联的讨论（去重，`discussions` 在前，再补挂起等待的讨论）。 */
export function linkedDiscussionIds(t: Pick<Task, 'discussions' | 'blockedOn'>): string[] {
  return [...new Set([...(t.discussions ?? []), ...(t.blockedOn?.discussions ?? [])])]
}

/** 关联了某个讨论的任务（保持传入顺序）。 */
export function tasksLinkedTo<T extends Pick<Task, 'discussions' | 'blockedOn'>>(discussionId: string, tasks: readonly T[]): T[] {
  return tasks.filter((t) => linkedDiscussionIds(t).includes(discussionId))
}

/**
 * 规范化 `discussions` 参数：去首尾空白、`d-3` 转成 `D-3`、去重；格式不对或讨论不存在时抛错。
 * known = 项目里存在的讨论号。
 */
export function normalizeDiscussionIds(raw: readonly string[], known: ReadonlySet<string>): string[] {
  const out: string[] = []
  for (const r of raw) {
    const id = r.trim().toUpperCase()
    if (id === '') continue
    if (!DISCUSSION_ID_RE.test(id)) throw new Error(`关联讨论的编号格式应为 D-n：${r}`)
    if (!known.has(id)) throw new Error(`关联的讨论 ${id} 不存在`)
    if (!out.includes(id)) out.push(id)
  }
  return out
}

// ---------- 结论段 ----------

/** 结论段的标题（md 主题）。 */
export const CONCLUSION_HEADING = '## 结论'

const FENCE = /^\s*(```|~~~)/
const CONCLUSION_HEAD = /^##\s+结论\s*$/
/** 结论段到下一个一级 / 二级标题为止（三级及以下标题属于结论内容）。 */
const SECTION_END = /^#{1,2}\s/

/** md 主题里 `## 结论` 段的内容（不含标题，去首尾空白）；没有这一段或内容为空返回 undefined。代码块里的标题不算。 */
export function conclusionOfMarkdown(topic: string): string | undefined {
  const lines = topic.split(/\r?\n/)
  let inFence = false
  let start = -1
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    if (FENCE.test(line)) inFence = !inFence
    if (inFence) continue
    if (start < 0) {
      if (CONCLUSION_HEAD.test(line.trim())) start = i + 1
    } else if (SECTION_END.test(line)) {
      end = i
      break
    }
  }
  if (start < 0) return undefined
  const text = lines.slice(start, end).join('\n').trim()
  return text === '' ? undefined : text
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' }

/** html 主题里 `<h2>结论</h2>` 之后、下一个 h1 / h2 之前的纯文本（去标签、合并空白）；没有或为空返回 undefined。 */
export function conclusionOfHtml(html: string): string | undefined {
  const head = /<h2\b[^>]*>\s*结论\s*<\/h2>/i.exec(html)
  if (!head) return undefined
  const rest = html.slice(head.index + head[0].length)
  const stop = /<h[12]\b|<\/body\b/i.exec(rest)
  const section = stop ? rest.slice(0, stop.index) : rest
  const text = section
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/li|\/div|\/h[3-6])\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l !== '')
    .join('\n')
  return text === '' ? undefined : text
}

/** 同步到任务进展记录的原文上限（字符）：超出截断并提示到讨论里看全文。 */
export const SYNC_TEXT_LIMIT = 600

/** 截断过长的原文。 */
export function clipSyncText(text: string, discussionId: string, limit: number = SYNC_TEXT_LIMIT): string {
  const t = text.trim()
  return t.length <= limit ? t : `${t.slice(0, limit).trimEnd()}…（已截断，全文见 ${discussionId}）`
}

/** 多行原文写进进展记录（一条列表项）：首行跟在说明后面，正文每行缩进成引用，保持在同一个列表项里。 */
export function quoteForLog(text: string): string {
  return text
    .split('\n')
    .map((l) => `  > ${l}`.trimEnd())
    .join('\n')
}

/** 用户在关联讨论里回复 → 任务进展记录。 */
export const replySyncNote = (d: Pick<Discussion, 'id'>, body: string): string => `用户在 ${d.id} 回复：\n${quoteForLog(clipSyncText(body, d.id))}`

/** 讨论定论 → 任务进展记录。 */
export const settledSyncNote = (d: Pick<Discussion, 'id'>, conclusion: string | undefined): string =>
  conclusion ? `${d.id} 已定论，结论：\n${quoteForLog(clipSyncText(conclusion, d.id))}` : `${d.id} 已定论（主题里没有「结论」段，详见讨论主题）`
