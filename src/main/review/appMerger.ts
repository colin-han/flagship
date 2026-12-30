import { createHash } from 'node:crypto'
import { appendFile, mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isTaskClosed, linkedDiscussionIds, needsConfirm, type MainSyncProblem } from '@flagship/board-core'
import type { AppMergeCurrent, AppMergeLog, AppMergeView } from '../../shared/appMerge'
import { syncCheckCommands, tierOf, type MergeChecks } from '../../shared/mergeChecks'
import { truncateCheckOutput } from '../../shared/rejection'
import type { Rejection, Task } from '../../shared/types'
import type { GitResult } from '../artifacts/artifactGit'
import { dropReviewBranch, reviewBranchName, taskOfReviewBranch, worktreeBranches, type LandingDeps, type LandingResult } from '../git/reviewLanding'
import type { SetupResult } from '../git/worktreeSetup'
import { mergedText, recordMerged } from '../project/mergeRecord'
import type { PendingLanding } from '../project/mergeNotice'
import type { StressService } from '../project/stressRuns'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import type { BoardStore } from '../store/boardStore'
import type { EventLog } from '../store/eventLog'
import { collectEvidence } from './decisionEvidence'
import type { DecisionReviewer } from './decisionReview'
import type { Violation } from './decisionVerdict'
import { killProcessTree } from '../proc/killTree'
import { clearMarker, killLeftover, markProcess } from './leftoverProcess'
import { MERGE_HISTORY_FILE, RunProgress, addHistory, readHistory, stepKey, type StepHistory } from './mergeProgress'
import type { ParentDirs } from './parentDirs'
import { failedTestNames, stripAnsi } from './stressFailures'

/**
 * app 自动合并（docs/requirements/lead-slot.md §5）：打开开关后代替常驻 reviewer 会话，在合并目录（mergeDir.ts）里一次处理一个任务。
 *
 * 切临时分支 → 试合并 → 按改动文件选档执行检查 → 关联了讨论的做一次性审查 → 正常提交（提交钩子照跑）→ 快进。
 *
 * - 队列就是看板上待合并（review）的任务，按请求合并的先后；不另存一份。
 * - 任务分支有新提交、任务离开待合并、关联讨论里有用户的新回复：这次验证作废。集成分支前进：重新合并并验证。
 * - 子任务合入父任务的分支，不动主工作分支；派出子任务和验收前，在同一条队列里把主工作分支同步进父任务分支（docs/requirements/subtasks.md），互相不会覆盖。
 * - 压力段单独运行，也用合并目录：要用合并目录的都让它停下；同步主线在父任务目录（parentDirs.ts）里做，两者可以同时跑。
 * - `app-merge.json` 只记正在处理的这一个、正在跑的压力段和停下的任务。app 重启后没做完的重新验证；
 *   已经快进、没来得及记录的只补记录（依据是记下的提交已在集成分支里），不会重复合并。
 */

export const APP_MERGE_FILE = 'app-merge.json'
const PROC_FILE = 'app-merge-proc.json'
const STRESS_PROC_FILE = 'app-merge-stress-proc.json'
/** 每条检查命令（与提交钩子）的时长上限。 */
export const CHECK_TIMEOUT_SEC = 20 * 60
/** 压力段每条命令的时长上限：完整的端到端测试可能很久。 */
export const STRESS_TIMEOUT_SEC = 2 * 60 * 60
/** 审查没能完成时，隔这么久再试；用完就停下并通知用户。 */
export const REVIEW_RETRY_MS: readonly number[] = [30_000, 120_000]
/** 有任务在处理或排队时的检查间隔。 */
export const APP_MERGE_TICK_MS = 15_000
/** 压力段因环境问题没跑成，隔这么久再试。 */
const STRESS_RETRY_MS = 30 * 60_000
/** 同步主线出错（不是冲突也不是检查没过），隔这么久再试。 */
export const SYNC_RETRY_MS = 5 * 60_000
const OUTPUT_TAIL = 100_000
const LOG_TAIL = 200_000
const KEEP_LOGS = 20

interface RunState {
  kind: 'merge' | 'stress' | 'sync'
  taskId?: string
  reviewBranch?: string
  /** 验证通过、准备快进的提交 */
  commit?: string
  note?: string
  /** 合入哪个分支；不填 = 主工作分支 */
  target?: string
  /** 合入的只是子任务里解决主线冲突的那部分：任务接着做，不算合并 */
  fix?: true
  /** 在哪个目录里做的；旧版本没有记 */
  dir?: string
  /** dir 是父任务目录：做完停在 target 上 */
  own?: true
}

interface State {
  /** 正在做的合并或同步 */
  run?: RunState
  /** 正在跑的压力段；旧版本记在 run 里 */
  stress?: RunState
  held: Record<string, string>
  /** 父任务目录用不了、退回合并目录同步，已经告诉过用户的父任务 */
  fallbackTold?: string[]
}

export interface AppMergerDeps {
  /** 项目数据目录 */
  dir: string
  board: BoardStore
  events: EventLog
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  repo: () => { path: string; mainBranch: string }
  exists: (path: string) => Promise<boolean>
  /** 合并目录；create 时（没有别的在用）搬好或建好，否则只返回现在的位置，可能还不存在 */
  worktree: (create: boolean) => Promise<string>
  parents: ParentDirs
  mergeChecks: () => MergeChecks | undefined
  /** 执行一条命令，输出追加到 logFile；base = 合入的分支（不是主工作分支时） */
  exec: (o: { command: string; cwd: string; signal: AbortSignal; logFile: string; timeoutSec: number; onSpawn: (pid: number, token?: string) => void; base?: string }) => Promise<SetupResult>
  review: DecisionReviewer
  /** 快进；被锁挡住时登记等待，原因解除后自动重试（MergeDeferTracker.landOrDefer） */
  land: (taskId: string, landing: PendingLanding) => Promise<LandingResult>
  dropLanding: (taskId: string) => void
  /** 已经在等快进的任务（reviewer 停用前验证好的），不重复处理 */
  landings: () => readonly string[]
  stress: StressService
  /** 开关是否打开 */
  enabled: () => boolean
  /** 现在不能开始的原因（reviewer 还在收尾） */
  hold: () => string | undefined
  /** 本机计算资源被独占时的说明 */
  busy: () => string | undefined
  notifyArchitect: (key: string, text: string) => void
  notifyUser: (taskId: string | undefined, text: string) => Promise<void>
  onChange: () => void
  /** 给还没有分支的父任务取分支名 */
  mainBranchName: (t: Task) => Promise<string>
  /** 一次同步有了结果（成功、冲突或检查没过）：可以接着派单了 */
  onSynced: () => void
  /** 子任务解决的主线冲突已合入：让负责人接着做 */
  onFixLanded: (t: Task) => void
  appActor: string
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  log: (m: string) => void
}

/** 这次处理为什么中止。 */
type Stop = 'stop' | 'cancel' | 'left' | 'moved' | 'said' | 'yield' | 'busy' | 'off'

interface Current extends AppMergeCurrent {
  ctl: AbortController
  why?: Stop
  dir?: string
  logFile: string
  /** 处理前就有的未跟踪文件：之后多出来的由 app 清掉 */
  untracked?: Set<string>
  /** 正在验证的任务分支与它的提交 */
  source?: { branch: string; head: string }
  /** 合入哪个分支（不是主工作分支时） */
  target?: string
  /** 审查时用户原话的指纹 */
  said?: string
  /** 步骤计时与进度预估 */
  run: RunProgress
  /** 成功走完：这次的耗时记入历史 */
  ok?: true
}

