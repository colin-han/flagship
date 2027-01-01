import { setTaskStatus } from '../store/taskStatus'
import { createHash } from 'node:crypto'
import { appendFile, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isTaskClosed, linkedDiscussionIds, needsConfirm, type MainSyncProblem } from '@flagship/board-core'
import { currentLine, verifyLine, type AppMergeCurrent, type AppMergeLog, type AppMergeView } from '../../shared/appMerge'
import { syncCheckCommands, tierOf, type MergeChecks } from '../../shared/mergeChecks'
import { truncateCheckOutput } from '../../shared/rejection'
import type { Rejection, Task } from '../../shared/types'
import type { TaskVerifyView } from '../../shared/verify'
import type { GitResult } from '../artifacts/artifactGit'
import { dropMergeBranch, mergeBranchName, taskOfMergeBranch, worktreeBranches, type LandingDeps, type LandingGroup, type LandingResult } from '../git/reviewLanding'
import { subRepoLanding, targetState, type RepoTarget } from '../git/subRepoLanding'
import { onRef } from '../git/subRepoMounts'
import { mergedAction, mergedText, recordMerged } from '../project/mergeRecord'
import type { PendingLanding } from '../project/mergeNotice'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import type { BoardStore } from '../store/boardStore'
import type { EventLog } from '../store/eventLog'
import { collectEvidence } from './mergeReviewEvidence'
import type { MergeReviewInput, MergeReviewer } from './mergeReview'
import type { Violation } from './mergeReviewVerdict'
import { killLeftover } from './leftoverProcess'
import { LoggedCommands, tail, type CommandResult, type ExecCommand } from './loggedCommands'
import { MERGE_HISTORY_FILE, RunProgress, addHistory, readHistory, stepKey, type StepHistory } from './mergeProgress'
import type { MergeSubRepos, PendingSubRepo } from './mergeSubRepos'
import type { ParentDirs } from './parentDirs'
import type { Verifier } from '../verify/verifier'
import { asObject, readDataFile } from '../store/dataFile'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/**
 * app 自动合并（docs/requirements/lead-slot.md §5）：打开开关后代替常驻 reviewer 会话，在合并目录（mergeDir.ts）里一次处理一个任务。
 *
 * 打开了合并前验证的，先由 verifier 在另外的目录里验证，有了结论才进这里的队列（docs/requirements/merge-checks.md §7）。
 *
 * 有子仓库的项目，主仓库和改过的子仓库一起做：都试合并好才检查，都通过才合入，先子仓库后主仓库（docs/requirements/multi-repo.md §3）。
 *
 * 切合并临时分支 → 试合并 → 按改动文件选档执行检查 → 关联了话题的做合并审查 → 正常提交（提交钩子照跑）→ 快进。
 *
 * - 队列就是看板上待合并（review）的任务，按请求合并的先后；不另存一份。
 * - 任务分支有新提交、任务离开待合并、关联话题里有用户的新回复：这次验证作废。主工作分支前进：重新合并并验证。
 * - 子任务合入父任务的分支，不动主工作分支；派出子任务和验收前，在同一条队列里把主工作分支同步进父任务分支（docs/requirements/subtasks.md），互相不会覆盖。
 * - `app-merge.json` 只记正在处理的这一个和停下的任务。app 重启后没做完的重新验证；
 *   已经快进、没来得及记录的只补记录（依据是记下的提交已在主工作分支里），不会重复合并。
 *   几个仓库只合入了一部分的，接着合完；有仓库已经不能直接前进的停下说明。
 */

export const APP_MERGE_FILE = 'app-merge.json'
const PROC_FILE = 'app-merge-proc.json'
/** 已删除的压力段登记进程用的文件：升级后清理一次 */
const OLD_STRESS_PROC_FILE = 'app-merge-stress-proc.json'
/** 每条检查命令（与提交钩子）的时长上限。 */
export const CHECK_TIMEOUT_SEC = 20 * 60
/** 审查没能完成时，隔这么久再试；用完就停下并通知用户。 */
export const REVIEW_RETRY_MS: readonly number[] = [30_000, 120_000]
/** 有任务在处理或排队时的检查间隔。 */
export const APP_MERGE_TICK_MS = 15_000
/** 同步主工作分支出错（不是冲突也不是检查没过），隔这么久再试。 */
export const SYNC_RETRY_MS = 5 * 60_000

interface RunState {
  kind: 'merge' | 'sync'
  taskId?: string
  /** 合并临时分支；字段名写在 app-merge.json 里，是固定标识 */
  reviewBranch?: string
  /** 验证通过、准备快进的提交 */
  commit?: string
  note?: string
  /** 合入哪个分支；不填 = 主工作分支 */
  target?: string
  /** 合入的只是子任务里解决主工作分支冲突的那部分：任务接着做，不算合并 */
  fix?: true
  /** 在哪个目录里做的；旧版本没有记 */
  dir?: string
  /** dir 是父任务目录：做完停在 target 上 */
  own?: true
  /** 合并目录里用到的子仓库，收尾时要还原 */
  subs?: SubRun[]
  /** 验证通过、要一起合入的子仓库；这时 commit 为空表示主仓库没有改动 */
  targets?: RepoTarget[]
}

interface SubRun {
  path: string
  /** 合并目录里的 */
  dir: string
  /** 子仓库的本体里能查到分支的一个目录 */
  shared: string
  /** 收尾后停在哪个提交 */
  start: string
  reviewBranch?: string
}

/** 这次要合入的一个仓库 */
interface Unit {
  /** 子仓库的路径；没有 = 主仓库 */
  path?: string
  dir: string
  /** 从哪个提交合起 */
  base: string
  tree: string
  /** 检查分档（计时用） */
  tier: string
  commands: readonly string[]
  /** 变基的已经是要合入的提交；合并的等检查通过才提交 */
  commit?: string
  /** 子仓库的工作分支 */
  target?: Omit<RepoTarget, 'to'>
}

interface State {
  /** 正在做的合并或同步 */
  run?: RunState
  /** 旧版本没跑完的压力段：只在 recover 里清理 */
  oldStress?: { dir?: string }
  held: Record<string, string>
  /** 等设置补上或子仓库处理好的任务 → 原因；好了自动继续 */
  waits?: Record<string, string>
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
  /** 试合并进来的文件改了依赖时在合并目录里重装（退回 reviewer 目录时什么也不做） */
  refreshDeps?: (dir: string, files: readonly string[], signal: AbortSignal) => Promise<void>
  parents: ParentDirs
  /** 多仓库项目的子仓库；没有子仓库时不起作用 */
  subRepos?: MergeSubRepos
  mergeChecks: () => MergeChecks | undefined
  /** 新项目的合并检查还没配置好（TK-723）：全部任务先等着，返回说明；可以合并返回 undefined */
  gate?: () => Promise<string | undefined>
  exec: ExecCommand
  review: MergeReviewer
  /** 合并前验证；生命周期跟着合并器 */
  verifier: Verifier
  /** 快进；被锁挡住时登记等待，原因解除后自动重试（MergeDeferTracker.landOrDefer） */
  land: (taskId: string, landing: PendingLanding) => Promise<LandingResult>
  dropLanding: (taskId: string) => void
  /** 已经在等快进的任务（reviewer 停用前验证好的），不重复处理 */
  landings: () => readonly string[]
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
  /** 子任务解决的主工作分支冲突已合入：让负责人接着做 */
  onFixLanded: (t: Task) => void
  appActor: string
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  log: (m: string) => void
}

