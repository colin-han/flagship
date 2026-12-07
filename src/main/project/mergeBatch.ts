import { mkdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { BatchFixInfo, Task, TaskStatus } from '../../shared/types'
import type { NewEvent } from '../store/eventLog'
import { writeFileAtomic } from '../store/atomicFile'

/**
 * 批量合并（D-89 / TK-438）：reviewer 一次处理全部排队的合并请求，逐个合并进主工作分支（each 检查逐个跑、失败逐个打回），
 * 全部合完后在主工作分支顶端只跑一次批量检查（如 e2e）。
 *
 * app 侧只做记录与善后，不碰 git 工作区：
 * - 批次状态持久化在项目数据目录 `merge-batch.json`（左栏「批量合并：TK-a +N」、巡检、reviewer 重启后续上）；
 * - 批量检查失败**不打回**（develop 已包含这些合并），新出现的失败用例自动建 P0 修复任务；已在未完成修复任务里的用例算「已知失败」，不重复建；
 * - 有未完成的修复任务时，在 git common dir 写 `flagship-e2e-broken`（任务号与用例），release.sh 据此拒绝发布；修复任务结束后删除。
 */

export const BATCH_STATE_FILE = 'merge-batch.json'
export const E2E_BROKEN_MARKER = 'flagship-e2e-broken'
/** 修复任务正文里保留的检查输出末尾字符数 */
export const FIX_OUTPUT_TAIL = 4000

const CLOSED: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['merged', 'released', 'done', 'cancelled'])

export interface ActiveBatch {
  id: string
  taskIds: string[]
  /** ISO */
  startedAt: string
}

interface BatchFile {
  seq: number
  active?: ActiveBatch
}

export type BatchResult = 'passed' | 'failed' | 'skipped'

export interface BatchEndInput {
  /** passed = 批量检查通过；failed = 有失败用例；skipped = 没有任务需要批量检查（或全部被打回） */
  result: BatchResult
  /** failed 时必填：失败的用例名（如 e2e 的「文件 › 用例标题」） */
  failedTests?: string[]
  /** 失败命令的输出末尾 */
  output?: string
  /** 失败截图路径（相对仓库根或绝对路径） */
  screenshots?: string[]
  /** 疑似元凶：本批命中批量检查触发规则的任务 */
  suspects?: string[]
  /** 补充说明（跑了哪些命令、耗时等） */
  note?: string
}

export interface MergeBatchDeps {
  /** 项目数据目录 */
  dir: string
  board: {
    getTask: (id: string) => Promise<Task>
    listTasks: () => Promise<Task[]>
    createTask: (input: { title: string; body: string; priority: 'P0'; createdBy: string; level: 2; batchFix: BatchFixInfo }) => Promise<Task>
    updateTask: (id: string, actor: string, patch: { note: string }) => Promise<Task>
  }
  appendEvent: (e: NewEvent) => Promise<unknown>
  /** app 事件的 actor（修复任务的创建者） */
  appActor: string
  now: () => number
  /** 仓库的 git common dir（绝对路径）；拿不到返回 undefined（此时不写标记） */
  gitCommonDir: () => Promise<string | undefined>
  /** 批量检查的命令（写进修复任务的验收条件）；没设置返回空 */
  batchCommands: () => readonly string[]
  log?: (m: string) => void
}

const minutesBetween = (fromIso: string, to: number): number => Math.max(0, Math.round((to - Date.parse(fromIso)) / 60_000))

const tail = (s: string, n: number): string => (s.length > n ? `…${s.slice(s.length - n)}` : s)

/** 规整用例名：trim、去空、去重，保持顺序。 */
export function normalizeTests(list: readonly string[] | undefined): string[] {
  const out: string[] = []
  for (const x of list ?? []) {
    const s = x.replace(/\s+/g, ' ').trim()
    if (s !== '' && !out.includes(s)) out.push(s)
  }
  return out
}

/** 未完成的 e2e 修复任务（批量合并失败时建的）。 */
export const openFixTasks = (tasks: readonly Task[]): Task[] => tasks.filter((t) => t.batchFix && !CLOSED.has(t.status))

