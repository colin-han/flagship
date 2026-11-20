import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { RUN_LOG_HEADING, splitSchedulerBody, validateSchedulerName } from '../../shared/scheduler'
import type { Clarity, Complexity } from '../../shared/dispatchRules'
import type { Priority, Scheduler, SchedulerTaskTemplate, Task, TaskStatus } from '../../shared/types'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import { slugify, type BoardStore } from '../store/boardStore'
import type { EventLog } from '../store/eventLog'
import { parseDoc, serializeDoc } from '../store/markdownDoc'
import { formatInTz, nextRun, nextRuns, validateCron } from './cron'

type SchedulerMeta = Omit<Scheduler, 'body' | 'name'> & { name?: string }

/** 旧数据缺名字时补成 `s-<n>`。 */
const withName = (meta: SchedulerMeta, body: string): Scheduler => ({ ...meta, name: meta.name ?? `s-${meta.id.slice(2)}`, body })

/** 已结束的任务状态：skipIfOpen 只在上次生成的任务仍未结束时跳过。 */
const CLOSED: ReadonlySet<TaskStatus> = new Set(['merged', 'released', 'done', 'cancelled'])
/** 触发时间比计划晚超过这个值，按"补跑"记录（app 关闭 / 电脑睡眠期间错过的触发）。 */
export const CATCHUP_AFTER_MS = 2 * 60_000

export type RunKind = 'scheduled' | 'catchup' | 'manual'

export interface RunResult {
  /** 生成的任务；被 skipIfOpen 跳过时为 undefined */
  task?: Task
  /** 跳过原因 */
  skipped?: string
}

export interface SchedulerCreateInput {
  title: string
  /** 名字（可选，缺省 `s-<n>`） */
  name?: string
  cron: string
  tz?: string
  task: { title: string; body: string; priority: Priority; complexity?: Complexity; clarity?: Clarity; expedite?: boolean }
  skipIfOpen?: boolean
  createdBy: string
}

export interface SchedulerPatch {
  title?: string
  name?: string
  cron?: string
  /** 空字符串 = 清除（回到本机时区） */
  tz?: string
  task?: { title?: string; body?: string; priority?: Priority; complexity?: Complexity; clarity?: Clarity; expedite?: boolean }
  skipIfOpen?: boolean
  enabled?: boolean
}

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T
}

/** 以 `YYYY-MM-DD HH:mm` 展示的触发时间（时区同计划任务）。 */
const fmt = (iso: string | Date, tz?: string): string => formatInTz(typeof iso === 'string' ? new Date(iso) : iso, tz)

/**
 * 计划任务（scheduler）的存储与引擎：`schedulers/S-n-<slug>.md`，到点按模板 `board.createTask` 新建普通任务。
 * 所有改动在 `schedulers.lock` 内串行；先写文件再 append 事件（与 BoardStore 同约定）。
 */
export class SchedulerService {
  private readonly dir: string
  private readonly lockFile: string

  constructor(
    projectDir: string,
    private readonly events: EventLog,
    private readonly board: BoardStore,
    private readonly clock: () => number = Date.now,
    /** 会话角色名（含 watcher 名）：scheduler 名不能与之重名 */
    private readonly reservedNames: () => readonly string[] = () => []
  ) {
    this.dir = join(projectDir, 'schedulers')
    this.lockFile = join(projectDir, 'schedulers.lock')
  }

  // ---------- 文件 ----------

