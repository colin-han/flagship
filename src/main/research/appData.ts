/**
 * 调研助手能查的 app 数据：任务、话题、时间线、日志、用量、执行统计。都限定当前项目，给出去之前打码。
 * 脚本不能直接读 app 数据目录，要统计时由 app 把副本导出到本次调研的临时目录。
 */
import { lstat, open, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MinuteRow } from '../cost/minuteStore'
import { RunLogReader } from '../runStats/runLog'
import type { BoardStore } from '../store/boardStore'
import type { EventLog } from '../store/eventLog'
import { readSearch } from '../controller/timelineReader'
import type { FlagshipEvent } from '../../shared/types'

export const EXPORT_KINDS = ['timeline', 'tasks', 'discussions', 'usage', 'runs', 'commits'] as const
export type ExportKind = (typeof EXPORT_KINDS)[number]
export const EXPORT_LIMIT = 50 * 1024 * 1024
const LOG_READ_BYTES = 4 * 1024 * 1024

const EXPORT_HELP: Record<ExportKind, string> = {
  timeline: '每行一条：seq、ts、actor、kind、ref、inputSeq、ack、text（kind=user_input 是用户的消息）',
  tasks: '每行一个任务：id、title、status、priority、level、assignee、createdAt、updatedAt、body（含进展记录）等',
  discussions: '每行一个话题：id、title、status、createdAt、updatedAt、body（正文与讨论记录）等',
  usage: '每行一分钟、一个会话、一个模型的用量：minute、agent、model、input、output、cacheRead、cacheWrite、messages（最近 30 天）',
  runs: '每行一条执行记录：type=busy 是会话状态变化（at 毫秒时间戳），type=delivery 是消息送达',
  commits: '每行一个提交：hash、date、author、subject、files（[增加行数, 删除行数, 路径]）；最近 2000 个'
}

export interface AppDataDeps {
  dir: string
  /** app 日志目录（全部项目共用） */
  appLogDir: string
  board: Pick<BoardStore, 'listTasks' | 'getTask' | 'listDiscussions' | 'getDiscussion'>
  events: Pick<EventLog, 'list' | 'timeline'>
  usage: () => Promise<MinuteRow[]>
  /** 其他项目的名称、标识与目录：共用日志里提到它们的行不给 */
  otherProjects: () => Promise<string[]>
  commits: () => Promise<unknown[]>
  redact: (text: string) => string
}

const eventLine = (e: FlagshipEvent): string => `#${e.seq} ${e.ts} ${e.actor} ${e.kind}${e.ref ? ` ${e.ref}` : ''}：${e.text.length > 1500 ? `${e.text.slice(0, 1500)}…` : e.text}`

export class AppData {
  constructor(private readonly d: AppDataDeps) {}

  async taskList(status?: string): Promise<string> {
    const all = (await this.d.board.listTasks()).filter((t) => status === undefined || t.status === status)
    return this.d.redact(all.map((t) => `${t.id} [${t.status}] ${t.priority} ${t.title}${t.assignee ? `（${t.assignee}）` : ''} 更新于 ${t.updatedAt}`).join('\n') || '（没有）')
  }