/** 发布拦截标记的内容：每个未完成修复任务一行；没有返回 undefined。 */
export function markerContent(tasks: readonly Task[]): string | undefined {
  const open = openFixTasks(tasks)
  if (open.length === 0) return undefined
  return `${open.map((t) => `${t.id}\t${t.title}\t${(t.batchFix as BatchFixInfo).failedTests.join('; ')}`).join('\n')}\n`
}

export class MergeBatchService {
  /** 串行化本服务的读写 */
  private chain: Promise<unknown> = Promise.resolve()
  private lastMarker: string | null | undefined = null
  /** 上次同步时未完成的修复任务：只有它们的状态变化才需要重新同步标记 */
  private openIds = new Set<string>()

  constructor(private readonly deps: MergeBatchDeps) {}

  private get file(): string {
    return join(this.deps.dir, BATCH_STATE_FILE)
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn)
    this.chain = next.catch(() => undefined)
    return next
  }

  private async read(): Promise<BatchFile> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<BatchFile>
      const seq = typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : 0
      const a = raw.active
      const active = a && typeof a.id === 'string' && Array.isArray(a.taskIds) && typeof a.startedAt === 'string' ? { id: a.id, taskIds: a.taskIds.filter((x): x is string => typeof x === 'string'), startedAt: a.startedAt } : undefined
      return { seq, ...(active ? { active } : {}) }
    } catch {
      return { seq: 0 }
    }
  }

  private async write(f: BatchFile): Promise<void> {
    await mkdir(this.deps.dir, { recursive: true })
    await writeFileAtomic(this.file, `${JSON.stringify(f, null, 2)}\n`)
  }

  /** 进行中的批次（巡检与左栏用）。 */
  async active(): Promise<{ id: string; taskIds: string[]; startedAt: number } | undefined> {
    const a = (await this.read()).active
    return a ? { id: a.id, taskIds: a.taskIds, startedAt: Date.parse(a.startedAt) } : undefined
  }

  /** 开始一批：至少 2 个、都处于 review；已有进行中的批次时拒绝（先结束它）。 */
  begin(taskIds: readonly string[], actor: string): Promise<string> {
    return this.serial(async () => {
      const ids = [...new Set(taskIds.map((x) => x.trim()).filter(Boolean))]
      if (ids.length < 2) throw new Error('批量合并至少要 2 个任务；只有 1 个待合并任务时按逐个流程处理')
      const f = await this.read()
      if (f.active) throw new Error(`已有进行中的批次 ${f.active.id}（${f.active.taskIds.join('、')}，开始于 ${f.active.startedAt}）：先把它处理完并 merge_batch(action="end")`)
      for (const id of ids) {
        const t = await this.deps.board.getTask(id)
        if (t.status !== 'review') throw new Error(`${id} 当前是 ${t.status}，不是待合并（review）状态`)
      }
      const id = `B-${f.seq + 1}`
      const active: ActiveBatch = { id, taskIds: ids, startedAt: new Date(this.deps.now()).toISOString() }
      await this.write({ seq: f.seq + 1, active })
      await this.deps.appendEvent({ actor, kind: 'merge_batch', ref: id, text: `开始批量合并 ${id}：${ids.join('、')}` })
      return `已开始批量合并 ${id}：${ids.join('、')}。按顺序逐个合并（each 检查逐个跑、失败逐个打回），全部处理完后在主工作分支顶端跑一次批量检查，再 merge_batch(action="end")`
    })
  }

  /** 进行中批次的说明（reviewer 恢复工作时用）。 */
  async status(): Promise<string> {
    const a = (await this.read()).active
    if (!a) return '没有进行中的批量合并'
    const lines: string[] = []
    for (const id of a.taskIds) {
      const st = await this.deps.board.getTask(id).then(
        (t) => t.status,
        () => '不存在'
      )
      lines.push(`- ${id}：${st}`)
    }
    return `进行中的批量合并 ${a.id}（开始于 ${a.startedAt}，已 ${minutesBetween(a.startedAt, this.deps.now())} 分钟）：\n${lines.join('\n')}\n仍是 review 的任务继续逐个处理；全部处理完后跑批量检查并 merge_batch(action="end")`
  }

  /**
   * 结束批次：写时间线；result=failed 时，新出现的失败用例建 P0 修复任务（level 2），已知失败的只在对应修复任务里追加进展。
   * 返回给 reviewer 的说明。
   */
  end(input: BatchEndInput, actor: string): Promise<string> {
    return this.serial(async () => {
      const f = await this.read()
      const a = f.active
      if (!a) throw new Error('没有进行中的批量合并（merge_batch(action="status") 可确认）')
      const failed = normalizeTests(input.failedTests)
      if (input.result === 'failed' && failed.length === 0) throw new Error('result=failed 时必须用 failedTests 列出失败的用例名')
      const tasks = await this.deps.board.listTasks()
      const byId = new Map(tasks.map((t) => [t.id, t]))
      const merged = a.taskIds.filter((id) => byId.get(id)?.status === 'merged' || byId.get(id)?.status === 'released')
      const rejected = a.taskIds.filter((id) => byId.get(id)?.status === 'rejected')
      const pending = a.taskIds.filter((id) => byId.get(id)?.status === 'review')
      const minutes = minutesBetween(a.startedAt, this.deps.now())

      let checkText: string
      let reply: string
      if (input.result === 'failed') {
        const known = new Map<string, string>()
        for (const t of openFixTasks(tasks)) for (const name of (t.batchFix as BatchFixInfo).failedTests) if (!known.has(name)) known.set(name, t.id)
        const fresh = failed.filter((x) => !known.has(x))
        const old = failed.filter((x) => known.has(x))
        // 已知失败：在对应修复任务里追加一条进展（按任务归并）
        const oldByTask = new Map<string, string[]>()
        for (const x of old) oldByTask.set(known.get(x) as string, [...(oldByTask.get(known.get(x) as string) ?? []), x])
        for (const [tid, names] of oldByTask) {
          await this.deps.board.updateTask(tid, this.deps.appActor, { note: `批量合并 ${a.id}（${a.taskIds.join('、')}）后仍失败：${names.join('；')}` }).catch((e: unknown) => this.deps.log?.(`[批量合并] 追加 ${tid} 进展失败：${e instanceof Error ? e.message : String(e)}`))
        }
        let fixId: string | undefined
        if (fresh.length > 0) {
          const fix = await this.deps.board.createTask({
            title: fixTitle(a.id, fresh),
            body: fixBody({ batch: a, merged, fresh, known: old.map((x) => `${x}（${known.get(x)}）`), input, commands: this.deps.batchCommands() }),
            priority: 'P0',
            createdBy: this.deps.appActor,
            level: 2,
            batchFix: { batch: a.id, failedTests: fresh }
          })
          fixId = fix.id
        }
        checkText = `批量检查失败：${fresh.length > 0 ? `新失败 ${fresh.length} 个，已建修复任务 ${fixId}` : '没有新失败'}${old.length > 0 ? `；已知失败 ${old.length} 个（${[...oldByTask.keys()].join('、')}）` : ''}`
        reply = fresh.length > 0 ? `已建 P0 修复任务 ${fixId}（新失败：${fresh.join('；')}）；本批已合并的任务不打回。修复任务合并前 release.sh 会拒绝发布` : `失败的用例都已在未完成的修复任务里（${[...oldByTask.keys()].join('、')}），不重复建任务，已在这些任务里追加进展；本批视为没有新失败`
      } else if (input.result === 'passed') {
        checkText = '批量检查通过'
        reply = '已记录：批量检查通过'
      } else {
        checkText = '未跑批量检查（没有任务需要）'
        reply = '已记录：本批未跑批量检查'
      }
      const parts = [`已合并 ${merged.length > 0 ? merged.join('、') : '无'}`]
      if (rejected.length > 0) parts.push(`打回 ${rejected.join('、')}`)
      if (pending.length > 0) parts.push(`仍待合并 ${pending.join('、')}`)
      const text = `批量合并 ${a.id} 结束（${minutes} 分钟）：${parts.join('；')}；${checkText}${input.note?.trim() ? `。${input.note.trim()}` : ''}`
      await this.write({ seq: f.seq })
      await this.deps.appendEvent({ actor, kind: 'merge_batch', ref: a.id, text })
      await this.syncMarkerNow()
      return `${reply}。${pending.length > 0 ? `注意：${pending.join('、')} 仍是 review，请按逐个流程处理。` : ''}`
    })
  }

  /** 这个任务的变化是否可能影响发布拦截标记（是未完成的修复任务）。 */
  affects(taskId: string): boolean {
    return this.openIds.has(taskId)
  }

  /** 按看板上未完成的修复任务写 / 删发布拦截标记（幂等；启动时与修复任务状态变化时调用）。 */
  syncMarker(): Promise<void> {
    return this.serial(() => this.syncMarkerNow())
  }

  private async syncMarkerNow(): Promise<void> {
    try {
      const tasks = await this.deps.board.listTasks()
      this.openIds = new Set(openFixTasks(tasks).map((t) => t.id))
      const content = markerContent(tasks)
      if (content === this.lastMarker) return
      const common = await this.deps.gitCommonDir()
      if (!common) return
      const path = join(common, E2E_BROKEN_MARKER)
      if (content === undefined) {
        await unlink(path).catch(() => undefined)
        if (this.lastMarker) this.deps.log?.(`[批量合并] e2e 修复任务已全部结束，删除 ${E2E_BROKEN_MARKER}`)
      } else {
        await writeFileAtomic(path, content)
        this.deps.log?.(`[批量合并] 有未完成的 e2e 修复任务，写入 ${E2E_BROKEN_MARKER}（release.sh 将拒绝发布）`)
      }
      this.lastMarker = content
    } catch (e) {
      this.deps.log?.(`[批量合并] 同步 ${E2E_BROKEN_MARKER} 失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

function fixTitle(batch: string, fresh: readonly string[]): string {
  const first = fresh[0].length > 60 ? `${fresh[0].slice(0, 60)}…` : fresh[0]
  return `修复批量合并 ${batch} 后的 e2e 失败：${first}${fresh.length > 1 ? ` 等 ${fresh.length} 个用例` : ''}`
}

function fixBody(x: { batch: ActiveBatch; merged: readonly string[]; fresh: readonly string[]; known: readonly string[]; input: BatchEndInput; commands: readonly string[] }): string {
  const { batch, input } = x
  const out: string[] = []
  out.push('## 背景')
  out.push(
    `批量合并 ${batch.id}（${batch.taskIds.join('、')}）逐个合并进主工作分支后，在主工作分支顶端跑批量检查失败。按 D-89，本批任务已照常合并、不打回，由本任务修复。本任务合并前，\`release.sh\` 会因为 \`.git/${E2E_BROKEN_MARKER}\` 拒绝发布；后续批次里这些用例仍失败不会重复建任务。`
  )
  out.push('')
  out.push(`- 本批已合并：${x.merged.length > 0 ? x.merged.join('、') : '无'}`)
  const suspects = normalizeTests(input.suspects)
  out.push(`- 疑似元凶（命中批量检查触发规则的任务）：${suspects.length > 0 ? suspects.join('、') : '未提供'}`)
  out.push('')
  out.push('### 新失败的用例')
  for (const t of x.fresh) out.push(`- ${t}`)
  if (x.known.length > 0) {
    out.push('')
    out.push('### 同时失败的已知用例（已有修复任务，不在本任务范围）')
    for (const t of x.known) out.push(`- ${t}`)
  }
  const shots = normalizeTests(input.screenshots)
  if (shots.length > 0) {
    out.push('')
    out.push('### 截图')
    for (const s of shots) out.push(`- \`${s}\``)
  }
  if (input.output?.trim()) {
    out.push('')
    out.push('### 输出末尾')
    out.push('```')
    out.push(tail(input.output.trim(), FIX_OUTPUT_TAIL).replace(/```/g, "'''"))
    out.push('```')
  }
  if (input.note?.trim()) {
    out.push('')
    out.push(`reviewer 说明：${input.note.trim()}`)
  }
  out.push('')
  out.push('## 要做什么')
  out.push('在最新的主工作分支上复现失败，查清是哪个任务的改动引起的（先看疑似元凶的改动），修代码或修测试，使上面的用例重新通过。不要靠跳过 / 删除用例让它变绿；确属测试本身不稳定时在进展记录里写明依据。')
  out.push('')
  out.push('## 验收条件')
  out.push(`- ${x.commands.length > 0 ? x.commands.map((c) => `\`${c}\``).join('、') : '批量检查命令'} 通过，上面列出的用例全部通过`)
  out.push('- 本任务合并后 app 自动删除发布拦截标记，可以正常发布')
  return out.join('\n')
}