  private async listFiles(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).filter((n) => /^S-\d+-.*\.md$/.test(n)).sort()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
  }

  private async read(id: string): Promise<{ path: string; doc: Scheduler }> {
    const name = (await this.listFiles()).find((f) => f.startsWith(`${id}-`))
    if (name === undefined) throw new Error(`计划任务 ${id} 不存在`)
    const path = join(this.dir, name)
    const { meta, body } = parseDoc<SchedulerMeta>(await readFile(path, 'utf8'))
    return { path, doc: withName(meta, body) }
  }

  private async save(path: string, s: Scheduler): Promise<void> {
    const { body, ...meta } = s
    await writeFileAtomic(path, serializeDoc(stripUndefined(meta), body))
  }

  async get(id: string): Promise<Scheduler> {
    return (await this.read(id)).doc
  }

  async list(opts: { includeArchived?: boolean } = {}): Promise<Scheduler[]> {
    const files = await this.listFiles()
    const all = await Promise.all(
      files.map(async (f) => {
        const { meta, body } = parseDoc<SchedulerMeta>(await readFile(join(this.dir, f), 'utf8'))
        return withName(meta, body)
      })
    )
    return all.filter((s) => opts.includeArchived === true || !s.archived).sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)))
  }

  /** 校验名字：格式、与会话角色名（含 watcher）及其他未归档 scheduler 不重名。 */
  private async checkName(name: string, selfId?: string): Promise<void> {
    const problem = validateSchedulerName(name)
    if (problem) throw new Error(`计划任务名字不合法：${problem}`)
    if (this.reservedNames().includes(name)) throw new Error(`计划任务名字 ${name} 与已有的会话 / watcher 重名`)
    const clash = (await this.list()).find((s) => s.id !== selfId && s.name === name)
    if (clash) throw new Error(`计划任务名字 ${name} 已被 ${clash.id} 使用`)
  }

  private static withLog(body: string, line: string): string {
    const log = body.includes(`\n${RUN_LOG_HEADING}`) ? body.trimEnd() : `${body.trimEnd()}\n\n${RUN_LOG_HEADING}`
    return `${log}\n- ${line}\n`
  }

  // ---------- 创建 / 修改 ----------

  /** 前 n 次触发时间（供 agent 向用户确认 cron 的含义）。 */
  upcoming(s: Pick<Scheduler, 'cron' | 'tz'>, n = 3, from: number = this.clock()): Date[] {
    return nextRuns(s.cron, s.tz, new Date(from), n)
  }

  async create(input: SchedulerCreateInput): Promise<Scheduler> {
    const title = input.title.trim()
    if (!title) throw new Error('计划任务标题不能为空')
    if (!input.task.title.trim()) throw new Error('任务模板标题不能为空')
    const tz = input.tz?.trim() || undefined
    validateCron(input.cron, tz)
    await mkdir(this.dir, { recursive: true })
    return withLock(this.lockFile, async () => {
      const max = (await this.listFiles()).reduce((m, f) => Math.max(m, Number(/^S-(\d+)-/.exec(f)?.[1] ?? 0)), 0)
      const id = `S-${max + 1}`
      const name = input.name?.trim() || `s-${max + 1}`
      await this.checkName(name)
      const now = new Date(this.clock())
      const first = nextRun(input.cron, tz, now)
      const s: Scheduler = {
        id,
        name,
        title,
        enabled: true,
        createdBy: input.createdBy,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        cron: input.cron.trim().split(/\s+/).join(' '),
        ...(tz ? { tz } : {}),
        task: stripUndefined<SchedulerTaskTemplate>({ title: input.task.title.trim(), priority: input.task.priority, complexity: input.task.complexity, clarity: input.task.clarity, expedite: input.task.expedite || undefined }),
        skipIfOpen: input.skipIfOpen ?? true,
        ...(first ? { nextRunAt: first.toISOString() } : {}),
        body: `${input.task.body.trimEnd()}\n\n${RUN_LOG_HEADING}\n`
      }
      await this.save(join(this.dir, `${id}-${slugify(title)}.md`), s)
      await this.events.append({
        actor: input.createdBy,
        kind: 'scheduler_created',
        ref: id,
        text: `创建计划任务 ${id}：${title}（cron ${s.cron}${tz ? ` ${tz}` : ''}${first ? `，下次 ${fmt(first, tz)}` : ''}）`
      })
      return s
    })
  }

  async update(id: string, actor: string, patch: SchedulerPatch): Promise<Scheduler> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.read(id)
      if (doc.archived) throw new Error(`计划任务 ${id} 已归档，不能修改`)
      const changes: string[] = []
      const now = new Date(this.clock())
      let reschedule = false
      if (patch.name !== undefined && patch.name.trim() !== doc.name) {
        await this.checkName(patch.name.trim(), id)
        changes.push(`改名 ${doc.name} → ${patch.name.trim()}`)
        doc.name = patch.name.trim()
      }
      if (patch.title !== undefined && patch.title.trim() !== doc.title) {
        if (!patch.title.trim()) throw new Error('计划任务标题不能为空')
        doc.title = patch.title.trim()
        changes.push('修改标题')
      }
      const nextCron = patch.cron === undefined ? doc.cron : patch.cron.trim().split(/\s+/).join(' ')
      const nextTz = patch.tz === undefined ? doc.tz : patch.tz.trim() || undefined
      if (nextCron !== doc.cron || nextTz !== doc.tz) {
        validateCron(nextCron, nextTz)
        if (nextCron !== doc.cron) changes.push(`cron ${doc.cron} → ${nextCron}`)
        if (nextTz !== doc.tz) changes.push(`时区 ${doc.tz ?? '本机'} → ${nextTz ?? '本机'}`)
        doc.cron = nextCron
        if (nextTz) doc.tz = nextTz
        else delete doc.tz
        reschedule = true
      }
      if (patch.task) {
        const t = patch.task
        if (t.title !== undefined && t.title.trim() !== doc.task.title) {
          if (!t.title.trim()) throw new Error('任务模板标题不能为空')
          doc.task.title = t.title.trim()
          changes.push('修改任务模板标题')
        }
        if (t.priority !== undefined && t.priority !== doc.task.priority) {
          doc.task.priority = t.priority
          changes.push(`模板优先级 → ${t.priority}`)
        }
        if (t.complexity !== undefined && t.complexity !== doc.task.complexity) {
          doc.task.complexity = t.complexity
          changes.push(`模板复杂度 → ${t.complexity}`)
        }
        if (t.clarity !== undefined && t.clarity !== doc.task.clarity) {
          doc.task.clarity = t.clarity
          changes.push(`模板确定性 → ${t.clarity}`)
        }
        if (t.expedite !== undefined && t.expedite !== (doc.task.expedite === true)) {
          if (t.expedite) doc.task.expedite = true
          else delete doc.task.expedite
          changes.push(t.expedite ? '模板标记用户在等' : '模板取消用户在等')
        }
        if (t.body !== undefined) {
          const { template, log } = splitSchedulerBody(doc.body)
          if (t.body.trim() !== template) {
            doc.body = `${t.body.trimEnd()}\n\n${RUN_LOG_HEADING}\n${log ? `${log}\n` : ''}`
            changes.push('修改任务正文模板')
          }
        }
      }
      if (patch.skipIfOpen !== undefined && patch.skipIfOpen !== doc.skipIfOpen) {
        doc.skipIfOpen = patch.skipIfOpen
        changes.push(`skipIfOpen → ${patch.skipIfOpen}`)
      }
      if (patch.enabled !== undefined && patch.enabled !== doc.enabled) {
        doc.enabled = patch.enabled
        changes.push(patch.enabled ? '启用' : '停用')
        reschedule = true
      }
      if (reschedule) {
        const next = doc.enabled ? nextRun(doc.cron, doc.tz, now) : undefined
        if (next) doc.nextRunAt = next.toISOString()
        else delete doc.nextRunAt
      }
      if (changes.length === 0) return doc
      doc.updatedAt = now.toISOString()
      await this.save(path, doc)
      await this.events.append({ actor, kind: 'scheduler_updated', ref: id, text: `更新计划任务 ${id}：${changes.join('，')}` })
      return doc
    })
  }

  /** 删除 = 归档：停用 + archived，文件保留，不再触发。 */
  async archive(id: string, actor: string): Promise<Scheduler> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.read(id)
      if (doc.archived) return doc
      doc.enabled = false
      doc.archived = true
      delete doc.nextRunAt
      doc.updatedAt = new Date(this.clock()).toISOString()
      await this.save(path, doc)
      await this.events.append({ actor, kind: 'scheduler_updated', ref: id, text: `归档计划任务 ${id}：${doc.title}` })
      return doc
    })
  }

  // ---------- 触发 ----------

  /** 立即运行一次（不影响下次触发时间；不受 enabled / skipIfOpen 限制，已归档的不可运行）。 */
  async runNow(id: string, actor: string): Promise<RunResult> {
    return withLock(this.lockFile, async () => {
      const { path, doc } = await this.read(id)
      if (doc.archived) throw new Error(`计划任务 ${id} 已归档，不能运行`)
      return this.fire(path, doc, 'manual', actor, new Date(this.clock()))
    })
  }

  /**
   * 检查到期的计划任务并触发（由 app 每 30 秒调用一次，启动后第一次调用即处理 app 关闭期间错过的触发）。
   * 错过多次也只触发一次：nextRunAt 之后直接推进到"现在之后"的下一次。
   * 返回本次触发（含跳过）的结果。
   */
  async tick(): Promise<{ id: string; result: RunResult }[]> {
    const now = new Date(this.clock())
    const due = (await this.list()).filter((s) => s.enabled && s.nextRunAt !== undefined && Date.parse(s.nextRunAt) <= now.getTime())
    const out: { id: string; result: RunResult }[] = []
    for (const s of due) {
      const result = await withLock(this.lockFile, async () => {
        // 加锁后重读：可能刚被停用 / 归档 / 另一次触发处理过。
        const { path, doc } = await this.read(s.id)
        if (!doc.enabled || doc.archived || doc.nextRunAt === undefined || Date.parse(doc.nextRunAt) > now.getTime()) return undefined
        const late = now.getTime() - Date.parse(doc.nextRunAt)
        return this.fire(path, doc, late > CATCHUP_AFTER_MS ? 'catchup' : 'scheduled', s.createdBy, now)
      })
      if (result) out.push({ id: s.id, result })
    }
    // 启用但缺少 nextRunAt（如手工编辑过文件）：补算，不触发。
    for (const s of await this.list()) {
      if (!s.enabled || s.nextRunAt !== undefined) continue
      await withLock(this.lockFile, async () => {
        const { path, doc } = await this.read(s.id)
        if (!doc.enabled || doc.archived || doc.nextRunAt !== undefined) return
        const next = nextRun(doc.cron, doc.tz, now)
        if (!next) return
        doc.nextRunAt = next.toISOString()
        await this.save(path, doc)
      })
    }
    return out
  }

  /** 调用方须持有 schedulers.lock。 */
  private async fire(path: string, doc: Scheduler, kind: RunKind, actor: string, now: Date): Promise<RunResult> {
    const label = kind === 'catchup' ? '补跑' : kind === 'manual' ? `手动运行（${actor}）` : '触发'
    const stamp = fmt(now, doc.tz)
    let result: RunResult
    let line: string
    if (kind !== 'manual' && doc.skipIfOpen && doc.lastTaskId && (await this.isOpen(doc.lastTaskId))) {
      const skipped = `上次生成的 ${doc.lastTaskId} 尚未结束`
      result = { skipped }
      line = `${stamp} · ${label}：跳过（${skipped}）`
    } else {
      const { template } = splitSchedulerBody(doc.body)
      const task = await this.board.createTask({
        title: `${doc.task.title} (${stamp})`,
        body: `${template}\n\n由计划任务 ${doc.id}（${doc.name}）生成`,
        priority: doc.task.priority,
        createdBy: `scheduler:${doc.id}`,
        ...(doc.task.complexity ? { complexity: doc.task.complexity } : {}),
        ...(doc.task.clarity ? { clarity: doc.task.clarity } : {}),
        ...(doc.task.expedite ? { expedite: true } : {})
      })
      doc.lastTaskId = task.id
      result = { task }
      line = `${stamp} · ${label}：生成 ${task.id}`
    }
    doc.lastRunAt = now.toISOString()
    if (kind !== 'manual') {
      const next = nextRun(doc.cron, doc.tz, now)
      if (next) doc.nextRunAt = next.toISOString()
      else delete doc.nextRunAt
    }
    doc.body = SchedulerService.withLog(doc.body, line)
    doc.updatedAt = now.toISOString()
    await this.save(path, doc)
    await this.events.append({
      actor: `scheduler:${doc.id}`,
      kind: 'scheduler_run',
      ref: doc.id,
      text: result.task ? `计划任务 ${doc.id}（${doc.title}）${label}：已生成 ${result.task.id}` : `计划任务 ${doc.id}（${doc.title}）${label}：跳过，${result.skipped}`
    })
    return result
  }

  private async isOpen(taskId: string): Promise<boolean> {
    try {
      return !CLOSED.has((await this.board.getTask(taskId)).status)
    } catch {
      return false // 任务不存在（被删）：视为已结束
    }
  }
}