/** 这次处理为什么中止。 */
type Stop = 'stop' | 'cancel' | 'left' | 'moved' | 'said' | 'busy'

interface Current extends AppMergeCurrent {
  taskId: string
  ctl: AbortController
  why?: Stop
  dir?: string
  logFile: string
  /** 处理前就有的未跟踪文件：之后多出来的由 app 清掉 */
  untracked?: Map<string, Set<string>>
  /** 正在验证的任务分支与它的提交 */
  source?: { branch: string; head: string | undefined }
  /** 正在验证的子仓库改动 */
  subs?: readonly PendingSubRepo[]
  /** 子仓库的工作分支已经开始前进：不再中止，做完为止 */
  landing?: true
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
  /** 正在空闲时建父任务目录 */
  private building: AbortController | undefined
  /** 分支前进了、目录要跟上的父任务；还没有目录的趁空闲建 */
  private readonly follows = new Set<string>()
  private pumping: Promise<void> | undefined
  private again = false
  private timer: unknown
  private state: State = { held: {} }
  private queue: string[] = []
  /** 上次只合入了一部分仓库：最先接着做完 */
  private resume: RunState | undefined
  private waiting: string | undefined
  /** 已经为合并目录用不了通知过用户 */
  private notReadyTold = false
  /** 等着同步主工作分支的父任务；只在内存里，重启后派单时会再请求 */
  private readonly syncs = new Set<string>()
  private readonly syncRetryAt = new Map<string, number>()
  private lastLog: { title: string; file: string } | undefined
  private n = 0

  private readonly cmds: LoggedCommands

  constructor(private readonly d: AppMergerDeps) {
    this.cmds = new LoggedCommands({ logDir: join(d.dir, 'logs', 'app-merge'), procFile: join(d.dir, PROC_FILE), exec: d.exec })
    d.verifier.onDone = () => this.kick()
    d.verifier.onCancelled = (id, reason) => this.holdTask(id, reason)
  }

  // ---------- 生命周期 ----------

  /** 接着上次：结束残余进程，补上没记录的合并，清理临时分支。会话启动前调用；没有遗留时什么也不做。 */
  async recover(): Promise<void> {
    if (this.started) return
    await this.stopped()
    await this.d.verifier.recover()
    this.state = await this.read()
    const { run, oldStress } = this.state
    // 上次用的目录：关掉开关、等手上的做完时退出的，和现在该用的不是同一个
    const dirOf = async (r: { dir?: string } | undefined): Promise<string | undefined> => r?.dir ?? this.d.worktree(false).catch(() => undefined)
    for (const [file, r] of [[PROC_FILE, run ?? oldStress], [OLD_STRESS_PROC_FILE, oldStress]] as const) {
      const dir = await dirOf(r)
      if (dir !== undefined) await killLeftover(join(this.d.dir, file), dir)
    }
    for (const id of await this.d.parents.list()) this.follows.add(id)
    // 压力段停在游离提交上，按没有临时分支的合并清理；要接着合入的也先清掉它
    if (oldStress) {
      const dir = await dirOf(oldStress)
      if (dir !== undefined && (await this.d.exists(dir))) await this.cleanWorktree(dir, { kind: 'merge' })
      await this.save((s) => void delete s.oldStress)
    }
    if (run) {
      this.d.log(`[app 合并] 上次没有做完：${run.taskId ?? ''}`)
      if (run.targets && run.taskId !== undefined) {
        const { landed, unknown } = await this.progress(run)
        if (landed.length > 0 || unknown.length > 0) {
          this.resume = run
          return
        }
      } else if (run.taskId !== undefined && run.commit !== undefined && run.kind === 'merge' && (await this.isMerged(run.commit, run.target))) await (run.fix ? this.recordFix(run.taskId) : this.ensureRecorded(run.taskId, run.commit, run.note))
    }
    if (run) {
      const dir = await dirOf(run)
      if (dir !== undefined && (await this.d.exists(dir))) await this.cleanWorktree(dir, run)
      await this.save((s) => void delete s.run)
    }
  }

  /** 开始处理队列（会话对账完成后调用）。 */
  start(): void {
    this.started = true
    this.d.verifier.start()
    this.kick()
  }

  /** 停下（项目关闭、app 退出）：结束正在执行的命令，状态留给下次 recover。 */
  stop(): void {
    this.started = false
    this.abort(this.cur, 'stop')
    this.building?.abort()
    this.d.verifier.stop()
    this.disarm()
  }

  /** stop 之后等正在收尾的 git 命令结束（重新打开项目前）。 */
  async stopped(): Promise<void> {
    while (this.pumping) await this.pumping
    await this.d.verifier.stopped()
  }

  get running(): boolean {
    return this.started
  }

  /** 正在做的合并或同步。 */
  get active(): AppMergeCurrent | undefined {
    if (!this.cur) return undefined
    const { kind, taskId, parentId, step, command, startedAt, run } = this.cur
    const progress = run.snapshot()
    return { kind, step, startedAt, taskId, ...(parentId ? { parentId } : {}), ...(command ? { command } : {}), ...(progress ? { progress } : {}) }
  }

  /** 正在合并、审查或验证：项目不能算空闲。 */
  get working(): boolean {
    return this.cur !== undefined || this.pumping !== undefined || this.d.verifier.working
  }

  /** 正在验证：占着本机计算资源 */
  get verifying(): boolean {
    return this.d.verifier.working
  }

  /** 任务详情里的验证情况。 */
  taskVerify(taskId: string): Promise<TaskVerifyView> {
    return this.d.verifier.taskView(taskId)
  }

  verifyLog(): Promise<AppMergeLog | undefined> {
    return this.d.verifier.log()
  }

  /** 正在做什么，一句话（合并优先，其次验证）；空闲返回 undefined。 */
  get activity(): string | undefined {
    const verifying = this.d.verifier.current
    return this.active ? currentLine(this.active) : verifying && verifyLine(verifying)
  }

  view(): AppMergeView {
    const current = this.active
    const verify = this.d.verifier.view()
    return {
      enabled: this.d.enabled(),
      ...(current ? { current } : {}),
      queue: this.queue.filter((id) => id !== current?.taskId),
      held: [...Object.entries(this.state.held).map(([taskId, reason]) => ({ taskId, reason })), ...Object.entries(this.state.waits ?? {}).map(([taskId, reason]) => ({ taskId, reason, auto: true as const }))],
      ...(this.waiting !== undefined ? { waiting: this.waiting } : {}),
      ...(verify ? { verify } : {})
    }
  }

  async log(): Promise<AppMergeLog | undefined> {
    const l = this.cur ? { title: this.cur.taskId, file: this.cur.logFile } : this.lastLog
    return l && { title: l.title, ...(await this.cmds.view(l.file)) }
  }

  // ---------- 外部触发 ----------

