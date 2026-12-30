import { mkdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { StressFixInfo, StressPendingInfo, Task } from '../../shared/types'
import { stressGate, stressMarkerContent } from '../../shared/stress'
import type { NewEvent } from '../store/eventLog'
import { writeFileAtomic } from '../store/atomicFile'

/**
 * 压力段（D-89 / TK-438）：reviewer 合并时只跑轻量段；标记了 stressCheck 的任务合并后进入「待跑压力段」（任务上的 `stressPending`），
 * 没有待合并的请求时 app 通知 reviewer 在主工作分支顶端补跑压力段（`stress_run`）：
 * - 通过：清掉这次覆盖的待跑项；
 * - 失败：同样清掉覆盖项（问题由修复任务跟踪），新出现的失败用例自动建 P0 修复任务（标记 stressCheck，合并后再跑一次验证）；
 *   已在未完成修复任务里的用例算「已知失败」，只追加进展、不重复建；
 * - 待跑项或未完成的修复任务存在时，在 git common dir 写 `flagship-stress-pending`，release.sh 据此拒绝发布；阶段完成检测也会等它清零。
 *
 * app 只做记录与通知，不碰 git 工作区。正在跑的那一次持久化在项目数据目录 `stress-run.json`（左栏「压力段：覆盖 TK-a +N」、巡检、reviewer 重启后续上）。
 */

export const STRESS_RUN_FILE = 'stress-run.json'
export const STRESS_MARKER = 'flagship-stress-pending'
/** 同一批待跑项通知后 reviewer 一直没开始跑：隔这么久再提醒一次 */
export const STRESS_RENOTIFY_MS = 30 * 60_000
/** 修复任务正文里保留的输出末尾字符数 */
export const FIX_OUTPUT_TAIL = 4000

export interface StressRun {
  /** 第几次压力段 */
  n: number
  /** 覆盖的待跑任务 */
  covered: string[]
  /** 开始时主工作分支的提交 */
  head?: string
  /** ISO */
  startedAt: string
}

interface RunFile {
  seq: number
  running?: StressRun
}

export interface StressFinishInput {
  passed: boolean
  /** 失败时必填：失败的用例名 */
  failedTests?: string[]
  /** 失败命令的输出末尾 */
  output?: string
  /** 失败截图路径 */
  screenshots?: string[]
  /** 补充说明（失败的命令、耗时等） */
  note?: string
}

export interface StressDeps {
  /** 项目数据目录 */
  dir: string
  board: {
    getTask: (id: string) => Promise<Task>
    listTasks: () => Promise<Task[]>
    createTask: (input: { title: string; body: string; priority: 'P0'; createdBy: string; level: 2; stressCheck: true; stressFix: StressFixInfo }) => Promise<Task>
    updateTask: (id: string, actor: string, patch: { note?: string; stressPending?: StressPendingInfo | null }) => Promise<Task>
  }
  appendEvent: (e: NewEvent) => Promise<unknown>
  /** app 事件的 actor（修复任务的创建者、待跑清单的维护者） */
  appActor: string
  now: () => number
  /** 仓库的 git common dir（绝对路径）；拿不到返回 undefined（此时不写标记） */
  gitCommonDir: () => Promise<string | undefined>
  /** 主工作分支当前提交；拿不到返回 undefined */
  mainHead: () => Promise<string | undefined>
  /** 项目设置里压力段的命令；空 = 没有声明压力段 */
  stressCommands: () => readonly string[]
  /** 通知 reviewer（休眠先唤醒；同一 key 只投递一次） */
  notifyReviewer: (key: string, text: string) => void
  /** 资源锁（TK-492）：本机计算资源不处于共享状态时的说明；共享返回 undefined。不共享时不通知补跑、不允许开始，回到共享后补跑 */
  resourceBusy?: () => string | undefined
  /** 打开「app 自动合并」时由 app 自己补跑：有待跑项时回调，不再通知 reviewer */
  app?: { active: () => boolean; onPending: () => void }
  log?: (m: string) => void
}

const minutesBetween = (fromIso: string, to: number): number => Math.max(0, Math.round((to - Date.parse(fromIso)) / 60_000))
const tail = (s: string, n: number): string => (s.length > n ? `…${s.slice(s.length - n)}` : s)
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 规整用例名 / 路径：压缩空白、去空、去重保序。 */
export function normalizeList(list: readonly string[] | undefined): string[] {
  const out: string[] = []
  for (const x of list ?? []) {
    const s = x.replace(/\s+/g, ' ').trim()
    if (s !== '' && !out.includes(s)) out.push(s)
  }
  return out
}

/** 空闲补跑通知的正文。 */
export const stressNoticeMessage = (ids: readonly string[]): string =>
  `[flagship-event] 没有待合并的请求，压力段待跑：${ids.join('、')}。请在主工作分支顶端补跑压力段：stress_run(action="start") → 按顺序跑压力段命令 → stress_run(action="finish", passed, …)（中途又有合并请求时先处理合并，之后再跑）`

export class StressService {
  private chain: Promise<unknown> = Promise.resolve()
  private lastMarker: string | null | undefined = null
  /** 上次同步时待跑 / 修复中的任务：只有它们的变化才需要重新同步标记 */
  private tracked = new Set<string>()
  /** 上次通知的待跑项与时间：同一批只通知一次，超过 STRESS_RENOTIFY_MS 仍没开始再提醒 */
  private lastNotice: { key: string; at: number } | undefined

  constructor(private readonly deps: StressDeps) {}

  private get file(): string {
    return join(this.deps.dir, STRESS_RUN_FILE)
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn)
    this.chain = next.catch(() => undefined)
    return next
  }

  private async read(): Promise<RunFile> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<RunFile>
      const seq = typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : 0
      const r = raw.running
      const running =
        r && typeof r.n === 'number' && Array.isArray(r.covered) && typeof r.startedAt === 'string'
          ? { n: r.n, covered: r.covered.filter((x): x is string => typeof x === 'string'), ...(typeof r.head === 'string' ? { head: r.head } : {}), startedAt: r.startedAt }
          : undefined
      return { seq, ...(running ? { running } : {}) }
    } catch {
      return { seq: 0 }
    }
  }

  private async write(f: RunFile): Promise<void> {
    await mkdir(this.deps.dir, { recursive: true })
    await writeFileAtomic(this.file, `${JSON.stringify(f, null, 2)}\n`)
  }

  /** 正在跑的压力段（巡检与左栏用）。 */
  async running(): Promise<{ taskIds: string[]; startedAt: number } | undefined> {
    const r = (await this.read()).running
    return r ? { taskIds: r.covered, startedAt: Date.parse(r.startedAt) } : undefined
  }

  /** 这个任务的变化是否可能影响发布拦截标记（待跑或修复中）。 */
  affects(taskId: string): boolean {
    return this.tracked.has(taskId)
  }

  /**
   * 任务合并后（merge_result merged=true）：标记了 stressCheck 且项目声明了压力段时进入待跑清单，然后同步标记并视情况通知 reviewer。
   * 没声明压力段的项目不记（否则清单永远清不掉）。
   */
  onMerged(taskId: string): Promise<void> {
    return this.serial(async () => {
      const t = await this.deps.board.getTask(taskId).catch(() => undefined)
      if (!t || t.status !== 'merged' || !t.stressCheck || t.stressPending) return
      // 子任务还不在主工作分支里，父任务的压力段在验收时跑过了：都不进清单，也就不会拦截发布
      if (t.parentId !== undefined || t.main) return
      if (this.deps.stressCommands().length === 0) {
        this.deps.log?.(`[压力段] ${taskId} 标记了需要压力段，但项目没有声明压力段命令，不进入待跑清单`)
        return
      }
      await this.deps.board.updateTask(taskId, this.deps.appActor, {
        stressPending: { ...(t.mergeCommit ? { commit: t.mergeCommit } : {}), at: new Date(this.deps.now()).toISOString() },
        note: `已合并，进入待跑压力段清单（${this.deps.app?.active() ? '没有合并排队时由 app 补跑' : 'reviewer 空闲时补跑'}）`
      })
      await this.syncMarkerNow()
      await this.notifyNow()
    })
  }

  /** 没有待合并请求、没有正在跑的压力段、待跑清单不为空时通知 reviewer（同一批待跑项只通知一次）。 */
  maybeNotify(): Promise<void> {
    return this.serial(() => this.notifyNow())
  }

  private async notifyNow(): Promise<void> {
    if (this.deps.stressCommands().length === 0) return
    if (this.deps.app?.active()) return this.deps.app.onPending()
    const tasks = await this.deps.board.listTasks()
    const { pending } = stressGate(tasks)
    if (pending.length === 0) return
    if (tasks.some((t) => t.status === 'review')) return // 先合并，压力段之后再跑
    if ((await this.read()).running) return
    const busy = this.deps.resourceBusy?.()
    if (busy) {
      this.deps.log?.(`[压力段] ${busy}，本次跳过补跑通知（资源回到共享后补跑）`)
      return
    }
    const ids = pending.map((t) => t.id)
    const key = `stress:${ids.join(',')}`
    const now = this.deps.now()
    if (this.lastNotice?.key === key && now - this.lastNotice.at < STRESS_RENOTIFY_MS) return
    this.lastNotice = { key, at: now }
    this.deps.notifyReviewer(`${key}:${now}`, stressNoticeMessage(ids))
  }

  /** 开始一次压力段：覆盖当前全部待跑项；已有正在跑的（reviewer 重启）就重新开始并覆盖最新清单。 */
  start(actor: string): Promise<string> {
    return this.serial(async () => {
      const commands = this.deps.stressCommands()
      if (commands.length === 0) throw new Error('本项目没有声明压力段命令（项目设置 → 合并检查 → 压力段）')
      const { pending } = stressGate(await this.deps.board.listTasks())
      if (pending.length === 0) throw new Error('待跑压力段清单为空，不需要跑')
      const busy = this.deps.resourceBusy?.()
      if (busy) throw new Error(`${busy}：压力段要等资源回到共享状态后再跑（app 会再通知）`)
      const f = await this.read()
      const n = f.running?.n ?? f.seq + 1
      const head = await this.deps.mainHead().catch(() => undefined)
      const running: StressRun = { n, covered: pending.map((t) => t.id), ...(head ? { head } : {}), startedAt: new Date(this.deps.now()).toISOString() }
      await this.write({ seq: Math.max(f.seq, n), running })
      await this.deps.appendEvent({ actor, kind: 'stress_check', text: `${f.running ? '重新开始' : '开始'}压力段 #${n}：覆盖 ${running.covered.join('、')}${head ? `（${head.slice(0, 7)}）` : ''}` })
      return [
        `已开始压力段 #${n}，覆盖 ${running.covered.join('、')}。在你自己的 worktree 里切到主工作分支最新提交（git switch --detach <主工作分支>，工作区干净；不占用主工作目录）后按顺序执行：`,
        '',
        ...commands.map((c) => `    ${c}`),
        '',
        '全部通过：stress_run(action="finish", passed=true)；失败：stress_run(action="finish", passed=false, failedTests=[失败用例名], output=<输出末尾>, screenshots=[截图路径], note=<失败的命令>)。失败不打回、不回滚，修复任务由 app 建。'
      ].join('\n')
    })
  }

  /** 有没有待跑项（项目声明了压力段时）。 */
  async hasPending(): Promise<boolean> {
    return this.deps.stressCommands().length > 0 && stressGate(await this.deps.board.listTasks()).pending.length > 0
  }

  /** 没跑完就停下：待跑清单不变，之后重新跑。没有正在跑的返回 false。 */
  abandon(actor: string, why: string): Promise<boolean> {
    return this.serial(async () => {
      const f = await this.read()
      if (!f.running) return false
      await this.write({ seq: Math.max(f.seq, f.running.n) })
      await this.deps.appendEvent({ actor, kind: 'stress_check', text: `压力段 #${f.running.n} 停下（${why}），之后重新跑` })
      return true
    })
  }

  /** 正在跑的压力段与待跑清单（reviewer 恢复工作时用）。 */
  async status(): Promise<string> {
    const r = (await this.read()).running
    const g = stressGate(await this.deps.board.listTasks())
    const lines = [
      r ? `正在跑压力段 #${r.n}（开始于 ${r.startedAt}，已 ${minutesBetween(r.startedAt, this.deps.now())} 分钟），覆盖 ${r.covered.join('、')}：重新跑一遍（stress_run(action="start") 会重新开始），完成后 finish` : '没有正在跑的压力段',
      `待跑：${g.pending.length > 0 ? g.pending.map((t) => t.id).join('、') : '无'}`,
      `修复中：${g.fixes.length > 0 ? g.fixes.map((t) => t.id).join('、') : '无'}`
    ]
    return lines.join('\n')
  }

  /** 结束这次压力段：清掉覆盖的待跑项；失败时为新失败建修复任务、已知失败追加进展；写时间线并同步标记。 */
  finish(input: StressFinishInput, actor: string): Promise<string> {
    return this.serial(async () => {
      const f = await this.read()
      const r = f.running
      if (!r) throw new Error('没有正在跑的压力段（先 stress_run(action="start")）')
      const failed = normalizeList(input.failedTests)
      if (!input.passed && failed.length === 0) throw new Error('passed=false 时必须用 failedTests 列出失败的用例名')
      const tasks = await this.deps.board.listTasks()
      const minutes = minutesBetween(r.startedAt, this.deps.now())
      let resultText: string
      let reply: string
      let fixId: string | undefined
      if (input.passed) {
        resultText = '通过'
        reply = `压力段 #${r.n} 通过，已清掉 ${r.covered.join('、')} 的待跑项`
      } else {
        const known = new Map<string, string>()
        for (const t of stressGate(tasks).fixes) for (const name of t.stressFix?.failedTests ?? []) if (!known.has(name)) known.set(name, t.id)
        const fresh = failed.filter((x) => !known.has(x))
        const old = failed.filter((x) => known.has(x))
        const oldByTask = new Map<string, string[]>()
        for (const x of old) {
          const id = known.get(x) as string
          oldByTask.set(id, [...(oldByTask.get(id) ?? []), x])
        }
        for (const [id, names] of oldByTask) {
          await this.deps.board.updateTask(id, this.deps.appActor, { note: `压力段 #${r.n}（覆盖 ${r.covered.join('、')}）仍失败：${names.join('；')}` }).catch((e: unknown) => this.deps.log?.(`[压力段] 追加 ${id} 进展失败：${errText(e)}`))
        }
        if (fresh.length > 0) {
          const fix = await this.deps.board.createTask({
            title: fixTitle(r.n, fresh),
            body: fixBody({ run: r, fresh, known: old.map((x) => `${x}（${known.get(x)}）`), input, commands: this.deps.stressCommands() }),
            priority: 'P0',
            createdBy: this.deps.appActor,
            level: 2,
            stressCheck: true,
            stressFix: { run: r.n, failedTests: fresh }
          })
          fixId = fix.id
        }
        const knownIds = [...oldByTask.keys()]
        resultText = `失败：${fresh.length > 0 ? `新失败 ${fresh.length} 个，已建修复任务 ${fixId}` : '没有新失败'}${old.length > 0 ? `；已知失败 ${old.length} 个（${knownIds.join('、')}）` : ''}`
        reply =
          fresh.length > 0
            ? `已建 P0 修复任务 ${fixId}（新失败：${fresh.join('；')}）；覆盖的任务不打回。修复任务合并并重跑压力段通过前，不许发布`
            : `失败的用例都已在未完成的修复任务里（${knownIds.join('、')}），不重复建任务，已在这些任务里追加进展`
      }
      for (const id of r.covered) {
        const t = tasks.find((x) => x.id === id)
        if (!t?.stressPending) continue
        await this.deps.board
          .updateTask(id, this.deps.appActor, { stressPending: null, note: `压力段 #${r.n} ${input.passed ? '通过' : `失败${fixId ? `（修复任务 ${fixId}）` : '（已知失败）'}`}，移出待跑清单` })
          .catch((e: unknown) => this.deps.log?.(`[压力段] 清除 ${id} 的待跑标记失败：${errText(e)}`))
      }
      await this.write({ seq: Math.max(f.seq, r.n) })
      await this.deps.appendEvent({ actor, kind: 'stress_check', ...(fixId ? { ref: fixId } : {}), text: `压力段 #${r.n} 结束（${minutes} 分钟）：覆盖 ${r.covered.join('、')}；${resultText}${input.note?.trim() ? `。${input.note.trim()}` : ''}` })
      await this.syncMarkerNow()
      await this.notifyNow() // 跑的期间又有任务进入清单：接着通知
      return reply
    })
  }

  /** 按看板写 / 删发布拦截标记（幂等；启动时与待跑 / 修复任务变化时调用）。 */
  syncMarker(): Promise<void> {
    return this.serial(() => this.syncMarkerNow())
  }

  private async syncMarkerNow(): Promise<void> {
    try {
      const g = stressGate(await this.deps.board.listTasks())
      this.tracked = new Set([...g.pending, ...g.fixes].map((t) => t.id))
      const content = stressMarkerContent(g)
      if (content === this.lastMarker) return
      const common = await this.deps.gitCommonDir()
      if (!common) return
      const path = join(common, STRESS_MARKER)
      if (content === undefined) {
        await unlink(path).catch(() => undefined)
        if (this.lastMarker) this.deps.log?.(`[压力段] 已清零，删除 ${STRESS_MARKER}`)
      } else {
        await writeFileAtomic(path, content)
        this.deps.log?.(`[压力段] 未清零，写入 ${STRESS_MARKER}（release.sh 将拒绝发布）`)
      }
      this.lastMarker = content
    } catch (e) {
      this.deps.log?.(`[压力段] 同步 ${STRESS_MARKER} 失败：${errText(e)}`)
    }
  }
}

