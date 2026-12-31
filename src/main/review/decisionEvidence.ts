/**
 * 审查依据（TK-556）：分清谁说的话。
 * - 可引用：用户本人的发言（话题回复、用户发起的话题正文、任务留言、app 记进进展的用户回复）与需求文档；
 * - 背景：任务正文、话题正文与结论等 agent 写的内容，只帮助理解，不能作为「违背」的依据。
 */
import { linkedDiscussionIds, markdownConclusion, parseDiscussionBody, splitDiscussionBody, USER_AUTHOR } from '@flagship/board-core'
import type { Discussion, Task } from '../../shared/types'

export interface EvidenceBoard {
  getTask: (id: string) => Promise<Task>
  getDiscussion: (id: string) => Promise<Discussion>
}

export interface Source {
  /** S<n> = 用户原话（按时间先后编号）；R<n> = 需求文档 */
  id: string
  origin: string
  text: string
}

export interface Evidence {
  statements: Source[]
  docs: Source[]
  background: string
}

const TASK_LOG_HEADING = '## 进展记录'
const LOG_ITEM = /^- (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · ([^：]+)：(.*)$/
const DOC_PATH = /(?<![\w./-])docs\/[\w\-./\u4e00-\u9fff]+?\.md\b/g
const MAX_DOCS = 8

const stripComments = (s: string): string => s.replace(/<!--[\s\S]*?(-->|$)/g, '').trim()

/** 本地时间 `YYYY-MM-DD HH:mm`（与讨论记录、进展记录同一写法，可直接比较先后）。 */
const localMinute = (iso: string): string => {
  const d = new Date(iso)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

interface Said {
  at: string
  origin: string
  text: string
}

/** 进展记录里 app 同步进来的用户回复（`用户在 D-n …：` + 缩进引用）。 */
function syncedReplies(log: string, taskId: string): Said[] {
  const out: Said[] = []
  let cur: Said | undefined
  for (const line of log.split('\n')) {
    const item = LOG_ITEM.exec(line)
    if (item) {
      const [, at = '', actor = '', note = ''] = item
      cur = actor === 'flagship' && /^用户在 D-\d+ /.test(note) ? { at, origin: `${taskId} 进展记录里的${note.replace(/：$/, '')}`, text: '' } : undefined
      if (cur) out.push(cur)
    } else if (cur && /^\s*>/.test(line)) cur.text += `${line.replace(/^\s*> ?/, '')}\n`
  }
  return out
}

export async function collectEvidence(board: EvidenceBoard, taskId: string, readDoc: (path: string) => Promise<string | undefined>): Promise<Evidence> {
  const task = await board.getTask(taskId)
  const logAt = task.body.indexOf(`\n${TASK_LOG_HEADING}`)
  const description = logAt < 0 ? task.body : task.body.slice(0, logAt)
  const log = logAt < 0 ? '' : task.body.slice(logAt)
  const said: Said[] = []
  const background = [`任务 ${task.id}：${task.title}`, description.trim()]
  const docPaths = new Set<string>()
  const scan = (text: string): void => {
    for (const m of text.match(DOC_PATH) ?? []) if (!m.includes('..')) docPaths.add(m)
  }
  scan(task.body)

  for (const id of linkedDiscussionIds(task)) {
    // 读不到关联话题就让审查失败（没能完成），不能当作「没有用户决定」放行
    const d = await board.getDiscussion(id)
    const topic = splitDiscussionBody(d.body)?.question ?? d.body
    scan(d.body)
    if (d.repoPath?.endsWith('.md')) docPaths.add(d.repoPath)
    const entries = parseDiscussionBody(d.body)?.entries ?? []
    if (d.createdBy === USER_AUTHOR && d.questionVersion === undefined) said.push({ at: localMinute(d.createdAt), origin: `${id} 用户发起的话题正文`, text: topic })
    for (const e of entries) if (e.author === USER_AUTHOR) said.push({ at: e.at, origin: `${id} 用户回复（${e.at}）`, text: e.body })
    const conclusion = markdownConclusion(d)
    const others = entries.filter((e) => e.author !== USER_AUTHOR).map((e) => `[${e.at} ${e.author}] ${stripComments(e.body)}`)
    background.push([`话题 ${id}《${d.title}》`, conclusion ? `结论（agent 整理）：\n${conclusion}` : `正文：\n${topic}`, ...others].join('\n'))
  }
  for (const c of task.comments ?? []) if (c.author === USER_AUTHOR) said.push({ at: localMinute(c.at), origin: `${task.id} 用户留言 #${c.n}`, text: c.body })
  // 进展记录里的同步副本：话题里已经有原文的不重复列
  for (const s of syncedReplies(log, task.id)) {
    const text = s.text.replace(/…（已截断[^）]*）\s*$/, '').trim()
    if (!said.some((o) => normalizeQuote(o.text).includes(normalizeQuote(text)))) said.push({ ...s, text })
  }
  background.push(log.trim())

  const statements = said
    .map((s) => ({ ...s, text: stripComments(s.text) }))
    .filter((s) => s.text !== '')
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((s, i) => ({ id: `S${i + 1}`, origin: s.origin, text: s.text }))
  const docs: Source[] = []
  for (const path of [...docPaths].slice(0, MAX_DOCS)) {
    const text = await readDoc(path)
    if (text !== undefined) docs.push({ id: `R${docs.length + 1}`, origin: `需求文档 ${path}`, text })
  }
  return { statements, docs, background: background.filter(Boolean).join('\n\n') }
}

/** 比对原话时忽略空白与 markdown 标记（换行、引用符、加粗、行内代码）。 */
export const normalizeQuote = (s: string): string => s.replace(/[\s*`>]/g, '')