class Aborted extends Error {}
/** 合并目录现在用不了：不是某个任务的问题，整个队列等它恢复。 */
class NotReady extends Error {}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const lines = (s: string): string[] => s.split('\0').filter((x) => x !== '')
const tail = (s: string, n: number): string => (s.length > n ? s.slice(-n) : s)

interface CommandResult {
  ok: boolean
  output: string
}

/** 直接或间接依赖 id、还没结束的任务数。 */
export function dependentCount(id: string, tasks: readonly Pick<Task, 'id' | 'status' | 'dependsOn'>[]): number {
  const found = new Set([id])
  for (const x of found) for (const t of tasks) if (t.dependsOn?.includes(x) && !isTaskClosed(t)) found.add(t.id)
  return found.size - 1
}

export class AppMerger {
  private started = false
  /** 正在做的合并或同步 */
  private cur: Current | undefined
  private stressCur: Current | undefined
  private stressing: Promise<void> | undefined
  /** 正在空闲时建父任务目录 */
  private building: AbortController | undefined
  /** 分支前进了、目录要跟上的父任务；还没有目录的趁空闲建 */
  private readonly follows = new Set<string>()
  private pumping: Promise<void> | undefined
  private again = false
  private timer: unknown
  private state: State = { held: {} }
  private queue: string[] = []
  private waiting: string | undefined
  /** 已经为合并目录用不了通知过用户 */
  private notReadyTold = false
  private stressRetryAt = 0
  /** 等着同步主线的父任务；只在内存里，重启后派单时会再请求 */
  private readonly syncs = new Set<string>()
  private readonly syncRetryAt = new Map<string, number>()
  private lastLog: { title: string; file: string } | undefined
  private n = 0

  constructor(private readonly d: AppMergerDeps) {}

  // ---------- 生命周期 ----------

  /** 接着上次：结束残余进程，补上没记录的合并，清理临时分支。会话启动前调用；没有遗留时什么也不做。 */
  async recover(): Promise<void> {
    if (this.started) return
    await this.stopped()
    this.state = await this.read()
    const { run, stress } = this.state
    // 上次用的目录：关掉开关、等手上的做完时退出的，和现在该用的不是同一个
    const dirOf = async (r: RunState | undefined): Promise<string | undefined> => r?.dir ?? this.d.worktree(false).catch(() => undefined)
    // 旧版本的压力段也登记在合并用的文件里
    for (const [file, r] of [[PROC_FILE, run ?? stress], [STRESS_PROC_FILE, stress]] as const) {
      const dir = await dirOf(r)
      if (dir !== undefined) await killLeftover(join(this.d.dir, file), dir)
    }
    for (const id of await this.d.parents.list()) this.follows.add(id)
    if (stress) {
      this.d.log('[app 合并] 上次没有做完：压力段')
      await this.d.stress.abandon(this.d.appActor, 'app 重启')
    }
    if (run) {
      this.d.log(`[app 合并] 上次没有做完：${run.taskId ?? ''}`)
      if (run.taskId !== undefined && run.commit !== undefined && run.kind === 'merge' && (await this.isMerged(run.commit, run.target))) await (run.fix ? this.recordFix(run.taskId) : this.ensureRecorded(run.taskId, run.commit, run.note))
    }
    for (const r of [run, stress]) {
      const dir = r && (await dirOf(r))
      if (r && dir !== undefined && (await this.d.exists(dir))) await this.cleanWorktree(dir, r)
    }
    if (run || stress) {
      await this.save((s) => {
        delete s.run
        delete s.stress
      })
    }
  }

  /** 开始处理队列（会话对账完成后调用）。 */
  start(): void {
    this.started = true
    this.kick()
  }

  /** 停下（项目关闭、app 退出）：结束正在执行的命令，状态留给下次 recover。 */
  stop(): void {
    this.started = false
    this.abort(this.cur, 'stop')
    this.abort(this.stressCur, 'stop')
    this.building?.abort()
    this.disarm()
  }

  /** stop 之后等正在收尾的 git 命令结束（重新打开项目前）。 */
  async stopped(): Promise<void> {
    while (this.pumping ?? this.stressing) await Promise.all([this.pumping, this.stressing])
  }

  get running(): boolean {
    return this.started
  }

  /** 正在做的：合并或同步在前，同时在跑的压力段在后。 */
  get active(): AppMergeCurrent[] {
    return [this.cur, this.stressCur].filter((c) => c !== undefined).map(({ kind, taskId, parentId, taskIds, step, command, startedAt, run }) => {
      const progress = run.snapshot()
      return { kind, step, startedAt, ...(taskId ? { taskId } : {}), ...(parentId ? { parentId } : {}), ...(taskIds ? { taskIds } : {}), ...(command ? { command } : {}), ...(progress ? { progress } : {}) }
    })
  }

  /** 正在合并、审查或跑压力段：项目不能算空闲。 */
  get working(): boolean {
    return this.cur !== undefined || this.pumping !== undefined || this.stressing !== undefined
  }

  /** 等手上的做完（关掉开关后，reviewer 启动前）。 */
  async drain(): Promise<void> {
    this.abort(this.stressCur, 'off')
    await this.stopped()
  }

  view(): AppMergeView {
    const [current, stress] = this.active
    return {
      enabled: this.d.enabled(),
      ...(current ? { current } : {}),
      ...(stress ? { stress } : {}),
      queue: this.queue.filter((id) => id !== current?.taskId),
      held: Object.entries(this.state.held).map(([taskId, reason]) => ({ taskId, reason })),
      ...(this.waiting !== undefined ? { waiting: this.waiting } : {})
    }
  }

  heldReason(taskId: string): string | undefined {
    return this.state.held[taskId]
  }

  /** stress：两边同时在跑时看压力段的输出 */
  async log(stress = false): Promise<AppMergeLog | undefined> {
    const cur = stress ? this.stressCur : (this.cur ?? this.stressCur)
    const l = cur ? { title: cur.taskId ?? '压力段', file: cur.logFile } : stress ? undefined : this.lastLog
    if (!l) return undefined
    const size = await stat(l.file).then((s) => s.size, () => 0)
    return { title: l.title, text: stripAnsi(await this.readFrom(l.file, Math.max(0, size - LOG_TAIL))), truncated: size > LOG_TAIL }
  }

  // ---------- 外部触发 ----------

  /** 有任务请求合并：停下过的重新排队；压力段给它让路。 */
  async requested(taskId: string): Promise<void> {
    if (this.state.held[taskId] !== undefined) await this.save((s) => void delete s.held[taskId])
    this.abort(this.stressCur, 'yield')
    if (await this.d.parents.ready(taskId)) this.follows.add(taskId) // 验收人可能直接在父任务分支上提交过
    this.kick()
  }

  /** 把主工作分支同步进父任务的分支（没有分支就建）；结果写在看板上，完成后回调 onSynced。 */
  requestSync(mainId: string): void {
    if (this.syncBlocked(mainId) || (this.cur?.kind === 'sync' && this.cur.taskId === mainId)) return
    this.syncs.add(mainId)
    this.kick()
  }

  /** 现在同步不了：别让 worker 空等。 */
  syncBlocked(mainId: string): boolean {
    return !this.d.enabled() || this.d.hold() !== undefined || this.d.busy() !== undefined || this.notReadyTold || (this.syncRetryAt.get(mainId) ?? 0) > this.d.now()
  }