  async task(id: string): Promise<string> {
    const { body, comments, ...meta } = await this.d.board.getTask(id)
    return this.d.redact(`${JSON.stringify(meta, null, 1)}\n\n${body}${comments?.length ? `\n\n## 留言\n\n${comments.map((c) => `#${c.n} ${c.at} ${c.author}：${c.body}`).join('\n\n')}` : ''}`)
  }

  async discussionList(status?: string): Promise<string> {
    const all = (await this.d.board.listDiscussions()).filter((x) => status === undefined || x.status === status)
    return this.d.redact(all.map((x) => `${x.id} [${x.status}] ${x.title} 更新于 ${x.updatedAt}`).join('\n') || '（没有）')
  }

  async discussion(id: string): Promise<string> {
    const { body, ...meta } = await this.d.board.getDiscussion(id)
    return this.d.redact(`${JSON.stringify(meta, null, 1)}\n\n${body}`)
  }

  async timeline(query: string, limit: number): Promise<string> {
    const all = await this.d.events.list()
    const db = this.d.events.timeline()
    const terms = query.toLowerCase().split(/\s+/).filter((t) => t !== '')
    if (terms.length === 0) throw new Error('query 不能为空')
    const seqs = db ? new Set(readSearch(db, {}, query)) : undefined
    const hit = all.filter((e) => (seqs ? seqs.has(e.seq) : terms.every((t) => `${e.ref ?? ''} ${e.text}`.toLowerCase().includes(t))))
    const shown = hit.slice(-limit)
    return this.d.redact(`命中 ${hit.length} 条${hit.length > shown.length ? `，显示最新 ${shown.length} 条` : ''}\n\n${shown.map(eventLine).join('\n')}`)
  }

  private async logFiles(): Promise<Map<string, { path: string; shared: boolean; size: number; mtime: Date }>> {
    const out = new Map<string, { path: string; shared: boolean; size: number; mtime: Date }>()
    for (const [prefix, dir] of [['app', this.d.appLogDir], ['project', join(this.d.dir, 'logs')]] as const) {
      for (const name of await readdir(dir).catch(() => [])) {
        if (!/^[\w.-]+\.log(?:\.\d+)?$/.test(name)) continue
        const path = join(dir, name)
        const s = await lstat(path).catch(() => undefined)
        if (s?.isFile()) out.set(`${prefix}/${name}`, { path, shared: prefix === 'app', size: s.size, mtime: s.mtime })
      }
    }
    return out
  }

  /** 不给 file 时列出有哪些日志；共用日志里提到其他项目的行去掉。 */
  async log(file: string | undefined, o: { contains?: string; lines: number }): Promise<string> {
    const files = await this.logFiles()
    if (file === undefined) return [...files].map(([n, f]) => `${n} ${Math.ceil(f.size / 1024)}KB 更新于 ${f.mtime.toISOString()}`).join('\n') || '（没有日志）'
    const f = files.get(file)
    if (!f) throw new Error(`没有日志 ${file}（不给 file 可列出全部）`)
    const h = await open(f.path, 'r')
    let text: string
    try {
      const start = Math.max(0, f.size - LOG_READ_BYTES)
      const buf = Buffer.alloc(f.size - start)
      const { bytesRead } = await h.read(buf, 0, buf.length, start)
      text = buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      await h.close()
    }
    const others = f.shared ? (await this.d.otherProjects()).filter((x) => x.length >= 2) : []
    const wanted = o.contains?.toLowerCase()
    const lines = text.split('\n').filter((l) => l !== '' && !others.some((x) => l.includes(x)) && (wanted === undefined || l.toLowerCase().includes(wanted)))
    const shown = lines.slice(-o.lines)
    return this.d.redact(`${lines.length > shown.length ? `共 ${lines.length} 行，显示最后 ${shown.length} 行\n` : ''}${shown.join('\n') || '（没有匹配的行）'}`)
  }

  private async rows(kind: ExportKind): Promise<readonly unknown[]> {
    switch (kind) {
      case 'timeline':
        return this.d.events.list()
      case 'tasks':
        return Promise.all((await this.d.board.listTasks()).map((t) => this.d.board.getTask(t.id)))
      case 'discussions':
        return Promise.all((await this.d.board.listDiscussions()).map((x) => this.d.board.getDiscussion(x.id)))
      case 'usage':
        return this.d.usage()
      case 'runs': {
        const r = new RunLogReader(this.d.dir)
        await r.refresh()
        return [...r.busy, ...r.deliveries.map((x) => ({ type: 'delivery', ...x }))]
      }
      case 'commits':
        return this.d.commits()
    }
  }

  /** 导出到 dir 下的 `<kind>.jsonl`；太大时保留最新的部分。 */
  async export(kinds: readonly ExportKind[], dir: string, limit = EXPORT_LIMIT): Promise<string> {
    const out: string[] = []
    for (const kind of new Set(kinds)) {
      const rows = await this.rows(kind)
      const lines: string[] = []
      let size = 0
      for (let i = rows.length - 1; i >= 0; i--) {
        // 逐个字段打码：在 JSON 文本上替换会破坏引号
        const line = JSON.stringify(rows[i], (_k, v: unknown) => (typeof v === 'string' ? this.d.redact(v) : v))
        size += Buffer.byteLength(line) + 1
        if (size > limit) break
        lines.push(line)
      }
      await writeFile(join(dir, `${kind}.jsonl`), lines.reverse().map((l) => `${l}\n`).join(''), { mode: 0o600 })
      out.push(`${kind}.jsonl：${lines.length} 行${lines.length < rows.length ? `（共 ${rows.length} 行，太大，只导出最新的）` : ''}。${EXPORT_HELP[kind]}`)
    }
    return out.join('\n')
  }
}