  /** 有任务请求合并：停下过的重新排队。 */
  async requested(taskId: string): Promise<void> {
    if (this.state.held[taskId] !== undefined) await this.save((s) => void delete s.held[taskId])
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

  heldReason(taskId: string): string | undefined {
    return this.state.held[taskId]
  }

  /** 用户取消当前合并：任务留在待合并，等手动重试。 */
  cancel(taskId: string): void {
    if (this.d.verifier.current?.taskId === taskId) return this.d.verifier.cancel(taskId)
    if (this.cur?.kind !== 'merge' || this.cur.taskId !== taskId) throw new Error(`${taskId} 没有在合并`)
    if (this.cur.landing) throw new Error(`${taskId} 的子仓库已经开始合入，不能取消`)
    this.abort(this.cur, 'cancel')
  }

  /** 用户重试停下的任务。 */
  async retry(taskId: string): Promise<void> {
    if (this.state.held[taskId] === undefined) throw new Error(`${taskId} 没有停下，不需要重试`)
    await this.requested(taskId)
  }

  /** 本机计算资源要让出、宽限期已到：停下，之后重新验证。 */
  yieldResource(): void {
    this.abort(this.cur, 'busy')
    this.d.verifier.yieldResource()
    this.building?.abort()
  }

  /** 看看有没有要做的（幂等）。 */
  kick(): void {
    if (!this.started) return
    if (this.pumping) {
      this.again = true
      // 手上的合并要很久：先把新来的交给验证
      void this.refreshQueue().catch(() => undefined)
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
    if (!this.cur && this.queue.length === 0 && this.syncs.size === 0 && this.waiting === undefined && Object.keys(this.state.waits ?? {}).length === 0 && !this.d.parents.retrying && !this.d.verifier.pending) return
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
    await this.d.verifier.validate().catch(() => undefined)
    if (this.cur) await this.refreshQueue().catch(() => undefined)
    else this.kick()
    this.changed()
  }

  /** 看板变化时立即检查当前任务是否还有效。 */
  async taskChanged(taskId: string): Promise<void> {
    if (this.d.verifier.current?.taskId === taskId) await this.d.verifier.validate().catch(() => undefined)
    if (this.cur?.taskId === taskId) await this.validate(this.cur).catch(() => undefined)
    else if (this.state.held[taskId] !== undefined || (await this.d.parents.list()).includes(taskId)) this.kick()
  }

  private changed(): void {
    this.d.onChange()
  }

  private abort(cur: Current | undefined, why: Stop): void {
    if (!cur || cur.why !== undefined || (cur.landing && why !== 'stop')) return
    cur.why = why
    cur.ctl.abort()
  }

  // ---------- 状态 ----------

  private get file(): string {
    return join(this.d.dir, APP_MERGE_FILE)
  }

  private get historyFile(): string {
    return join(this.d.dir, MERGE_HISTORY_FILE)
  }

  private async read(): Promise<State> {
    // 旧版本的压力段记在 stress 里，更早的记在 run 里
    const s = (await readDataFile(this.file, asObject)) as (Omit<Partial<State>, 'run'> & { run?: Omit<RunState, 'kind'> & { kind: RunState['kind'] | 'stress' }; stress?: { dir?: string } }) | undefined
    if (s === undefined) return { held: {} }
    const { run } = s
    const oldStress = s.oldStress ?? s.stress ?? (run?.kind === 'stress' ? run : undefined)
    return { ...(run && run.kind !== 'stress' ? { run: { ...run, kind: run.kind } } : {}), ...(oldStress ? { oldStress: { ...(oldStress.dir !== undefined ? { dir: oldStress.dir } : {}) } } : {}), held: s.held ?? {}, ...(s.waits ? { waits: s.waits } : {}), ...(s.fallbackTold ? { fallbackTold: s.fallbackTold } : {}) }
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
    await this.refreshWaits(tasks.filter((t) => review.includes(t.id) && this.state.held[t.id] === undefined && t.id !== this.cur?.taskId))
    const landing = new Set(this.d.landings())
    const at = new Map<string, number>()
    for (const e of await this.d.events.list()) if (e.kind === 'merge_requested' && e.ref) at.set(e.ref, e.seq)
    const ready = review.filter((id) => this.state.held[id] === undefined && this.state.waits?.[id] === undefined && (!landing.has(id) || id === this.cur?.taskId)).sort((a, b) => dependentCount(b, tasks) - dependentCount(a, tasks) || (at.get(a) ?? 0) - (at.get(b) ?? 0))
    if (!this.d.verifier.on) {
      this.queue = ready
      return
    }
    const unverified = new Set<string>()
    for (const id of ready) {
      const t = tasks.find((x) => x.id === id)
      // 合并前验证只看主仓库：改了子仓库的不走它，合并时跑完整的检查
      if (t && id !== this.cur?.taskId && !this.withSubs.has(id) && this.d.verifier.gate(t, t.branch === undefined ? undefined : await this.tip(t.branch)) === 'pending') unverified.add(id)
    }
    this.queue = ready.filter((id) => !unverified.has(id))
    await this.d.verifier.setQueue([...unverified], review)
  }

  /** 待合并的任务里改了子仓库的 */
  private withSubs: ReadonlySet<string> = new Set()

  private get subRepos(): MergeSubRepos | undefined {
    return this.d.subRepos?.on ? this.d.subRepos : undefined
  }

  /** 多仓库项目：缺检查命令、改过的子仓库有问题的任务先不排队，好了自动继续。同一个原因只提示一次。 */
  private async refreshWaits(tasks: readonly Task[]): Promise<void> {
    const waits: Record<string, string> = {}
    const withSubs = new Set<string>()
    const gate = this.d.enabled() ? await this.d.gate?.() : undefined
    // 合并检查还没配置好：全部任务都等着，包括子任务
    if (gate !== undefined) for (const t of tasks) waits[t.id] = gate
    if (this.subRepos && this.d.enabled()) {
      for (const t of tasks) {
        if (t.parentId !== undefined) continue
        try {
          const subs = await this.subRepos.pending(t)
          if (subs.length > 0) withSubs.add(t.id)
          const why = (await this.subRepos.blocked(subs)) ?? (await this.missingChecks(t, subs))
          if (why !== undefined && gate === undefined) waits[t.id] = why
        } catch (e) {
          waits[t.id] ??= errText(e)
        }
      }
    }
    this.withSubs = withSubs
    const before = this.state.waits ?? {}
    if (JSON.stringify(before) === JSON.stringify(waits)) return
    await this.save((s) => {
      if (Object.keys(waits).length > 0) s.waits = waits
      else delete s.waits
    })
    for (const [id, why] of Object.entries(waits)) {
      if (before[id] === why) continue
      await this.d.board.updateTask(id, this.d.appActor, { note: `暂不能合并：${why}。任务仍在待合并，处理好后自动继续` }).catch((e: unknown) => this.d.log(`[app 合并] 写入 ${id} 进展失败：${errText(e)}`))
      await this.d.notifyUser(id, `${id} 暂不能合并：${why}。任务仍在待合并，处理好后自动继续。`)
    }
  }

  /** 改过的仓库里还没设置检查命令的。 */
  private async missingChecks(t: Task, subs: readonly PendingSubRepo[]): Promise<string | undefined> {
    const head = t.branch === undefined ? undefined : await this.tip(t.branch)
    const main = !this.d.mergeChecks()?.commands.length && head !== undefined && !(await this.isMerged(head))
    const names = [...(main ? ['主仓库'] : []), ...subs.filter((x) => x.config.checks === undefined).map((x) => `子仓库 ${x.config.path}`)]
    return names.length > 0 ? `${names.join('、')} 还没设置检查命令。请到项目设置 → 合并检查里填写（子仓库可以选「不需要检查」）` : undefined
  }

  // ---------- 队列 ----------

  /** 处理一项；没有可做的返回 false。 */
  private async next(): Promise<boolean> {
    if (!this.started) return false
    if (this.resume?.taskId !== undefined) return this.process('merge', await readHistory(this.historyFile), this.resume.taskId)
    await this.tendParents()
    if (!this.d.enabled()) {
      this.queue = []
      this.syncs.clear()
      this.follows.clear()
      this.waiting = undefined
      return false
    }
    await this.refreshQueue()
    const blocked = this.d.hold() ?? this.d.busy()
    this.waiting = this.queue.length > 0 || this.syncs.size > 0 ? blocked : undefined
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
    return false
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

  private async process(kind: AppMergeCurrent['kind'], history: StepHistory, taskId: string): Promise<boolean> {
    const at = this.d.now()
    const cur: Current = { kind, taskId, step: '准备', startedAt: at, ctl: new AbortController(), logFile: this.cmds.path(`${taskId}-${at}-${++this.n}.log`), run: new RunProgress(history, this.d.now) }
    this.cur = cur
    if (kind === 'sync') this.syncs.delete(taskId)
    this.changed()
    this.arm()
    let ready = true
    try {
      await this.cmds.open(basename(cur.logFile))
      const { resume } = this
      this.resume = undefined
      if (resume) await this.finishLanding(cur, taskId, resume)
      else if (kind === 'sync') await this.syncMain(cur, taskId)
      else await this.merge(cur, taskId, await this.mergeDir(cur))
    } catch (e) {
      ready = await this.failed(cur, e)
    } finally {
      if (cur.why !== 'stop') await this.finish(cur)
      if (cur.ok) await withLock(`${this.historyFile}.lock`, () => addHistory(this.historyFile, cur.run.samples())).catch((e: unknown) => this.d.log(`[app 合并] 记录耗时失败：${errText(e)}`))
      if (cur.ok && cur.parentId !== undefined) this.follows.add(cur.parentId)
      this.lastLog = { title: taskId, file: cur.logFile }
      this.cur = undefined
      this.changed()
      if (kind === 'sync') this.d.onSynced()
    }
    return ready && this.started
  }

  /** 占用合并目录：先确认目录可用。 */
  private async mergeDir(cur: Current): Promise<string> {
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
    cur.untracked = new Map([[dir, new Set(await this.untracked(dir))]])
  }

  /** 出错或中止：返回是否可以接着处理队列。 */
  private async failed(cur: Current, e: unknown): Promise<boolean> {
    const id = cur.taskId
    if (cur.why !== undefined) {
      if (cur.why === 'cancel' && cur.kind === 'merge') await this.holdTask(id, '你取消了合并')
      this.d.log(`[app 合并] ${id} 停下：${cur.why}`)
      return true
    }
    const msg = errText(e)
    this.d.log(`[app 合并] ${id} 出错：${msg}`)
    if (e instanceof NotReady) {
      this.waiting = msg
      if (!this.notReadyTold) await this.d.notifyUser(undefined, `app 自动合并停下了：${msg}。处理好后会自动继续。`)
      this.notReadyTold = true
      return false
    }
    if (cur.kind === 'sync') {
      this.syncRetryAt.set(id, this.d.now() + SYNC_RETRY_MS)
      this.d.notifyArchitect(`app-sync-error:${id}:${this.d.now()}`, `${FLAGSHIP_EVENT} 没能把主工作分支同步进父任务 ${id} 的分支：${msg}。它的子任务暂时派不出去，app 每 ${SYNC_RETRY_MS / 60_000} 分钟再试一次`)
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

  /** 收尾：丢掉合并临时分支与这次执行留下的文件。 */
  private async finish(cur: Current): Promise<void> {
    this.d.dropLanding(cur.taskId)
    try {
      if (cur.dir !== undefined) {
        const { run } = this.state
        if (run) await this.cleanWorktree(cur.dir, run)
        for (const [dir, before] of cur.untracked ?? []) for (const f of await this.untracked(dir)) if (!before.has(f)) await unlink(join(dir, f)).catch(() => undefined)
      }
    } catch (e) {
      this.d.log(`[app 合并] 清理 ${cur.dir ?? '合并目录'} 失败：${errText(e)}`)
    }
    if (this.state.run) await this.save((s) => void delete s.run)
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
    if (tip === undefined) throw new Error(`主工作分支 ${mainBranch} 不存在`)
    return tip
  }

  private async isMerged(commit: string, target?: string): Promise<boolean> {
    return this.isAncestor(commit, `refs/heads/${target ?? this.d.repo().mainBranch}`)
  }

  private async isAncestor(commit: string, of: string): Promise<boolean> {
    return (await this.d.git(this.d.repo().path, ['merge-base', '--is-ancestor', commit, of])).code === 0
  }

  private untracked = async (dir: string): Promise<string[]> => lines((await this.d.git(dir, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout)
  private dirty = async (dir: string): Promise<string> => this.out(dir, ['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=no'])

  /** 合并目录必须干净。停在合并临时分支上的是上次合并的残留，可以丢掉；其他改动不知道是谁的，不动它。 */
  private async prepareWorktree(dir: string): Promise<void> {
    if (!(await this.d.exists(dir))) throw new NotReady(`合并目录 ${dir} 不存在`)
    const branch = (await this.out(dir, ['branch', '--show-current']).catch(() => '')) || undefined
    if (branch !== undefined && taskOfMergeBranch(branch) !== undefined) await this.cleanWorktree(dir, { kind: 'merge', reviewBranch: branch })
    const left = await this.dirty(dir)
    if (left !== '') throw new NotReady(`合并目录 ${dir} 有未提交的改动：${left.split('\n').slice(0, 5).join('、')}`)
  }

  /**
   * 丢掉这次处理留在目录里的东西，回到主工作分支（父任务目录是父任务分支）的最新提交。
   * 开始前确认过目录是干净的，所以已跟踪文件的改动都来自合并和检查命令；仍要核对停在自己的合并临时分支上才丢。
   */
  private async cleanWorktree(dir: string, run: RunState): Promise<void> {
    for (const x of run.subs ?? []) {
      if (!(await this.d.exists(x.dir))) continue
      // 建出或前进过的工作分支都包含起点，停在起点不会丢东西；下次合并前会更新
      await this.cleanDir(x.shared, x.dir, x.reviewBranch, x.start).catch((e: unknown) => this.d.log(`[app 合并] 清理子仓库 ${x.dir} 失败：${errText(e)}`))
    }
    const main = (run.own && run.target !== undefined ? await this.tip(run.target) : undefined) ?? (await this.mainTip())
    await this.cleanDir(this.d.repo().path, dir, run.reviewBranch, main)
  }

  /** repo 用来查和删临时分支；做完停在 stop。 */
  private async cleanDir(repo: string, dir: string, mergeBranch: string | undefined, stop: string): Promise<void> {
    const inGitDir = (name: string): Promise<string> => this.out(dir, ['rev-parse', '--path-format=absolute', '--git-path', name])
    if (await this.d.exists(await inGitDir('rebase-merge'))) await this.d.git(dir, ['rebase', '--abort'])
    const at = await this.out(dir, ['branch', '--show-current'])
    if (at === (mergeBranch ?? '')) {
      // 提交途中被强制结束会留下索引锁；这个目录只有 app 在用，执行中的命令也已结束
      await unlink(await inGitDir('index.lock')).catch(() => undefined)
      if (await this.d.exists(await inGitDir('MERGE_HEAD'))) await this.d.git(dir, ['merge', '--abort'])
      if ((await this.dirty(dir)) !== '') await this.out(dir, ['reset', '--hard', '--quiet', 'HEAD'])
      await this.out(dir, ['switch', '--quiet', '--detach', stop])
    }
    if (mergeBranch !== undefined && (await this.d.git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${mergeBranch}`])).code === 0) {
      const where = (await worktreeBranches(this.landing, repo)).find((w) => w.branch === mergeBranch)?.dir
      await dropMergeBranch(this.landing, repo, mergeBranch, stop, where)
    }
  }

  /** 准备好合并目录里的全部子仓库，都停在起点；要合并的由试合并切到临时分支。 */
  private async prepareSubs(cur: Current, dir: string, subs: readonly PendingSubRepo[], run: RunState): Promise<void> {
    if (!this.subRepos) return
    const { repos, skipped } = await this.subRepos.prepare(dir, subs.map((x) => x.config.path))
    if (skipped.length > 0) await appendFile(cur.logFile, `合并目录里这些没改过的子仓库没有准备好：${skipped.join('；')}\n`)
    for (const r of repos) {
      const at = await this.out(r.dir, ['branch', '--show-current'])
      if (taskOfMergeBranch(at) !== undefined) await this.cleanDir(r.shared, r.dir, at, r.start.commit)
      const left = await this.dirty(r.dir)
      if (left !== '') throw new NotReady(`合并目录里的子仓库 ${r.dir} 有未提交的改动：${left.split('\n').slice(0, 5).join('、')}`)
      const head = await this.out(r.dir, ['rev-parse', 'HEAD'])
      if (!(await onRef(this.d.git, r.dir, head))) throw new NotReady(`合并目录里的子仓库 ${r.dir} 停在不属于任何分支的提交 ${head.slice(0, 7)} 上`)
      cur.untracked?.set(r.dir, new Set(await this.untracked(r.dir)))
    }
    run.subs = repos.map((r) => ({ path: r.path, dir: r.dir, shared: r.shared, start: r.start.commit, ...(subs.some((x) => x.config.path === r.path) && run.taskId !== undefined ? { reviewBranch: mergeBranchName(run.taskId, new Date(this.d.now())) } : {}) }))
    await this.save((s) => void (s.run = { ...run, dir }))
    for (const r of run.subs) await this.out(r.dir, ['switch', '--quiet', '--detach', r.start])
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

  /** 验证还有没有效：任务仍待合并、任务分支没有新提交、关联话题里没有用户的新回复。无效就中止。 */
  private async validate(cur: Current): Promise<boolean> {
    if (cur.ctl.signal.aborted) return !cur.ctl.signal.aborted
    const t = await this.d.board.getTask(cur.taskId)
    // 快进后由暂缓跟踪记录合并，状态先变：不是别人把任务拿走了
    if (t.status === 'merged' && this.state.run?.commit !== undefined && t.mergeCommit === this.state.run.commit) return true
    if (cur.kind === 'sync' ? isTaskClosed(t) : t.status !== 'review') this.abort(cur, 'left')
    else if (cur.source && (t.branch !== cur.source.branch || (await this.tip(cur.source.branch)) !== cur.source.head || (await this.subsMoved(cur.source.branch, cur.subs)))) this.abort(cur, 'moved')
    else if (cur.said !== undefined && (await this.saidOf(cur.taskId)) !== cur.said) this.abort(cur, 'said')
    return !cur.ctl.signal.aborted
  }

  private async subsMoved(branch: string, subs: readonly PendingSubRepo[] | undefined): Promise<boolean> {
    for (const x of subs ?? []) if ((await this.subRepos?.headOf(x, branch)) !== x.head) return true
    return false
  }

  private async check(cur: Current): Promise<void> {
    await this.validate(cur)
    this.alive(cur)
  }

  /** 用户在这个任务的关联话题、留言里说过的话的指纹。 */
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
  private async tryMerge(dir: string, base: string, mergeBranch: string, what: string, message?: string): Promise<string[] | undefined> {
    await this.out(dir, ['switch', '--quiet', '-c', mergeBranch, base])
    const m = await this.d.git(dir, ['merge', '--no-ff', '--no-commit', ...(message !== undefined ? ['-m', message] : []), what])
    if (m.code === 0) return undefined
    const conflicts = lines((await this.d.git(dir, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout)
    if (conflicts.length === 0) throw new Error(`git merge 失败：${m.stderr.trim() || m.stdout.trim()}`)
    return conflicts
  }

  /** 从任务分支变基到 base 上。返回冲突文件；没有冲突返回 undefined。 */
  private async tryRebase(dir: string, base: string, mergeBranch: string, head: string): Promise<string[] | undefined> {
    await this.out(dir, ['switch', '--quiet', '-c', mergeBranch, head])
    // 不受用户 git 配置影响：尤其不能顺带移动任务分支（updateRefs）或保留合并提交
    const off = ['updateRefs', 'autoStash', 'rebaseMerges', 'autoSquash'].flatMap((k) => ['-c', `rebase.${k}=false`])
    const m = await this.d.git(dir, [...off, 'rebase', '--quiet', '--no-fork-point', base])
    if (m.code === 0) return undefined
    const conflicts = lines((await this.d.git(dir, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout)
    await this.d.git(dir, ['rebase', '--abort'])
    if (conflicts.length === 0) throw new Error(`git rebase 失败：${m.stderr.trim() || m.stdout.trim()}`)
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
    const fix = t.syncFix !== undefined
    // 解决主工作分支冲突的也要查：里面改了子仓库的不能当作没改
    const subs = (await this.subRepos?.pending(t)) ?? []
    const head = t.branch === undefined ? undefined : await this.tip(t.branch)
    if (t.branch === undefined || (head === undefined && subs.length === 0)) return this.reject(cur, t, { reason: 'other', note: t.branch === undefined ? '任务没有记录分支' : `任务分支 ${t.branch} 不存在` })
    cur.source = { branch: t.branch, head }
    cur.subs = subs
    if (t.parentId !== undefined && subs.length > 0) return this.reject(cur, t, { reason: 'other', note: `改了子仓库 ${subs.map((x) => x.config.path).join('、')}：父任务和子任务只支持主仓库。把这部分改动挪到不属于父任务的普通任务里做，再把子仓库里的任务分支退回起点` })
    const record = this.subRepos?.recordOf(t.subRepoChanges, subs)
    if (record) await this.d.board.editTask(taskId, this.d.appActor, undefined, (x) => void (x.subRepoChanges = record))
    const target = await this.targetOf(t)
    if (target !== undefined) {
      cur.target = target
      cur.parentId = t.parentId
    }
    if (t.syncFix && !(await this.isMerged(t.syncFix.main, t.branch))) {
      return this.reject(cur, t, { reason: 'other', note: `还没有把主工作分支合进来：先在任务分支上 git merge ${this.d.repo().mainBranch} 并解决冲突，提交后再请求合并` })
    }
    const main = target === undefined ? await this.mainTip() : await this.out(this.d.repo().path, ['rev-parse', `refs/heads/${target}`])
    const gate = subs.length > 0 ? 'normal' : this.d.verifier.gate(t, head)
    if (gate === 'pending') return // 刚有新提交：先验证
    const mainHead = head !== undefined && !(await this.isMerged(head, target)) ? head : undefined
    if (mainHead === undefined && subs.length === 0) return fix ? this.recordFix(taskId) : this.record(taskId, main, '分支无新提交，无需合并')

    const tryKey = stepKey('merge', '', '试合并')
    this.step(cur, fix ? '合入主工作分支冲突的解决' : '试合并', tryKey)
    const mergeBranch = mainHead === undefined ? undefined : mergeBranchName(taskId, new Date(this.d.now()))
    const run: RunState = { kind: 'merge', taskId, ...(mergeBranch !== undefined ? { reviewBranch: mergeBranch } : {}), ...(target !== undefined ? { target } : {}), ...(fix ? { fix } : {}) }
    await this.save((s) => void (s.run = { ...run, dir }))
    if (target === undefined) await this.prepareSubs(cur, dir, subs, run)

    // 所有仓库都合好才开始检查：检查时看到的是合在一起的代码
    const units: Unit[] = []
    const conflicts: { path?: string; files: string[]; rebase?: true }[] = []
    for (const x of subs) {
      const files = await this.trySub(x, t.branch, run, units)
      if (files) conflicts.push({ path: x.config.path, files, ...(x.config.landing === 'rebase' ? { rebase: true as const } : {}) })
      this.alive(cur)
    }
    if (mainHead === undefined || mergeBranch === undefined) await this.out(dir, ['switch', '--quiet', '--detach', main])
    else {
      const files = await this.tryMerge(dir, main, mergeBranch, t.branch)
      if (files) conflicts.push({ files })
      else {
        if ((await this.out(dir, ['rev-parse', 'MERGE_HEAD'])) !== mainHead) this.abort(cur, 'moved')
        this.alive(cur)
        const staged = await this.stagedFiles(dir)
        await this.d.refreshDeps?.(dir, staged, cur.ctl.signal)
        this.alive(cur)
        units.push({ dir, base: main, tree: await this.out(dir, ['write-tree']), ...(fix ? { tier: 'sync', commands: syncCheckCommands(this.d.mergeChecks(), staged) } : gate === 'passed' ? this.requiredCommands() : this.commandsFor(staged)) })
      }
    }
    if (conflicts.length > 0) return this.reject(cur, t, this.conflictOf(conflicts))
    if (units.length === 0) return this.record(taskId, main, '改动都已经在工作分支里，无需合并')

    const withReview = !fix && linkedDiscussionIds(t).length > 0
    const keys = units.map((u) => u.commands.map((c) => stepKey('merge', u.tier, c)))
    const tier = units.map((u) => u.tier).join('+')
    const reviewKey = stepKey('merge', tier, '核对用户决定')
    const commitKey = stepKey('merge', tier, '提交')
    cur.run.setPlan([tryKey, ...keys.flat(), ...(withReview ? [reviewKey] : []), commitKey])
    const total = keys.flat().length
    let done = 0
    for (const [i, u] of units.entries()) {
      const failure = await this.runChecks(cur, t.id, u.dir, u.commands, keys[i] ?? [], { ...(this.subRepos ? { where: whereOf(u) } : {}), root: dir, done, total })
      if (failure) return this.reject(cur, t, failure)
      done += u.commands.length
    }
    for (const u of units) {
      const touched = await this.touched(u.dir, u.tree)
      if (touched !== undefined) return this.reject(cur, t, { reason: 'checks_failed', note: this.at(u, touched) })
    }

    const opinions = withReview ? await this.reviewDecisions(cur, t, dir, main, units, reviewKey) : []
    if (!opinions) return
    await this.check(cur)

    this.step(cur, '提交', commitKey)
    let commit: string | undefined
    const targets: RepoTarget[] = []
    for (const u of units) {
      if (u.commit === undefined) {
        const c = await this.run(cur, u.dir, 'git commit --no-edit', CHECK_TIMEOUT_SEC, dir)
        this.alive(cur)
        if (!c.ok) return this.reject(cur, t, { reason: 'other', note: this.at(u, '提交被钩子拦下'), checkOutput: c.output })
        if ((await this.out(u.dir, ['rev-parse', 'HEAD^{tree}'])) !== u.tree) return this.reject(cur, t, { reason: 'other', note: this.at(u, '提交钩子改动了文件，提交的内容和检查过的不一致'), checkOutput: c.output })
      }
      const to = u.commit ?? (await this.out(u.dir, ['rev-parse', 'HEAD']))
      if (u.target) targets.push({ ...u.target, to })
      else commit = to
    }
    const note = opinions.join('\n')
    const ready: RunState = { ...run, dir, note, ...(commit !== undefined ? { commit } : {}), ...(targets.length > 0 ? { targets } : {}) }
    await this.save((s) => void (s.run = ready))
    await this.check(cur)
    if (targets.length > 0) return this.landRepos(cur, taskId, ready)
    await this.landCommit(cur, commit ?? main, note, (c) => (fix ? this.recordFix(taskId) : this.ensureRecorded(taskId, c, note)))
  }

  /** 试合并一个子仓库：有冲突返回文件，成功的加进 units；变基后没有新内容的不用合入。 */
  private async trySub(x: PendingSubRepo, taskBranch: string, run: RunState, units: Unit[]): Promise<string[] | undefined> {
    const sub = run.subs?.find((r) => r.path === x.config.path)
    if (sub?.reviewBranch === undefined) throw new Error(`合并目录里没有准备好子仓库 ${x.config.path}`)
    const { checks } = x.config
    if (checks === undefined) throw new Error(`子仓库 ${x.config.path} 还没设置检查命令`)
    const { dir, start: base } = sub
    const rebase = x.config.landing === 'rebase'
    const files = rebase ? await this.tryRebase(dir, base, sub.reviewBranch, x.head) : await this.tryMerge(dir, base, sub.reviewBranch, taskBranch)
    if (files) return files
    if (!rebase && (await this.out(dir, ['rev-parse', 'MERGE_HEAD'])) !== x.head) throw new Error(`子仓库 ${x.config.path} 的任务分支刚有新提交，请重试`)
    const commit = rebase ? await this.out(dir, ['rev-parse', 'HEAD']) : undefined
    if (commit === base) return undefined
    const born = x.start.ref !== `refs/heads/${x.branch}`
    units.push({
      path: x.config.path,
      dir,
      base,
      tree: await this.out(dir, ['write-tree']),
      tier: `子仓库 ${x.config.path}`,
      commands: checks === 'none' ? [] : checks,
      ...(commit !== undefined ? { commit } : {}),
      target: { path: x.config.path, dir: x.shared, branch: x.branch, ...(born ? {} : { from: base }) }
    })
    return undefined
  }

  /** 多仓库项目的打回说明写明是哪个仓库。 */
  private at(u: Pick<Unit, 'path'>, text: string): string {
    return this.subRepos ? `${whereOf(u)}：${text}` : text
  }

  private conflictOf(list: readonly { path?: string; files: string[]; rebase?: true }[]): Omit<Rejection, 'at'> {
    const conflicts = list.flatMap((c) => c.files.map((f) => (c.path === undefined ? f : `${c.path}/${f}`)))
    if (!this.subRepos) return { reason: 'conflict', conflicts }
    const { mainBranch } = this.d.repo()
    const how = list.some((c) => c.rebase) ? `。按变基合入的（${list.filter((c) => c.rebase).map((c) => c.path).join('、')}）请在它的任务分支上变基到工作分支 ${mainBranch}（还没有这个分支的，变基到起点），不要用合并提交解决` : ''
    return { reason: 'conflict', conflicts, note: `有冲突的仓库：${list.map(whereOf).join('、')}${how}` }
  }

  // ---------- 几个仓库一起合入 ----------

  /** 先子仓库、后主仓库。开始前确认全部能前进；一旦开始就做完。 */
  private async landRepos(cur: Current, taskId: string, run: RunState): Promise<void> {
    const group = subRepoLanding(this.landing, run.targets ?? [], () => {
      // 刚被取消或作废：一个都还没动，停在这里
      this.alive(cur)
      cur.landing = true
    })
    const { mainBranch } = this.d.repo()
    // 主仓库没有改动：主工作分支留在原处，「待发布 / 已发布」按它现在的提交算
    const commit = run.commit !== undefined && !(await this.isMerged(run.commit)) ? run.commit : `refs/heads/${mainBranch}`
    await this.landCommit(cur, commit, run.note ?? '', (c) => this.ensureRecorded(taskId, run.commit ?? c, run.note), { group, run })
  }

  /** 重启后接着把剩下的仓库合入。 */
  private async finishLanding(cur: Current, taskId: string, run: RunState): Promise<void> {
    if (run.dir !== undefined) cur.dir = run.dir
    cur.landing = true
    const { left, unknown } = await this.progress(run)
    const rest = left.length + unknown.length
    if (rest > 0 && (await this.d.board.getTask(taskId)).status !== 'review') throw new Error(`任务已经不是待合并，${await this.partialText(run)}`)
    if (rest > 0) return this.landRepos(cur, taskId, run)
    await this.ensureRecorded(taskId, run.commit ?? (await this.mainTip()), run.note)
  }

  /** 各仓库合入到哪了，以分支现在的位置为准。 */
  private async progress(run: RunState): Promise<{ landed: string[]; left: string[]; unknown: string[] }> {
    const out = { landed: [] as string[], left: [] as string[], unknown: [] as string[] }
    for (const x of run.targets ?? []) {
      const s = await targetState(this.landing, x)
      const name = `${whereOf(x)}（${x.branch}）`
      if (s === 'landed') out.landed.push(name)
      else if (s === 'unknown') out.unknown.push(`${name}查不了`)
      else out.left.push(s === 'moved' ? `${name}已有别的提交，不能直接前进` : name)
    }
    if (run.commit !== undefined) {
      const { mainBranch } = this.d.repo()
      const name = `主仓库（${mainBranch}）`
      if (await this.isMerged(run.commit)) out.landed.push(name)
      else out.left.push((await this.isAncestor(await this.mainTip(), run.commit)) ? name : `${name}已有别的提交，不能直接前进`)
    }
    return out
  }

  /** 只合入了一部分时的说明；都合入了、或一个都没合入返回 undefined。 */
  private async partialText(run: RunState): Promise<string | undefined> {
    const { landed, left, unknown } = await this.progress(run)
    if (landed.length === 0 || left.length + unknown.length === 0) return undefined
    return `几个仓库没有全部合入。已合入：${landed.join('、')}；没有合入：${[...left, ...unknown].join('、')}。重试会重新合并、检查还没合入的`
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

  /** 试着把主工作分支合进来（还没提交）。在父任务目录里做；它用不了就退回合并目录。 */
  private async openSync(cur: Current, taskId: string, o: { branch: string; head: string; main: string; tryKey: string }): Promise<{ dir: string; own: boolean; files: string[] | undefined }> {
    const attempt = async (dir: string, own: boolean): Promise<{ dir: string; own: boolean; files: string[] | undefined }> => {
      this.step(cur, '同步主工作分支', o.tryKey)
      const mergeBranch = mergeBranchName(taskId, new Date(this.d.now()))
      await this.save((s) => void (s.run = { kind: 'sync', taskId, reviewBranch: mergeBranch, target: o.branch, dir, ...(own ? { own } : {}) }))
      const files = await this.tryMerge(dir, o.head, mergeBranch, o.main, `Merge branch '${this.d.repo().mainBranch}' into ${o.branch}`)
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
      await this.d.notifyUser(taskId, `父任务 ${taskId} 的目录用不了（${why.slice(0, 300)}），这次改在合并目录里同步主工作分支；不影响任务进行。同样的情况不再重复提醒。`)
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

  /** 子任务解决的主工作分支冲突已合入父任务分支：任务回到执行中，接着做自己的内容。 */
  private async recordFix(taskId: string): Promise<void> {
    const t = await this.d.board.getTask(taskId)
    if (!t.syncFix || t.status !== 'review') return
    if (t.parentId !== undefined) await this.syncProblem(t.parentId, undefined)
    this.d.onFixLanded(
      await this.d.board.editTask(taskId, this.d.appActor, `主工作分支已同步进父任务 ${t.parentId ?? ''} 的分支，继续做这个子任务`, (x) => {
        setTaskStatus(x, 'in_progress', new Date(this.d.now()), 'app')
        delete x.syncFix
      })
    )
  }

  /** 验证通过的：测试已经跑过，只跑必跑的。 */
  private requiredCommands(): { tier: string; commands: readonly string[] } {
    return { tier: 'verified', commands: this.d.mergeChecks()?.verify?.required ?? [] }
  }

  /** 按改动的文件选档。 */
  private commandsFor(files: readonly string[]): { tier: string; commands: readonly string[] } {
    const mc = this.d.mergeChecks()
    if (!mc || mc.commands.length === 0) throw new Error('项目没有设置合并检查')
    const tier = tierOf(mc, files)
    return { tier: tier?.name ?? '', commands: (tier ?? mc).commands }
  }

  /** 依次执行；没通过时返回打回的原因。 */
  private async runChecks(cur: Current, taskId: string, dir: string, commands: readonly string[], keys: readonly string[], o: { where?: string; root?: string; done?: number; total?: number } = {}): Promise<Omit<Rejection, 'at'> | undefined> {
    const at = o.where === undefined ? '' : `${o.where}：`
    for (const [i, command] of commands.entries()) {
      const label = `检查 ${(o.done ?? 0) + i + 1}/${o.total ?? commands.length}${o.where === undefined ? '' : `（${o.where}）`}`
      const r = await this.runTwice(cur, dir, command, label, keys[i], CHECK_TIMEOUT_SEC, o.root)
      await this.check(cur)
      if (!r.ok) return { reason: 'checks_failed', note: `${at}${command}（重跑一次仍失败）`, checkOutput: `$ ${command}\n${r.output}` }
      if (r.first === undefined) continue
      await this.d.board.updateTask(taskId, this.d.appActor, { note: `检查偶发失败，重跑后通过：${at}${command}` })
      this.d.notifyArchitect(`app-merge-flaky:${taskId}:${this.d.now()}`, flakyMessage(taskId, `${at}${command}`, r.first))
    }
    return undefined
  }

  /** 失败只重跑一次；first 是重跑后通过时第一次的失败输出。 */
  private async runTwice(cur: Current, dir: string, command: string, label: string, key: string, timeoutSec: number, root?: string): Promise<CommandResult & { first?: string }> {
    this.step(cur, label, key, command)
    const a = await this.run(cur, dir, command, timeoutSec, root)
    this.alive(cur)
    if (a.ok) return a
    await this.check(cur)
    cur.run.fail()
    this.step(cur, `${label}（失败，重跑）`, key, command)
    const b = await this.run(cur, dir, command, timeoutSec, root)
    this.alive(cur)
    return b.ok ? { ...b, first: a.output } : b
  }

  /** 审查是否明确违背用户决定。返回意见；已打回返回 undefined；一直没能完成就抛错（任务停在待合并）。 */
  private async reviewDecisions(cur: Current, t: Task, dir: string, main: string, units: readonly Unit[], key: string): Promise<string[] | undefined> {
    // 合并还没提交：用暂存内容造一个不属于任何分支的提交给审查用
    const headOf = async (u: Unit): Promise<string> => u.commit ?? this.out(u.dir, ['commit-tree', u.tree, '-p', u.base, '-m', `review ${t.id}`])
    let head = main
    const subRepos: NonNullable<MergeReviewInput['subRepos']> = []
    for (const u of units) {
      if (u.path === undefined) head = await headOf(u)
      else subRepos.push({ path: u.path, cwd: u.dir, base: u.base, head: await headOf(u) })
    }
    for (let i = 0; ; i++) {
      this.step(cur, i === 0 ? '核对用户决定' : `核对用户决定（第 ${i + 1} 次）`, key)
      cur.said = await this.saidOf(t.id)
      const r = await this.d.review({ taskId: t.id, cwd: dir, base: main, head, ...(subRepos.length > 0 ? { subRepos } : {}) }, cur.ctl.signal)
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
  private async landCommit(cur: Current, commit: string, note: string, record: (commit: string) => Promise<void>, repos?: { group: LandingGroup; run: RunState }): Promise<void> {
    const { taskId } = cur
    this.step(cur, '合入', undefined)
    const done = async (at = commit): Promise<void> => {
      cur.ok = true
      await record(at)
    }
    const allLanded = async (): Promise<boolean> => {
      if (!repos) return this.isMerged(commit, cur.target)
      const { left, unknown } = await this.progress(repos.run)
      return left.length + unknown.length === 0
    }
    /** 只合入了一部分、又没法接着合：不能当作没发生而重新验证，停下说明 */
    const stopIfPartial = async (): Promise<void> => {
      const text = repos && (await this.partialText(repos.run))
      if (text !== undefined) throw new Error(text)
    }
    let settle: (r: 'landed' | 'dropped') => void = () => undefined
    const settled = new Promise<'landed' | 'dropped'>((resolve) => (settle = resolve))
    const onAbort = (): void => settle('dropped')
    cur.ctl.signal.addEventListener('abort', onAbort, { once: true })
    const own = cur.target !== undefined ? { target: cur.target, record, ...(cur.kind === 'sync' ? { sync: true } : {}) } : {}
    const r = await this.d.land(taskId, { commit, actor: this.d.appActor, ...(note !== '' ? { note } : {}), ...own, ...(repos ? { group: repos.group, record } : {}), valid: () => this.validate(cur), onSettled: (x) => settle(x) })
    if (r.kind === 'landed') return done(r.commit)
    if (r.kind === 'invalid') throw new Error(r.message)
    if (r.kind === 'stale') {
      await stopIfPartial()
      return this.d.log(`[app 合并] ${taskId}：${cur.target ?? (repos ? '有仓库的工作分支' : '主工作分支')} 已前进，重新合并并验证`)
    }
    this.step(cur, `等待合入：${r.detail.split('\n')[0]}`, undefined)
    this.arm()
    await this.d.board.updateTask(taskId, this.d.appActor, { note: `验证通过，合入暂缓：${r.detail}（原因解除后自动合入）` })
    const landedAt = async (): Promise<string> => (repos ? this.mainTip() : commit)
    if ((await settled) === 'landed') return done(await landedAt())
    // 快进和中止同时发生时，以目标分支里有没有这个提交为准
    if (await allLanded()) return done(await landedAt())
    if (cur.why !== 'stop') await stopIfPartial()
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
    if (last?.kind !== 'merge_result') await this.d.events.append({ actor: this.d.appActor, kind: 'merge_result', ref: taskId, text: mergedText(t), action: mergedAction(t) })
  }

  private async reject(cur: Current, t: Task, r: Omit<Rejection, 'at'>): Promise<void> {
    await this.check(cur)
    const conflicts = r.conflicts ?? []
    const lastRejection: Rejection = { ...r, at: new Date(this.d.now()).toISOString(), ...(r.checkOutput?.trim() ? { checkOutput: truncateCheckOutput(r.checkOutput) } : {}) }
    await this.d.board.updateTask(t.id, this.d.appActor, { status: 'rejected', conflicts, lastRejection, ...(r.note ? { note: r.note } : {}) })
    await this.d.events.append({ actor: this.d.appActor, kind: 'merge_result', ref: t.id, text: `合并 ${t.id} 被打回，冲突文件：${conflicts.join(', ') || '无'}`, action: { type: 'merge', result: 'rejected' } })
  }

  // ---------- 执行命令 ----------

  private run(cur: Current, cwd: string, command: string, timeoutSec: number, root?: string): Promise<CommandResult> {
    return this.cmds.run({ logFile: cur.logFile, cwd, command, timeoutSec, signal: cur.ctl.signal, ...(root !== undefined && root !== cwd ? { root } : {}), ...(cur.target !== undefined ? { base: cur.target } : {}) })
  }
}

const whereOf = (u: { path?: string }): string => (u.path === undefined ? '主仓库' : `子仓库 ${u.path}`)

function violationNote(violations: readonly Violation[], opinions: readonly string[]): string {
  const items = violations.map((v) => `违背用户决定：“${v.quote}”（${v.origin}）；违背处：${v.file}:${v.line}；${v.explanation}`)
  return [...items, ...opinions.map((o) => `其他意见：${o}`)].join('\n')
}

const flakyMessage = (what: string, command: string, output: string): string =>
  `${FLAGSHIP_EVENT} ${what} 的检查偶发失败，重跑后通过，已照常继续。命令：${command}\n请判断要不要建任务修它。第一次失败的输出末尾：\n${tail(output.trim(), 1500)}`