  /** 用户取消当前合并：任务留在待合并，等手动重试。 */
  cancel(taskId: string): void {
    if (this.cur?.kind !== 'merge' || this.cur.taskId !== taskId) throw new Error(`${taskId} 没有在合并`)
    this.abort(this.cur, 'cancel')
  }

  /** 用户重试停下的任务。 */
  async retry(taskId: string): Promise<void> {
    if (this.state.held[taskId] === undefined) throw new Error(`${taskId} 没有停下，不需要重试`)
    await this.requested(taskId)
  }

  /** 本机计算资源要让出：压力段立即停下；force（宽限期已到）时合并也停下，之后重新验证。 */
  yieldResource(force: boolean): void {
    this.abort(this.stressCur, 'busy')
    if (!force) return
    this.abort(this.cur, 'busy')
    this.building?.abort()
  }

  /** 看看有没有要做的（幂等）。 */
  kick(): void {
    if (!this.started) return
    if (this.pumping) {
      this.again = true
      return
    }
    this.pumping = this.pump()
      .catch((e: unknown) => this.d.log(`[app 合并] 处理队列出错：${errText(e)}`))
      .finally(() => {
        this.pumping = undefined
        this.changed()
        this.arm()
      })
  }

  private async pump(): Promise<void> {
    do {
      this.again = false
      while (await this.next());
    } while (this.again && this.started)
  }

  /** 队列不空或正在处理时定期检查：作废条件、等待的原因是否解除。 */
  private arm(): void {
    if (!this.started || this.timer !== undefined) return
    if (!this.cur && !this.stressCur && this.queue.length === 0 && this.syncs.size === 0 && this.waiting === undefined && !this.d.parents.retrying) return
    this.timer = this.d.setTimer(() => {
      this.timer = undefined
      void this.tick().finally(() => this.arm())
    }, APP_MERGE_TICK_MS)
  }

  private disarm(): void {
    if (this.timer !== undefined) this.d.clearTimer(this.timer)
    this.timer = undefined
  }

  private async tick(): Promise<void> {
    const cur = this.cur
    if (cur) await this.validate(cur).catch(() => undefined)
    if (this.cur) await this.refreshQueue().catch(() => undefined)
    else this.kick()
    this.changed()
  }

  /** 看板变化时立即检查当前任务是否还有效。 */
  async taskChanged(taskId: string): Promise<void> {
    if (this.cur?.taskId === taskId) await this.validate(this.cur).catch(() => undefined)
    else if (this.state.held[taskId] !== undefined || (await this.d.parents.list()).includes(taskId)) this.kick()
  }

  private changed(): void {
    this.d.onChange()
  }

  private abort(cur: Current | undefined, why: Stop): void {
    if (!cur || cur.why !== undefined) return
    cur.why = why
    cur.ctl.abort()
  }

  /** 合并目录要让出来：停下压力段并等它收尾。 */
  private async stopStress(): Promise<void> {
    while (this.stressing) {
      this.abort(this.stressCur, 'yield')
      await this.stressing
    }
  }

  // ---------- 状态 ----------

  private get file(): string {
    return join(this.d.dir, APP_MERGE_FILE)
  }

  private get historyFile(): string {
    return join(this.d.dir, MERGE_HISTORY_FILE)
  }

  private procFile(cur: Current): string {
    return join(this.d.dir, cur.kind === 'stress' ? STRESS_PROC_FILE : PROC_FILE)
  }

  private get logDir(): string {
    return join(this.d.dir, 'logs', 'app-merge')
  }

  private async read(): Promise<State> {
    try {
      const s = JSON.parse(await readFile(this.file, 'utf8')) as Partial<State>
      const stress = s.stress ?? (s.run?.kind === 'stress' ? s.run : undefined)
      return { ...(s.run && s.run.kind !== 'stress' ? { run: s.run } : {}), ...(stress ? { stress } : {}), held: s.held ?? {}, ...(s.fallbackTold ? { fallbackTold: s.fallbackTold } : {}) }
    } catch {
      return { held: {} }
    }
  }

  private async save(fn: (s: State) => void): Promise<void> {
    fn(this.state)
    await withLock(`${this.file}.lock`, () => writeFileAtomic(this.file, JSON.stringify(this.state, null, 2)))
  }

  /** 待合并的任务：等着它的任务多的在前，一样多按最近一次请求合并的先后（D-160）。 */
  private async refreshQueue(): Promise<void> {
    const tasks = await this.d.board.listTasks()
    const review = tasks.filter((t) => t.status === 'review' && !needsConfirm(t)).map((t) => t.id)
    const gone = Object.keys(this.state.held).filter((id) => !review.includes(id))
    if (gone.length > 0) await this.save((s) => gone.forEach((id) => delete s.held[id]))
    const landing = new Set(this.d.landings())
    const at = new Map<string, number>()
    for (const e of await this.d.events.list()) if (e.kind === 'merge_requested' && e.ref) at.set(e.ref, e.seq)
    this.queue = review.filter((id) => this.state.held[id] === undefined && (!landing.has(id) || id === this.cur?.taskId)).sort((a, b) => dependentCount(b, tasks) - dependentCount(a, tasks) || (at.get(a) ?? 0) - (at.get(b) ?? 0))
  }

  // ---------- 队列 ----------

  /** 处理一项；没有可做的返回 false。 */
  private async next(): Promise<boolean> {
    if (!this.started) return false
    await this.tendParents()
    if (!this.d.enabled()) {
      this.queue = []
      this.syncs.clear()
      this.follows.clear()
      this.waiting = undefined
      return false
    }
    await this.refreshQueue()
    const stress = !this.stressing && this.d.now() >= this.stressRetryAt && (await this.d.stress.hasPending())
    const blocked = this.d.hold() ?? this.d.busy()
    this.waiting = this.queue.length > 0 || this.syncs.size > 0 || stress ? blocked : undefined
    if (blocked !== undefined) return false
    const history = await readHistory(this.historyFile)
    if (!this.started) return false
    const [first] = this.queue
    const [sync] = this.syncs
    // 同步很快，而且有 worker 在等
    if (sync !== undefined) return this.process('sync', history, sync)
    if (first !== undefined) return this.process('merge', history, first)
    const [parent] = this.follows
    if (parent !== undefined) return this.buildParentDir(parent)
    // 全部合并完才跑压力段（D-159）
    if (stress) this.startStress(history)
    return false
  }

  /** 压力段不占队列：跑的时候还能同步主线。 */
  private startStress(history: StepHistory): void {
    this.stressing = this.process('stress', history)
      .catch((e: unknown) => {
        this.d.log(`[app 合并] 压力段出错：${errText(e)}`)
        return false
      })
      .then((ready) => {
        this.stressing = undefined
        this.changed()
        if (ready) this.kick()
        else this.arm()
      })
  }

  /** 父任务目录跟上分支；父任务结束了就删。出错只记日志，不影响队列。 */
  private async tendParents(): Promise<void> {
    for (const id of await this.d.parents.list()) {
      try {
        const t = await this.d.board.getTask(id).catch(() => undefined)
        if (!t?.main || isTaskClosed(t)) {
          this.follows.delete(id)
          await this.d.parents.remove(id, t?.branch, this.d.repo().mainBranch)
        } else if (this.follows.has(id) && t.branch !== undefined && (await this.d.parents.ready(id))) {
          this.follows.delete(id)
          await this.d.parents.follow(id, t.branch)
        }
      } catch (e) {
        this.d.log(`[父任务目录] 处理 ${id} 出错：${errText(e)}`)
      }
    }
  }