function fixTitle(n: number, fresh: readonly string[]): string {
  const first = fresh[0].length > 60 ? `${fresh[0].slice(0, 60)}…` : fresh[0]
  return `修复压力段 #${n} 的失败：${first}${fresh.length > 1 ? ` 等 ${fresh.length} 个用例` : ''}`
}

function fixBody(x: { run: StressRun; fresh: readonly string[]; known: readonly string[]; input: StressFinishInput; commands: readonly string[] }): string {
  const { run, input } = x
  const out: string[] = ['## 背景']
  out.push(
    `压力段 #${run.n} 在主工作分支顶端${run.head ? `（${run.head.slice(0, 7)}）` : ''}补跑失败。按 D-89，覆盖的任务已经合并、不打回，由本任务修复。修复前不许发布（\`.git/${STRESS_MARKER}\`），阶段也不能完成；之后的压力段里这些用例仍失败不会重复建任务。`
  )
  out.push('')
  out.push(`- 这次覆盖的任务（疑似元凶在其中）：${run.covered.join('、')}`)
  out.push('')
  out.push('### 新失败的用例')
  for (const t of x.fresh) out.push(`- ${t}`)
  if (x.known.length > 0) {
    out.push('')
    out.push('### 同时失败的已知用例（已有修复任务，不在本任务范围）')
    for (const t of x.known) out.push(`- ${t}`)
  }
  const shots = normalizeList(input.screenshots)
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
    out.push(`说明：${input.note.trim()}`)
  }
  out.push('')
  out.push('## 要做什么')
  out.push('在最新的主工作分支上复现失败，查清是哪个任务的改动引起的（先看上面覆盖的任务），修代码或修测试，使上面的用例重新通过。不要靠跳过 / 删除用例让它变绿；确属测试本身不稳定时在进展记录里写明依据。')
  out.push('')
  out.push('## 验收条件')
  out.push(`- 压力段命令 ${x.commands.map((c) => `\`${c}\``).join('、')} 通过，上面列出的用例全部通过`)
  out.push('- 本任务标记了需要压力段：合并后会再补跑一次压力段，通过后发布与阶段门槛解除')
  return out.join('\n')
}