  /** 没有别的要做时建好父任务目录，下次同步就不用等装依赖。没建成就等用到时再试。 */
  private async buildParentDir(id: string): Promise<boolean> {
    this.follows.delete(id)
    const ctl = (this.building = new AbortController())
    try {
      const t = await this.d.board.getTask(id)
      if (t.main && t.branch !== undefined && !isTaskClosed(t)) await this.d.parents.prepare(id, t.branch, ctl.signal)
    } catch (e) {
      this.d.log(`[父任务目录] 没能建好 ${id} 的目录：${errText(e)}`)
    } finally {
      this.building = undefined
    }
    return this.started
  }

  private async process(kind: AppMergeCurrent['kind'], history: StepHistory, taskId?: string): Promise<boolean> {
    const at = this.d.now()
    const cur: Current = { kind, ...(taskId ? { taskId } : {}), step: '准备', startedAt: at, ctl: new AbortController(), logFile: join(this.logDir, `${taskId ?? 'stress'}-${at}-${++this.n}.log`), run: new RunProgress(history, this.d.now) }
    if (kind === 'stress') this.stressCur = cur
    else this.cur = cur
    if (kind === 'sync' && taskId !== undefined) this.syncs.delete(taskId)
    this.changed()
    this.arm()
    let ready = true
    try {
      await this.prepareLog(cur)
      if (taskId === undefined) await this.runStress(cur, await this.mergeDir(cur))
      else if (kind === 'sync') await this.syncMain(cur, taskId)
      else await this.merge(cur, taskId, await this.mergeDir(cur))
    } catch (e) {
      ready = await this.failed(cur, e)
    } finally {
      if (cur.why !== 'stop') await this.finish(cur)
      if (cur.ok) await withLock(`${this.historyFile}.lock`, () => addHistory(this.historyFile, cur.run.samples())).catch((e: unknown) => this.d.log(`[app 合并] 记录耗时失败：${errText(e)}`))
      if (cur.ok && cur.parentId !== undefined) this.follows.add(cur.parentId)
      this.lastLog = { title: taskId ?? '压力段', file: cur.logFile }
      if (kind === 'stress') this.stressCur = undefined
      else this.cur = undefined
      this.changed()
      if (kind === 'sync') this.d.onSynced()
    }
    return ready && this.started
  }

  /** 占用合并目录：先让压力段停下，再确认目录可用。 */
  private async mergeDir(cur: Current): Promise<string> {
    if (cur.kind !== 'stress') await this.stopStress()
    this.alive(cur)
    const dir = await this.d.worktree(true).catch((e: unknown) => {
      throw new NotReady(`合并目录不能用：${errText(e)}`)
    })
    await this.prepareWorktree(dir)
    await this.enter(cur, dir)
    this.notReadyTold = false
    return dir
  }

  private async enter(cur: Current, dir: string): Promise<void> {
    cur.dir = dir
    cur.untracked = new Set(await this.untracked(dir))
  }

  /** 出错或中止：返回是否可以接着处理队列。 */
  private async failed(cur: Current, e: unknown): Promise<boolean> {
    const id = cur.taskId
    if (cur.why !== undefined) {
      if (cur.why === 'cancel' && cur.kind === 'merge' && id !== undefined) await this.holdTask(id, '你取消了合并')
      this.d.log(`[app 合并] ${id ?? '压力段'} 停下：${cur.why}`)
      return true
    }
    const msg = errText(e)
    this.d.log(`[app 合并] ${id ?? '压力段'} 出错：${msg}`)
    if (e instanceof NotReady) {
      this.waiting = msg
      if (!this.notReadyTold) await this.d.notifyUser(undefined, `app 自动合并停下了：${msg}。处理好后会自动继续。`)
      this.notReadyTold = true
      return false
    }
    if (id === undefined) {
      this.stressRetryAt = this.d.now() + STRESS_RETRY_MS
      this.d.notifyArchitect(`app-stress-error:${this.d.now()}`, `[flagship-event] 压力段没能跑起来：${msg}。app 半小时后再试`)
      return true
    }
    if (cur.kind === 'sync') {
      this.syncRetryAt.set(id, this.d.now() + SYNC_RETRY_MS)
      this.d.notifyArchitect(`app-sync-error:${id}:${this.d.now()}`, `[flagship-event] 没能把主工作分支同步进父任务 ${id} 的分支：${msg}。它的子任务暂时派不出去，app 每 ${SYNC_RETRY_MS / 60_000} 分钟再试一次`)
      return true
    }
    await this.holdTask(id, msg, true)
    return true
  }

  /** 任务留在待合并，等手动重试。 */
  private async holdTask(taskId: string, reason: string, tell = false): Promise<void> {
    await this.save((s) => void (s.held[taskId] = reason))
    await this.d.board.updateTask(taskId, this.d.appActor, { note: `合并停下：${reason}。任务仍在待合并，可以在左栏「合并」里重试` }).catch((e: unknown) => this.d.log(`[app 合并] 写入 ${taskId} 进展失败：${errText(e)}`))
    if (tell) await this.d.notifyUser(taskId, `${taskId} 没有合并成：${reason}。任务仍在待合并，处理好后在左栏「合并」里点「重试」。`)
  }

  /** 收尾：丢掉临时分支与这次执行留下的文件。 */
  private async finish(cur: Current): Promise<void> {
    const slot = cur.kind === 'stress' ? 'stress' : 'run'
    if (cur.kind === 'stress') await this.d.stress.abandon(this.d.appActor, STOP_TEXT[cur.why ?? 'stop']).catch(() => false)
    if (cur.taskId !== undefined) this.d.dropLanding(cur.taskId)
    try {
      if (cur.dir !== undefined) {
        const run = this.state[slot]
        if (run) await this.cleanWorktree(cur.dir, run)
        const before = cur.untracked
        if (before) for (const f of await this.untracked(cur.dir)) if (!before.has(f)) await unlink(join(cur.dir, f)).catch(() => undefined)
      }
    } catch (e) {
      this.d.log(`[app 合并] 清理 ${cur.dir ?? '合并目录'} 失败：${errText(e)}`)
    }
    if (this.state[slot]) await this.save((s) => void delete s[slot])
  }

  // ---------- git ----------

  private get landing(): LandingDeps {
    return { git: this.d.git, exists: this.d.exists, now: this.d.now }
  }

  private async out(cwd: string, args: readonly string[]): Promise<string> {
    const r = await this.d.git(cwd, args)
    if (r.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith('-') && !a.includes('=')) ?? ''} 失败：${r.stderr.trim() || r.stdout.trim()}`)
    return r.stdout.trim()
  }

  private async tip(branch: string): Promise<string | undefined> {
    const r = await this.d.git(this.d.repo().path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
    return r.code === 0 ? r.stdout.trim() : undefined
  }

  private async mainTip(): Promise<string> {
    const { mainBranch } = this.d.repo()
    const tip = await this.tip(mainBranch)
    if (tip === undefined) throw new Error(`集成分支 ${mainBranch} 不存在`)
    return tip
  }

  private async isMerged(commit: string, target?: string): Promise<boolean> {
    const { path, mainBranch } = this.d.repo()
    return (await this.d.git(path, ['merge-base', '--is-ancestor', commit, `refs/heads/${target ?? mainBranch}`])).code === 0
  }

  private untracked = async (dir: string): Promise<string[]> => lines((await this.d.git(dir, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout)
  private dirty = async (dir: string): Promise<string> => this.out(dir, ['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=no'])

  /** 合并目录必须干净。停在临时分支上的是上次合并的残留，可以丢掉；其他改动不知道是谁的，不动它。 */
  private async prepareWorktree(dir: string): Promise<void> {
    if (!(await this.d.exists(dir))) throw new NotReady(`合并目录 ${dir} 不存在`)
    const branch = (await this.out(dir, ['branch', '--show-current']).catch(() => '')) || undefined
    if (branch !== undefined && taskOfReviewBranch(branch) !== undefined) await this.cleanWorktree(dir, { kind: 'merge', reviewBranch: branch })
    const left = await this.dirty(dir)
    if (left !== '') throw new NotReady(`合并目录 ${dir} 有未提交的改动：${left.split('\n').slice(0, 5).join('、')}`)
  }

  /**
   * 丢掉这次处理留在目录里的东西，回到主工作分支（父任务目录是父任务分支）的最新提交。
   * 开始前确认过目录是干净的，所以已跟踪文件的改动都来自合并和检查命令；仍要核对停在自己的临时分支（或压力段的游离提交）上才丢。
   */
  private async cleanWorktree(dir: string, run: RunState): Promise<void> {
    const main = (run.own && run.target !== undefined ? await this.tip(run.target) : undefined) ?? (await this.mainTip())
    const at = await this.out(dir, ['branch', '--show-current'])
    if (at === (run.reviewBranch ?? '')) {
      // 提交途中被强制结束会留下索引锁；这个目录只有 app 在用，执行中的命令也已结束
      await unlink(await this.out(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index.lock'])).catch(() => undefined)
      const mergeHead = await this.out(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'])
      if (await this.d.exists(mergeHead)) await this.d.git(dir, ['merge', '--abort'])
      if ((await this.dirty(dir)) !== '') await this.out(dir, ['reset', '--hard', '--quiet', 'HEAD'])
      await this.out(dir, ['switch', '--quiet', '--detach', main])
    }
    if (run.reviewBranch !== undefined && (await this.tip(run.reviewBranch)) !== undefined) {
      const where = (await worktreeBranches(this.landing, this.d.repo().path)).find((w) => w.branch === run.reviewBranch)?.dir
      await dropReviewBranch(this.landing, this.d.repo().path, run.reviewBranch, main, where)
    }
  }

  // ---------- 合并一个任务 ----------

  /** 换一步；key 为空 = 这一步不计时、进度停住。 */
  private step(cur: Current, step: string, key: string | undefined, command?: string): void {
    this.alive(cur)
    cur.run.enter(key)
    cur.step = step
    if (command === undefined) delete cur.command
    else cur.command = command
    this.changed()
  }

  private alive(cur: Current): void {
    if (cur.ctl.signal.aborted) throw new Aborted(cur.why)
  }

  /** 验证还有没有效：任务仍待合并、任务分支没有新提交、关联讨论里没有用户的新回复。无效就中止。 */
  private async validate(cur: Current): Promise<boolean> {
    if (cur.kind === 'stress' || cur.taskId === undefined || cur.ctl.signal.aborted) return !cur.ctl.signal.aborted
    const t = await this.d.board.getTask(cur.taskId)
    // 快进后由暂缓跟踪记录合并，状态先变：不是别人把任务拿走了
    if (t.status === 'merged' && this.state.run?.commit !== undefined && t.mergeCommit === this.state.run.commit) return true
    if (cur.kind === 'sync' ? isTaskClosed(t) : t.status !== 'review') this.abort(cur, 'left')
    else if (cur.source && (t.branch !== cur.source.branch || (await this.tip(cur.source.branch)) !== cur.source.head)) this.abort(cur, 'moved')
    else if (cur.said !== undefined && (await this.saidOf(cur.taskId)) !== cur.said) this.abort(cur, 'said')
    return !cur.ctl.signal.aborted
  }

  private async check(cur: Current): Promise<void> {
    await this.validate(cur)
    this.alive(cur)
  }

  /** 用户在这个任务的关联讨论、留言里说过的话的指纹。 */
  private async saidOf(taskId: string): Promise<string> {
    const { statements } = await collectEvidence(this.d.board, taskId, async () => undefined)
    return createHash('sha256').update(JSON.stringify(statements.map((s) => s.text))).digest('hex')
  }

  /** 子任务合入父任务的分支；其余的合入主工作分支（返回 undefined）。 */
  private async targetOf(t: Task): Promise<string | undefined> {
    if (t.parentId === undefined) return undefined
    const { branch } = await this.d.board.getTask(t.parentId)
    if (branch === undefined || (await this.tip(branch)) === undefined) throw new Error(`父任务 ${t.parentId} 的分支${branch === undefined ? '还没有建' : ` ${branch} 不存在`}`)
    return branch
  }

  /** 在合并目录里试合并，不提交。返回冲突文件；没有冲突返回 undefined。 */
  private async tryMerge(dir: string, base: string, reviewBranch: string, what: string, message?: string): Promise<string[] | undefined> {
    await this.out(dir, ['switch', '--quiet', '-c', reviewBranch, base])
    const m = await this.d.git(dir, ['merge', '--no-ff', '--no-commit', ...(message !== undefined ? ['-m', message] : []), what])
    if (m.code === 0) return undefined
    const conflicts = lines((await this.d.git(dir, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout)
    if (conflicts.length === 0) throw new Error(`git merge 失败：${m.stderr.trim() || m.stdout.trim()}`)
    return conflicts
  }

  private stagedFiles = async (dir: string): Promise<string[]> => lines((await this.d.git(dir, ['diff', '--cached', '--name-only', '--no-renames', '-z'])).stdout)

  /** 检查命令有没有改动受版本管理的文件；改了返回说明。 */
  private async touched(dir: string, tree: string): Promise<string | undefined> {
    const changed = await this.out(dir, ['-c', 'core.quotePath=false', 'diff', '--name-only'])
    if (changed === '' && (await this.out(dir, ['write-tree'])) === tree) return undefined
    return `检查命令改动了受版本管理的文件，检查的内容和要合入的不一致：${changed.split('\n').slice(0, 10).join('、') || '暂存区'}`
  }

  private async merge(cur: Current, taskId: string, dir: string): Promise<void> {
    const t = await this.d.board.getTask(taskId)
    if (t.status !== 'review' || needsConfirm(t)) return
    const head = t.branch === undefined ? undefined : await this.tip(t.branch)
    if (t.branch === undefined || head === undefined) return this.reject(cur, t, { reason: 'other', note: t.branch === undefined ? '任务没有记录分支' : `任务分支 ${t.branch} 不存在` })
    cur.source = { branch: t.branch, head }
    const target = await this.targetOf(t)
    if (target !== undefined) {
      cur.target = target
      cur.parentId = t.parentId
    }
    const fix = t.syncFix !== undefined
    if (t.syncFix && !(await this.isMerged(t.syncFix.main, t.branch))) {
      return this.reject(cur, t, { reason: 'other', note: `还没有把主工作分支合进来：先在任务分支上 git merge ${this.d.repo().mainBranch} 并解决冲突，提交后再请求合并` })
    }
    const main = target === undefined ? await this.mainTip() : await this.out(this.d.repo().path, ['rev-parse', `refs/heads/${target}`])
    if (await this.isMerged(head, target)) return fix ? this.recordFix(taskId) : this.record(taskId, main, '分支无新提交，无需合并')

    const tryKey = stepKey('merge', '', '试合并')
    this.step(cur, fix ? '合入主线冲突的解决' : '试合并', tryKey)
    const reviewBranch = reviewBranchName(taskId, new Date(this.d.now()))
    const run: RunState = { kind: 'merge', taskId, reviewBranch, ...(target !== undefined ? { target } : {}), ...(fix ? { fix } : {}) }
    await this.save((s) => void (s.run = { ...run, dir }))
    const conflicts = await this.tryMerge(dir, main, reviewBranch, t.branch)
    if (conflicts) return this.reject(cur, t, { reason: 'conflict', conflicts })
    if ((await this.out(dir, ['rev-parse', 'MERGE_HEAD'])) !== head) this.abort(cur, 'moved')
    this.alive(cur)
    const tree = await this.out(dir, ['write-tree'])
    const files = await this.stagedFiles(dir)

    const { tier, commands } = fix ? { tier: 'sync', commands: syncCheckCommands(this.d.mergeChecks(), files) } : this.commandsFor(files)
    const withReview = !fix && linkedDiscussionIds(t).length > 0
    const keys = commands.map((c) => stepKey('merge', tier, c))
    const reviewKey = stepKey('merge', tier, '核对用户决定')
    const commitKey = stepKey('merge', tier, '提交')
    cur.run.setPlan([tryKey, ...keys, ...(withReview ? [reviewKey] : []), commitKey])
    const failure = await this.runChecks(cur, t.id, dir, commands, keys)
    if (failure) return this.reject(cur, t, failure)
    const touched = await this.touched(dir, tree)
    if (touched !== undefined) return this.reject(cur, t, { reason: 'checks_failed', note: touched })

    const opinions = withReview ? await this.reviewDecisions(cur, t, dir, main, tree, reviewKey) : []
    if (!opinions) return
    await this.check(cur)

    this.step(cur, '提交', commitKey)
    const c = await this.run(cur, dir, 'git commit --no-edit', CHECK_TIMEOUT_SEC)
    this.alive(cur)
    if (!c.ok) return this.reject(cur, t, { reason: 'other', note: '提交被钩子拦下', checkOutput: c.output })
    const commit = await this.out(dir, ['rev-parse', 'HEAD'])
    if ((await this.out(dir, ['rev-parse', 'HEAD^{tree}'])) !== tree) return this.reject(cur, t, { reason: 'other', note: '提交钩子改动了文件，提交的内容和检查过的不一致', checkOutput: c.output })
    const note = opinions.join('\n')
    await this.save((s) => void (s.run = { ...run, dir, commit, note }))
    await this.check(cur)
    await this.landCommit(cur, commit, note, () => (fix ? this.recordFix(taskId) : this.ensureRecorded(taskId, commit, note)))
  }

  // ---------- 父任务 ----------

  /** 把主工作分支同步进父任务的分支。没有新改动就跳过；有冲突或检查没过记在父任务上，派单时交给接手的 worker。 */
  private async syncMain(cur: Current, taskId: string): Promise<void> {
    const t = await this.d.board.getTask(taskId)
    if (!t.main || isTaskClosed(t)) return
    const main = await this.mainTip()
    const branch = t.branch ?? (await this.d.mainBranchName(t))
    // 先记分支名再建分支：中途被结束时，下次按记下的名字接着建
    if (t.branch === undefined) await this.d.board.editTask(taskId, this.d.appActor, `父任务分支：${branch}`, (x) => void (x.branch = branch))
    const head = await this.tip(branch)
    if (head === undefined) {
      if ((await this.d.board.listTasks()).some((x) => x.parentId === taskId && x.status === 'merged')) throw new Error(`分支 ${branch} 不存在，但已有子任务合入过`)
      await this.out(this.d.repo().path, ['branch', '--no-track', branch, main])
      this.follows.add(taskId)
      return
    }
    if (await this.isMerged(main, branch)) return this.syncProblem(taskId, undefined)
    cur.source = { branch, head }
    cur.target = branch
    // 父任务分支上还没有自己的提交：直接前进，主工作分支的内容已经检查过
    if (await this.isMerged(head)) {
      this.follows.add(taskId)
      return this.landCommit(cur, main, '', () => this.syncProblem(taskId, undefined))
    }

    const tryKey = stepKey('sync', '', '同步主工作分支')
    const { dir, own, files } = await this.openSync(cur, taskId, { branch, head, main, tryKey })
    if (files) return this.syncProblem(taskId, { main, files })
    const tree = await this.out(dir, ['write-tree'])
    const commands = syncCheckCommands(this.d.mergeChecks(), await this.stagedFiles(dir))
    const keys = commands.map((c) => stepKey('sync', 'sync', c))
    const commitKey = stepKey('sync', 'sync', '提交')
    cur.run.setPlan([tryKey, ...keys, commitKey])
    const failure = await this.runChecks(cur, taskId, dir, commands, keys)
    if (failure) return this.syncProblem(taskId, { main, output: failure.checkOutput ?? '' })
    const touched = await this.touched(dir, tree)
    if (touched !== undefined) return this.syncProblem(taskId, { main, output: touched })
    this.step(cur, '提交', commitKey)
    const c = await this.run(cur, dir, 'git commit --no-edit', CHECK_TIMEOUT_SEC)
    await this.check(cur)
    if (!c.ok) return this.syncProblem(taskId, { main, output: `提交被钩子拦下\n${c.output}` })
    const commit = await this.out(dir, ['rev-parse', 'HEAD'])
    await this.landCommit(cur, commit, '', () => this.syncProblem(taskId, undefined))
    if (cur.ok && own) {
      await this.d.parents.synced(taskId, commit)
      if (this.state.fallbackTold?.includes(taskId)) await this.save((s) => void (s.fallbackTold = s.fallbackTold?.filter((id) => id !== taskId)))
    }
  }

  /** 试着把主工作分支合进来（还没提交）。在父任务目录里做；它用不了就退回合并目录，压力段照常让路。 */
  private async openSync(cur: Current, taskId: string, o: { branch: string; head: string; main: string; tryKey: string }): Promise<{ dir: string; own: boolean; files: string[] | undefined }> {
    const attempt = async (dir: string, own: boolean): Promise<{ dir: string; own: boolean; files: string[] | undefined }> => {
      this.step(cur, '同步主工作分支', o.tryKey)
      const reviewBranch = reviewBranchName(taskId, new Date(this.d.now()))
      await this.save((s) => void (s.run = { kind: 'sync', taskId, reviewBranch, target: o.branch, dir, ...(own ? { own } : {}) }))
      const files = await this.tryMerge(dir, o.head, reviewBranch, o.main, `Merge branch '${this.d.repo().mainBranch}' into ${o.branch}`)
      return { dir, own, files }
    }
    let unusable: string
    try {
      this.step(cur, '准备父任务目录', undefined)
      const dir = await this.d.parents.prepare(taskId, o.branch, cur.ctl.signal)
      this.alive(cur)
      await this.enter(cur, dir)
      const r = await attempt(dir, true)
      if (!r.files) {
        await this.d.parents.refresh(taskId, dir, await this.stagedFiles(dir), cur.ctl.signal)
        this.alive(cur)
        await this.enter(cur, dir)
      }
      return r
    } catch (e) {
      this.alive(cur)
      unusable = errText(e)
      this.d.log(`[父任务目录] ${taskId} 这次改在合并目录里同步：${unusable}`)
      if (cur.dir !== undefined && this.state.run) await this.cleanWorktree(cur.dir, this.state.run)
      delete cur.dir
    }
    const fallback = await this.mergeDir(cur)
    await this.tellFallback(taskId, unusable)
    return attempt(fallback, false)
  }

  /** 合并目录被占用要让用户知道；同一个父任务连续失败只说一次。 */
  private async tellFallback(taskId: string, why: string): Promise<void> {
    if (this.state.fallbackTold?.includes(taskId)) return
    try {
      await this.d.notifyUser(taskId, `父任务 ${taskId} 的目录用不了（${why.slice(0, 300)}），这次改在合并目录里同步主工作分支，期间压力段会让路；不影响任务进行。同样的情况不再重复提醒。`)
      await this.save((s) => void (s.fallbackTold = [...(s.fallbackTold ?? []), taskId]))
    } catch (e) {
      this.d.log(`[app 合并] 告知 ${taskId} 退回合并目录失败：${errText(e)}`)
    }
  }

  /** 记下 / 清除父任务上的同步问题。 */
  private async syncProblem(taskId: string, p: Omit<MainSyncProblem, 'at'> | undefined): Promise<void> {
    const note = p && `主工作分支（${p.main.slice(0, 7)}）没能自动同步进父任务分支：${p.files ? `冲突 ${p.files.join('、')}` : '检查没过'}，交给下一个接手的 worker 解决`
    await this.d.board.editTask(taskId, this.d.appActor, note, (x) => {
      if (!x.main || (!p && !x.main.sync)) return false
      if (p) x.main.sync = { ...p, ...(p.output !== undefined ? { output: truncateCheckOutput(p.output) } : {}), at: new Date(this.d.now()).toISOString() }
      else delete x.main.sync
      return true
    })
  }

  /** 子任务解决的主线冲突已合入父任务分支：任务回到执行中，接着做自己的内容。 */
  private async recordFix(taskId: string): Promise<void> {
    const t = await this.d.board.getTask(taskId)
    if (!t.syncFix || t.status !== 'review') return
    if (t.parentId !== undefined) await this.syncProblem(t.parentId, undefined)
    this.d.onFixLanded(
      await this.d.board.editTask(taskId, this.d.appActor, `主工作分支已同步进父任务 ${t.parentId ?? ''} 的分支，继续做这个子任务`, (x) => {
        x.status = 'in_progress'
        delete x.syncFix
      })
    )
  }

  /** 按改动的文件选档。 */
  private commandsFor(files: readonly string[]): { tier: string; commands: readonly string[] } {
    const mc = this.d.mergeChecks()
    if (!mc || mc.commands.length === 0) throw new Error('项目没有设置合并检查')
    const tier = tierOf(mc, files)
    return { tier: tier?.name ?? '', commands: (tier ?? mc).commands }
  }

  /** 依次执行；没通过时返回打回的原因。 */
  private async runChecks(cur: Current, taskId: string, dir: string, commands: readonly string[], keys: readonly string[]): Promise<Omit<Rejection, 'at'> | undefined> {
    for (const [i, command] of commands.entries()) {
      const label = `检查 ${i + 1}/${commands.length}`
      const r = await this.runTwice(cur, dir, command, label, keys[i], CHECK_TIMEOUT_SEC)
      await this.check(cur)
      if (!r.ok) return { reason: 'checks_failed', note: `${command}（重跑一次仍失败）`, checkOutput: `$ ${command}\n${r.output}` }
      if (r.first === undefined) continue
      await this.d.board.updateTask(taskId, this.d.appActor, { note: `检查偶发失败，重跑后通过：${command}` })
      this.d.notifyArchitect(`app-merge-flaky:${taskId}:${this.d.now()}`, flakyMessage(taskId, command, r.first))
    }
    return undefined
  }

  /** 失败只重跑一次；first 是重跑后通过时第一次的失败输出。 */
  private async runTwice(cur: Current, dir: string, command: string, label: string, key: string, timeoutSec: number): Promise<CommandResult & { first?: string }> {
    this.step(cur, label, key, command)
    const a = await this.run(cur, dir, command, timeoutSec)
    this.alive(cur)
    if (a.ok) return a
    await this.check(cur)
    cur.run.fail()
    this.step(cur, `${label}（失败，重跑）`, key, command)
    const b = await this.run(cur, dir, command, timeoutSec)
    this.alive(cur)
    return b.ok ? { ...b, first: a.output } : b
  }

  /** 审查是否明确违背用户决定。返回意见；已打回返回 undefined；一直没能完成就抛错（任务停在待合并）。 */
  private async reviewDecisions(cur: Current, t: Task, dir: string, main: string, tree: string, key: string): Promise<string[] | undefined> {
    // 合并还没提交：用暂存内容造一个不属于任何分支的提交给审查用
    const head = await this.out(dir, ['commit-tree', tree, '-p', main, '-m', `review ${t.id}`])
    for (let i = 0; ; i++) {
      this.step(cur, i === 0 ? '核对用户决定' : `核对用户决定（第 ${i + 1} 次）`, key)
      cur.said = await this.saidOf(t.id)
      const r = await this.tracked(cur, (onSpawn) => this.d.review({ taskId: t.id, cwd: dir, base: main, head, onSpawn }, cur.ctl.signal))
      await this.check(cur)
      if (r.verdict === 'ok') return r.opinions
      if (r.verdict === 'violation') {
        await this.reject(cur, t, { reason: 'other', note: violationNote(r.violations, r.opinions) })
        return undefined
      }
      const delay = r.retryable ? REVIEW_RETRY_MS[i] : undefined
      if (delay === undefined) throw new Error(`核对用户决定没能完成（${r.reason}）`)
      await appendFile(cur.logFile, `核对用户决定没能完成：${r.reason}，${Math.round(delay / 1000)} 秒后重试\n`)
      cur.run.fail()
      this.step(cur, '核对没能完成，等待重试', undefined)
      await this.sleep(cur, delay)
    }
  }

  private sleep(cur: Current, ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const { signal } = cur.ctl
      const onAbort = (): void => {
        this.d.clearTimer(timer)
        reject(new Aborted(cur.why))
      }
      const timer = this.d.setTimer(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** 快进目标分支到 commit，成功后用 record 记录。 */
  private async landCommit(cur: Current, commit: string, note: string, record: () => Promise<void>): Promise<void> {
    const taskId = cur.taskId as string
    this.step(cur, '合入', undefined)
    const done = async (): Promise<void> => {
      cur.ok = true
      await record()
    }
    let settle: (r: 'landed' | 'dropped') => void = () => undefined
    const settled = new Promise<'landed' | 'dropped'>((resolve) => (settle = resolve))
    const onAbort = (): void => settle('dropped')
    cur.ctl.signal.addEventListener('abort', onAbort, { once: true })
    const own = cur.target !== undefined ? { target: cur.target, record, ...(cur.kind === 'sync' ? { sync: true } : {}) } : {}
    const r = await this.d.land(taskId, { commit, actor: this.d.appActor, ...(note !== '' ? { note } : {}), ...own, valid: () => this.validate(cur), onSettled: (x) => settle(x) })
    if (r.kind === 'landed') return done()
    if (r.kind === 'invalid') throw new Error(r.message)
    if (r.kind === 'stale') return this.d.log(`[app 合并] ${taskId}：${cur.target ?? '集成分支'} 已前进，重新合并并验证`)
    this.step(cur, `等待合入：${r.detail.split('\n')[0]}`, undefined)
    this.arm()
    await this.d.board.updateTask(taskId, this.d.appActor, { note: `验证通过，合入暂缓：${r.detail}（原因解除后自动合入）` })
    if ((await settled) === 'landed') return done()
    // 快进和中止同时发生时，以目标分支里有没有这个提交为准
    if (await this.isMerged(commit, cur.target)) return done()
    this.alive(cur)
  }

  // ---------- 结果 ----------

  private async record(taskId: string, mergeCommit: string, note: string): Promise<void> {
    await recordMerged({ board: this.d.board, events: this.d.events }, this.d.appActor, { taskId, mergeCommit, ...(note !== '' ? { note } : {}) })
  }

  /** 已经快进：没记录就补上记录，只缺合并事件就补事件。 */
  private async ensureRecorded(taskId: string, commit: string, note = ''): Promise<void> {
    const t = await this.d.board.getTask(taskId)
    if (t.status === 'review') return this.record(taskId, commit, note)
    if (t.status !== 'merged' || t.mergeCommit !== commit) return
    const last = (await this.d.events.list()).findLast((e) => e.ref === taskId && (e.kind === 'merge_requested' || e.kind === 'merge_result'))
    if (last?.kind !== 'merge_result') await this.d.events.append({ actor: this.d.appActor, kind: 'merge_result', ref: taskId, text: mergedText(t) })
  }

  private async reject(cur: Current, t: Task, r: Omit<Rejection, 'at'>): Promise<void> {
    await this.check(cur)
    const conflicts = r.conflicts ?? []
    const lastRejection: Rejection = { ...r, at: new Date(this.d.now()).toISOString(), ...(r.checkOutput?.trim() ? { checkOutput: truncateCheckOutput(r.checkOutput) } : {}) }
    await this.d.board.updateTask(t.id, this.d.appActor, { status: 'rejected', conflicts, lastRejection, ...(r.note ? { note: r.note } : {}) })
    await this.d.events.append({ actor: this.d.appActor, kind: 'merge_result', ref: t.id, text: `合并 ${t.id} 被驳回，冲突文件：${conflicts.join(', ') || '无'}` })
  }

  // ---------- 压力段 ----------

  private async runStress(cur: Current, dir: string): Promise<void> {
    await this.save((s) => void (s.stress = { kind: 'stress', dir }))
    await this.out(dir, ['switch', '--quiet', '--detach', await this.mainTip()])
    await this.d.stress.start(this.d.appActor)
    cur.taskIds = (await this.d.stress.running())?.taskIds ?? []
    const commands = this.d.mergeChecks()?.stress?.commands ?? []
    const keys = commands.map((c) => stepKey('stress', '', c))
    cur.run.setPlan(keys)
    let failure: { command: string; output: string } | undefined
    for (const [i, command] of commands.entries()) {
      const r = await this.runTwice(cur, dir, command, `第 ${i + 1}/${commands.length} 条`, keys[i], STRESS_TIMEOUT_SEC)
      if (!r.ok) {
        failure = { command, output: r.output }
        break
      }
      if (r.first !== undefined) this.d.notifyArchitect(`app-stress-flaky:${this.d.now()}`, flakyMessage('压力段', command, r.first))
    }
    this.alive(cur)
    cur.run.enter(undefined)
    const names = failure ? failedTestNames(failure.output) : []
    await this.d.stress.finish(
      failure ? { passed: false, failedTests: names.length > 0 ? names : [`命令失败：${failure.command}`], output: failure.output, note: `失败的命令（重跑一次仍失败）：${failure.command}` } : { passed: true },
      this.d.appActor
    )
    if (!failure) cur.ok = true
  }

  // ---------- 执行命令 ----------

  private async prepareLog(cur: Current): Promise<void> {
    await mkdir(this.logDir, { recursive: true })
    const files = (await readdir(this.logDir)).filter((f) => f.endsWith('.log'))
    const at = (f: string): number => Number(/-(\d+)-\d+\.log$/.exec(f)?.[1] ?? 0)
    const using = this.stressCur && basename(this.stressCur.logFile)
    for (const f of files.sort((a, b) => at(b) - at(a)).slice(KEEP_LOGS - 1)) if (f !== using) await unlink(join(this.logDir, f)).catch(() => undefined)
    await appendFile(cur.logFile, '')
  }

  private async readFrom(file: string, from: number): Promise<string> {
    const h = await open(file, 'r').catch(() => undefined)
    if (!h) return ''
    try {
      const { size } = await h.stat()
      const start = Math.max(from, size - LOG_TAIL)
      const buf = Buffer.alloc(Math.max(0, size - start))
      await h.read(buf, 0, buf.length, start)
      return buf.toString('utf8')
    } finally {
      await h.close()
    }
  }

  /** 登记进程组，结束后把还留着的后代一起结束（含单独成组的，本机看板 TK-575）。 */
  private async tracked<T>(cur: Current, fn: (onSpawn: (pid: number, token?: string) => void) => Promise<T>): Promise<T> {
    let child: { pgid: number; token?: string } | undefined
    try {
      return await fn((pid, token) => {
        child = { pgid: pid, token }
        markProcess(this.procFile(cur), pid, Date.now(), token)
      })
    } finally {
      if (child) killProcessTree(child)
      clearMarker(this.procFile(cur))
    }
  }

  private async run(cur: Current, cwd: string, command: string, timeoutSec: number): Promise<CommandResult> {
    await appendFile(cur.logFile, `$ ${command}\n`)
    const from = (await stat(cur.logFile)).size
    const r = await this.tracked(cur, (onSpawn) => this.d.exec({ command, cwd, signal: cur.ctl.signal, logFile: cur.logFile, timeoutSec, onSpawn, ...(cur.target !== undefined ? { base: cur.target } : {}) }))
    const output = tail(stripAnsi(await this.readFrom(cur.logFile, from)), OUTPUT_TAIL).trimEnd()
    await appendFile(cur.logFile, r.ok ? '\n[通过]\n\n' : `\n[${r.error}]\n\n`)
    return r.ok ? { ok: true, output } : { ok: false, output: `${output}\n[${r.error}]`.trimStart() }
  }
}

const STOP_TEXT: Record<Stop, string> = {
  stop: '没有跑完',
  cancel: '已取消',
  left: '没有跑完',
  moved: '没有跑完',
  said: '没有跑完',
  yield: '给合并让路',
  busy: '本机计算资源要让出',
  off: '「app 自动合并」已关闭'
}

function violationNote(violations: readonly Violation[], opinions: readonly string[]): string {
  const items = violations.map((v) => `违背用户决定：“${v.quote}”（${v.origin}）；违背处：${v.file}:${v.line}；${v.explanation}`)
  return [...items, ...opinions.map((o) => `其他意见：${o}`)].join('\n')
}

const flakyMessage = (what: string, command: string, output: string): string =>
  `[flagship-event] ${what} 的检查偶发失败，重跑后通过，已照常继续。命令：${command}\n请判断要不要建任务修它。第一次失败的输出末尾：\n${tail(output.trim(), 1500)}`
