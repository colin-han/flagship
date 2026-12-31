import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_NIGHTLY_AT,
  blockingFixes,
  blockingFixesText,
  fullTestPassed,
  lastDue,
  openTestFixes,
  phaseOfReason,
  reasonsText,
  releaseMarkerContent,
  resultText,
  type FullTestCurrent,
  type FullTestReason,
  type FullTestResult,
  type FullTestView
} from '../../shared/fullTest'
import type { AppMergeLog } from '../../shared/appMerge'
import type { FullTestCommand, FullTestConfig } from '../../shared/mergeChecks'
import { fillFiles } from '../../shared/review/quickChange'
import type { Task } from '../../shared/types'
import type { GitResult } from '../artifacts/artifactGit'
import { killLeftover } from '../review/leftoverProcess'
import { LoggedCommands, tail, type CommandResult, type ExecCommand } from '../review/loggedCommands'
import { RunProgress, addHistory, readHistory, stepKey } from '../review/mergeProgress'
import { namesOf, rerunFailed, type TestFailure } from '../review/rerunFailed'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import type { BoardStore } from '../store/boardStore'
import type { NewEvent } from '../store/eventLog'
import type { AutoRelease } from './autoRelease'
import { blameTests, type BlameService } from './blameService'
import type { FullTestDir } from './fullTestDir'
import { takeStressMigrationNotice } from './stressMigration'
import { asObject, keptCounter, maxNumber, readDataFile, saveCounter } from '../store/dataFile'

/**
 * 全量测试（docs/requirements/merge-checks.md §6）：在单独的目录里固定测主工作分支的一个提交，合并照常进行。
 *
 * - 触发：每晚到点、阶段的任务全部结束后、用户手动。同时只跑一次，期间的重复触发并进来。
 * - 失败的测试在同一提交上重跑一次：仍失败 = 稳定失败，建 P0 修复任务；通过 = 偶发，建 P2 任务。
 *   已有没做完的任务在修同样的测试时，只追加进展。
 * - 稳定失败没修好时，在 git 公共目录写标记文件，发布脚本据此拒绝发布。
 *
 * 每晚那次通过后请求自动发布（autoRelease.ts）。
 * `full-test.json` 记着正在跑的、排着的和上次的结果；app 重启后没跑完的重新跑。
 */

export const FULL_TEST_FILE = 'full-test.json'
const HISTORY_FILE = 'full-test-history.json'
const PROC_FILE = 'full-test-proc.json'
/** 发布拦截标记，发布脚本读它 */
export const RELEASE_BLOCK_FILE = 'flagship-release-blocked'
/** 旧文件名：项目里还没更新的发布脚本只认它，两个一起写 */
export const LEGACY_BLOCK_FILE = 'flagship-stress-pending'
/** 每条命令的时长上限：完整的端到端测试可能很久。 */
export const COMMAND_TIMEOUT_SEC = 2 * 60 * 60
/** 因环境问题没跑成，隔这么久再试。 */
export const RETRY_MS = 30 * 60_000
/** 修复任务正文里保留的输出末尾字符数 */
const FIX_OUTPUT_TAIL = 4000
const KEEP_RUNS = 40

interface State {
  seq: number
  running?: { n: number; commit: string; startedAt: string; reasons: FullTestReason[] }
  /** 排着、还没开始的 */
  pending?: FullTestReason[]
  last?: FullTestResult
  /** 上次通过的那一次 */
  passed?: { n: number; commit: string }
  /** 为某个阶段跑、并且通过的提交 */
  phases?: Record<string, string>
  /** 上次通过的提交；passed 作废后仍留着，查失败是谁引起的要用 */
  good?: string
  /** 最近完整跑完的几次用了多久，考核验证 agent 要用 */
  runs?: { at: string; ms: number }[]
  /** 用户取消了阶段完成前的测试，或失败是环境问题：在这个提交上不再自动跑 */
  held?: string
  /** held 是因为环境问题 */
  heldByEnvironment?: true
  /** 每晚运行：现在的时间设置，和已经处理过的到点时刻 */
  nightly?: { at: string; due: string }
  /** 没能跑起来，已经告诉过用户 */
  errorTold?: true
}

export interface FullTestDeps {
  /** 项目数据目录 */
  dir: string
  board: BoardStore
  appendEvent: (e: NewEvent) => Promise<unknown>
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  repo: () => { path: string; mainBranch: string }
  config: () => FullTestConfig | undefined
  workdir: Pick<FullTestDir, 'prepare' | 'clean' | 'locate'>
  exec: ExecCommand
  /** 本机计算资源被独占时的说明 */
  busy: () => string | undefined
  notifyUser: (text: string, ref?: string) => Promise<void>
  onChange: () => void
  /** 每晚通过后的自动发布（TK-686） */
  release?: Pick<AutoRelease, 'request' | 'tick' | 'working' | 'unavailable'>
  /** 查稳定失败是谁引起的（TK-688） */
  blame?: Pick<BlameService, 'enqueue' | 'next' | 'recover' | 'step'>
  /** 改进验证 agent 的 memory（TK-688） */
  coach?: { readonly step: string | undefined; next: (signal: AbortSignal) => Promise<boolean> }
  appActor: string
  now: () => number
  log: (m: string) => void
}

type Stop = 'stop' | 'cancel' | 'busy'

interface Current extends FullTestCurrent {
  ctl: AbortController
  why?: Stop
  logFile: string
  run: RunProgress
}

interface Outcome {
  stable: TestFailure[]
  flaky: TestFailure[]
  /** 没有命令超时：超时的命令后面没跑到的测试没有结果，不能算「全部通过」（TK-691） */
  complete: boolean
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const uniq = <T>(list: readonly T[]): T[] => [...new Set(list)]
const clock = (ms: number): string => new Date(ms).toTimeString().slice(0, 5)

export class FullTestService {
  private started = false
  private state: State = { seq: 0 }
  private loading: Promise<void> | undefined
  private cur: Current | undefined
  private flight: Promise<void> | undefined
  /** 正在归因或改进 memory */
  private side: AbortController | undefined
  private retryAt = 0
  private error: string | undefined
  private lastLog: { title: string; file: string } | undefined
  private lastMarker: string | null | undefined = null
  /** 上次同步标记时没修好的任务：只有它们的变化才需要重新同步 */
  private tracked = new Set<string>()
  private readonly cmds: LoggedCommands

  constructor(private readonly d: FullTestDeps) {
    this.cmds = new LoggedCommands({ logDir: join(d.dir, 'logs', 'full-test'), procFile: join(d.dir, PROC_FILE), exec: d.exec })
  }

  // ---------- 生命周期 ----------

  /** 打开项目时调用：结束残余进程，上次没跑完的重新排上。 */
  async start(): Promise<void> {
    if (this.started) return
    await this.stopped()
    await this.load()
    const dir = await this.d.workdir.locate()
    if (dir !== undefined) await killLeftover(join(this.d.dir, PROC_FILE), dir)
    await this.d.blame?.recover(dir)
    const { running } = this.state
    if (running) {
      await this.cleanUp()
      await this.save((s) => {
        delete s.running
        s.pending = uniq([...running.reasons, ...(s.pending ?? [])])
      })
      await this.event(`全量测试 #${running.n} 上次没跑完（app 退出），重新跑`)
    }
    const notice = await takeStressMigrationNotice(this.d.dir, (text) => this.d.notifyUser(text))
    if (notice) this.d.log('[全量测试] 已说明压力段改为全量测试')
    await this.syncMarker()
    this.started = true
    await this.tick()
  }

  /** 停下（项目关闭、app 退出）：结束正在执行的命令，下次打开时重新跑。 */
  stop(): void {
    this.started = false
    this.side?.abort()
    this.abort('stop')
  }

  async stopped(): Promise<void> {
    while (this.flight) await this.flight
  }

  /** 正在跑：项目不能算空闲。 */
  get working(): boolean {
    return this.cur !== undefined || this.side !== undefined || this.d.release?.working === true
  }

  get current(): FullTestCurrent | undefined {
    if (!this.cur) return undefined
    const { n, commit, reasons, step, command, startedAt, run } = this.cur
    const progress = run.snapshot()
    return { n, commit, reasons, step, startedAt, ...(command !== undefined ? { command } : {}), ...(progress ? { progress } : {}) }
  }

  // ---------- 触发 ----------

  /** 设置或看板变了：让界面重新取状态。 */
  refresh(): void {
    this.d.onChange()
  }

  /** 定时调用：每晚到点、错过的补跑，以及等待的原因有没有解除。 */
  async tick(): Promise<void> {
    if (!this.started) return
    await this.load()
    await this.checkNightly()
    this.kick()
    await this.d.release?.tick()
  }

  private async checkNightly(): Promise<void> {
    const cfg = this.d.config()
    const at = cfg?.nightly ? (cfg.nightlyAt ?? DEFAULT_NIGHTLY_AT) : undefined
    const prev = this.state.nightly
    if (at === undefined) {
      if (prev) await this.save((s) => void delete s.nightly)
      return
    }
    const due = lastDue(at, this.d.now()).toISOString()
    // 刚打开或刚改时间：从下一次到点算起
    if (prev?.at !== at) return this.save((s) => void (s.nightly = { at, due }))
    if (due <= prev.due) return
    const head = await this.head()
    const unchanged = head !== undefined && this.state.passed?.commit === head
    await this.save((s) => {
      s.nightly = { at, due }
      if (!unchanged) this.add(s, 'nightly')
    })
    if (unchanged) {
      await this.event(`每晚全量测试跳过：${this.d.repo().mainBranch} 从上次通过到现在没有变化`)
      // 白天已经测过的提交，也算这一晚通过
      await this.d.release?.request(head)
    }
  }

  /** 用户手动开始；正在跑就并进去。 */
  async runNow(): Promise<void> {
    await this.load()
    if (!this.d.config()) throw new Error('项目没有设置全量测试命令（项目设置 → 合并检查）')
    this.retryAt = 0
    await this.save((s) => {
      this.add(s, 'manual')
      delete s.held
      delete s.heldByEnvironment
    })
    this.kick()
    this.d.onChange()
  }

  /** 用户取消正在跑的或排着的。 */
  async cancel(): Promise<void> {
    await this.load()
    if (!this.cur && !this.state.pending?.length) throw new Error('没有在运行全量测试')
    const held = this.cur?.commit ?? (await this.head())
    await this.save((s) => {
      delete s.pending
      if (held !== undefined) s.held = held
      delete s.heldByEnvironment
    })
    this.abort('cancel')
    this.d.onChange()
  }

  /** 本机计算资源要让出：停下，等回到共享后重新跑。 */
  yieldResource(): void {
    this.side?.abort()
    this.abort('busy')
  }

  private abort(why: Stop): void {
    if (!this.cur || this.cur.why !== undefined) return
    this.cur.why = why
    this.cur.ctl.abort()
  }

  /** 正在跑就并进去，否则排上。 */
  private add(s: State, reason: FullTestReason): void {
    if (this.cur && this.cur.why === undefined && s.running) {
      this.cur.reasons = s.running.reasons = uniq([...s.running.reasons, reason])
    } else s.pending = uniq([...(s.pending ?? []), reason])
  }

  /**
   * 阶段能不能完成：全部改动都在一次通过的全量测试里。能完成返回 undefined；不能时返回原因，需要的话排上一次。
   * 没设全量测试命令的项目不受影响。
   */
  async phaseBlock(phaseId: string): Promise<string | undefined> {
    if (!this.d.config()) return undefined
    await this.load()
    const head = await this.head()
    if (head === undefined) return '读不到主工作分支的提交'
    const tasks = await this.d.board.listTasks()
    // 放行前先看有没有没修好的稳定失败：同一提交上通过过，也不能完成阶段（TK-691）
    if (blockingFixes(tasks).length === 0) {
      if (this.state.passed?.commit === head) return undefined
      const at = this.state.phases?.[phaseId]
      if (at !== undefined && (await this.contains(at, tasks, phaseId))) return undefined
    }
    const reason: FullTestReason = `phase:${phaseId}`
    if (this.cur && this.cur.why === undefined) {
      // 正在测的提交缺这个阶段的改动时，跑完再来一次
      if (!this.cur.reasons.includes(reason) && (await this.contains(this.cur.commit, tasks, phaseId))) await this.save((s) => this.add(s, reason))
      return '全量测试正在运行，通过后才能完成阶段'
    }
    const fixes = blockingFixes(tasks)
    if (fixes.length > 0) {
      await this.d.board.assignTasksToPhase(phaseId, fixes.map((t) => t.id), this.d.appActor)
      return `${blockingFixesText(tasks)}。修好后会再跑一次全量测试，通过后才能完成阶段`
    }
    if (this.state.held === head && this.state.heldByEnvironment) return '上次全量测试的失败是环境问题：处理好后在左栏「全量测试」里开始，通过后才能完成阶段'
    if (this.state.held === head) return '全量测试被取消了：在左栏「全量测试」里开始，通过后才能完成阶段'
    if (!this.state.pending?.includes(reason)) await this.save((s) => this.add(s, reason))
    this.kick()
    return '阶段完成前要先通过一次全量测试，已经安排运行'
  }

  /** 阶段里合入主工作分支的改动都在 commit 里。子任务随父任务合入，不单独看。 */
  private async contains(commit: string, tasks: readonly Task[], phaseId: string): Promise<boolean> {
    for (const t of tasks) {
      if (t.phase !== phaseId || t.parentId !== undefined || t.mergeCommit === undefined) continue
      if ((await this.git(['merge-base', '--is-ancestor', t.mergeCommit, commit])).code !== 0) return false
    }
    return true
  }

  // ---------- 状态 ----------

  async view(): Promise<FullTestView> {
    await this.load()
    const cfg = this.d.config()
    const { current } = this
    const waiting = current ? undefined : this.waiting()
    const followUp = this.side && (this.d.blame?.step ?? this.d.coach?.step)
    const since = this.state.passed && (await this.mergedSince(this.state.passed.commit))
    const releaseUnavailable = await this.d.release?.unavailable()
    return {
      ...(releaseUnavailable !== undefined ? { releaseUnavailable } : {}),
      configured: cfg !== undefined,
      everPassed: this.state.passed !== undefined,
      ...(cfg?.nightly ? { nightlyAt: cfg.nightlyAt ?? DEFAULT_NIGHTLY_AT } : {}),
      ...(current ? { current } : {}),
      ...(waiting !== undefined ? { waiting } : {}),
      ...(followUp !== undefined ? { followUp } : {}),
      ...(this.state.last ? { last: this.state.last } : {}),
      ...(since ? { mergedSincePass: since.length } : {})
    }
  }

  async log(): Promise<AppMergeLog | undefined> {
    const l = this.cur ? { title: `#${this.cur.n}`, file: this.cur.logFile } : this.lastLog
    return l && { title: l.title, ...(await this.cmds.view(l.file)) }
  }

  /** 排着、但现在不能开始的原因。 */
  private waiting(): string | undefined {
    if (!this.state.pending?.length) return undefined
    const busy = this.d.busy()
    if (busy !== undefined) return `${busy}，结束后再跑`
    if (this.retryAt > this.d.now()) return `没能跑起来（${this.error ?? ''}），${clock(this.retryAt)} 再试`
    return undefined
  }

  /** commit 之后合入主工作分支的任务（子任务随父任务算）；算不出来返回 undefined。 */
  private async mergedSince(commit: string, until?: string): Promise<Task[] | undefined> {
    const r = await this.git(['rev-list', `${commit}..${until ?? `refs/heads/${this.d.repo().mainBranch}`}`])
    if (r.code !== 0) return undefined
    const commits = new Set(r.stdout.split('\n'))
    return (await this.d.board.listTasks()).filter((t) => t.parentId === undefined && t.mergeCommit !== undefined && commits.has(t.mergeCommit))
  }

  private git(args: readonly string[]): Promise<GitResult> {
    return this.d.git(this.d.repo().path, args)
  }

  private async head(): Promise<string | undefined> {
    const r = await this.git(['rev-parse', '--verify', '--quiet', `refs/heads/${this.d.repo().mainBranch}^{commit}`])
    return r.code === 0 ? r.stdout.trim() : undefined
  }

  private load(): Promise<void> {
    this.loading ??= (async () => {
      const file = join(this.d.dir, FULL_TEST_FILE)
      const saved = (await readDataFile(file, asObject, (raw) => saveCounter(file, maxNumber(raw, /"seq":\s*(\d+)/g)))) as Partial<State> | undefined
      this.state = { ...saved, seq: await keptCounter(file, saved?.seq ?? 0) }
    })().catch((e: unknown) => {
      this.loading = undefined
      throw e
    })
    return this.loading
  }

  private async save(fn: (s: State) => void): Promise<void> {
    fn(this.state)
    const file = join(this.d.dir, FULL_TEST_FILE)
    await saveCounter(file, this.state.seq)
    await withLock(`${file}.lock`, () => writeFileAtomic(file, JSON.stringify(this.state, null, 2)))
  }

  private event(text: string, ref?: string): Promise<unknown> {
    return this.d.appendEvent({ actor: this.d.appActor, kind: 'full_test', text, ...(ref !== undefined ? { ref } : {}) })
  }

  // ---------- 运行 ----------

  private kick(): void {
    // 有全量测试要跑：归因和改进 memory 先让开
    if (this.side && this.state.pending?.length && this.waiting() === undefined) this.side.abort()
    if (!this.started || this.flight) return
    this.flight = (async () => {
      while ((await this.next()) || (await this.followUp()));
    })()
      .catch((e: unknown) => this.d.log(`[全量测试] 出错：${errText(e)}`))
      .finally(() => {
        this.flight = undefined
      })
  }

  /** 没有全量测试要跑时：先查失败是谁引起的，再改进验证 agent 的 memory。每次做一件；没有可做的返回 false。 */
  private async followUp(): Promise<boolean> {
    const { blame, coach } = this.d
    if (!this.started || this.d.busy() !== undefined || (!blame && !coach)) return false
    const ctl = (this.side = new AbortController())
    try {
      const found = await blame?.next(ctl.signal)
      if (found) {
        if (found.environment !== undefined && found.environment === (await this.head())) {
          await this.save((s) => {
            s.held = found.environment
            s.heldByEnvironment = true
          })
        }
        await this.syncMarker()
        return true
      }
      return (await coach?.next(ctl.signal)) === true
    } catch (e) {
      // 让路的：有全量测试要跑就接着跑它，否则等下次定时检查
      if (ctl.signal.aborted) return this.started && this.d.busy() === undefined && (this.state.pending?.length ?? 0) > 0
      this.d.log(`[全量测试] 归因或改进 memory 出错：${errText(e)}`)
      return false
    } finally {
      this.side = undefined
      this.d.onChange()
    }
  }

  /** 最近完整跑完的几次用了多久。 */
  async fullRuns(): Promise<readonly { at: string; ms: number }[]> {
    await this.load()
    return this.state.runs ?? []
  }

  /** 跑一次；没有可跑的返回 false。 */
  private async next(): Promise<boolean> {
    const pending = this.state.pending ?? []
    if (!this.started || pending.length === 0) return false
    const cfg = this.d.config()
    if (!cfg) {
      await this.save((s) => void delete s.pending)
      return false
    }
    if (this.waiting() !== undefined) return false
    const commit = await this.head()
    if (commit === undefined) throw new Error('读不到主工作分支的提交')
    if (this.state.passed?.commit === commit && !pending.includes('manual')) {
      await this.save((s) => {
        delete s.pending
        this.notePhases(s, pending, commit)
      })
      await this.event(`全量测试跳过（${reasonsText(pending)}）：这个提交已经通过`)
      if (pending.includes('nightly')) await this.d.release?.request(commit)
      return true
    }
    await this.execute(cfg, commit)
    return true
  }

  private async execute(cfg: FullTestConfig, commit: string): Promise<void> {
    const n = this.state.seq + 1
    const startedAt = this.d.now()
    const history = await readHistory(join(this.d.dir, HISTORY_FILE))
    const reasons = this.state.pending ?? []
    if (!this.started || reasons.length === 0) return // 刚被停下或取消
    const cur: Current = { n, commit, reasons, step: '准备目录', startedAt, ctl: new AbortController(), logFile: this.cmds.path(`full-${startedAt}-${n}.log`), run: new RunProgress(history, this.d.now) }
    this.cur = cur
    try {
      await this.save((s) => {
        s.seq = n
        s.running = { n, commit, startedAt: new Date(startedAt).toISOString(), reasons }
        delete s.pending
        delete s.held
        delete s.heldByEnvironment
      })
      this.d.onChange()
      await this.event(`开始全量测试 #${n}（${reasonsText(reasons)}）：${this.short(commit)}`)
      await this.cmds.open(`full-${startedAt}-${n}.log`)
      const dir = await this.d.workdir.prepare(commit, cur.ctl.signal)
      const outcome = await this.runCommands(cur, dir, cfg.commands)
      this.alive(cur)
      this.step(cur, '记录结果', undefined)
      await this.finish(cur, cfg, outcome)
      if (outcome.stable.length === 0) await withLock(`${join(this.d.dir, HISTORY_FILE)}.lock`, () => addHistory(join(this.d.dir, HISTORY_FILE), cur.run.samples())).catch((e: unknown) => this.d.log(`[全量测试] 记录耗时失败：${errText(e)}`))
    } catch (e) {
      await this.interrupted(cur, e)
    } finally {
      this.lastLog = { title: `#${n}`, file: cur.logFile }
      // app 退出时留给下次打开清理
      if (cur.why !== 'stop') await this.cleanUp()
      this.cur = undefined
      this.d.onChange()
    }
  }

  private short(commit: string): string {
    return `${this.d.repo().mainBranch} ${commit.slice(0, 7)}`
  }

  private async cleanUp(): Promise<void> {
    await this.d.workdir.clean().catch((e: unknown) => this.d.log(`[全量测试] 清理目录失败：${errText(e)}`))
  }

  private alive(cur: Current): void {
    cur.ctl.signal.throwIfAborted()
  }

  private step(cur: Current, step: string, key: string | undefined, command?: string): void {
    this.alive(cur)
    cur.run.enter(key)
    cur.step = step
    if (command === undefined) delete cur.command
    else cur.command = command
    this.d.onChange()
  }

  /** 没跑完：被停下，或环境有问题。 */
  private async interrupted(cur: Current, e: unknown): Promise<void> {
    if (cur.why === 'stop') return // 状态留着，下次打开时重新跑
    if (cur.why === 'cancel') {
      await this.save((s) => void delete s.running)
      await this.event(`全量测试 #${cur.n} 已取消`)
      return
    }
    await this.save((s) => {
      delete s.running
      s.pending = uniq([...cur.reasons, ...(s.pending ?? [])])
    })
    if (cur.why === 'busy') {
      await this.event(`全量测试 #${cur.n} 停下：本机计算资源要让出，之后重新跑`)
      return
    }
    this.error = errText(e)
    this.retryAt = this.d.now() + RETRY_MS
    this.d.log(`[全量测试] #${cur.n} 没能跑起来：${this.error}`)
    await this.event(`全量测试 #${cur.n} 没能跑起来：${this.error}`)
    if (this.state.errorTold) return
    await this.d.notifyUser(`全量测试没能跑起来：${this.error}。每 ${RETRY_MS / 60_000} 分钟再试一次，处理好后也可以在左栏「全量测试」里马上开始。`)
    await this.save((s) => void (s.errorTold = true))
  }

  private async runCommands(cur: Current, dir: string, commands: readonly FullTestCommand[]): Promise<Outcome> {
    const keys = commands.map((c) => stepKey('full', '', c.run))
    cur.run.setPlan(keys)
    const out: Outcome = { stable: [], flaky: [], complete: true }
    for (const [i, c] of commands.entries()) {
      const label = `第 ${i + 1}/${commands.length} 条`
      this.step(cur, label, keys[i], c.run)
      const exec = async (command: string): Promise<CommandResult> => {
        const r = await this.cmds.run({ logFile: cur.logFile, cwd: dir, command, timeoutSec: COMMAND_TIMEOUT_SEC, signal: cur.ctl.signal })
        this.alive(cur)
        return r
      }
      const first = await exec(c.run)
      if (first.ok) continue
      const template = c.retry
      const r = await rerunFailed({
        command: c.run,
        first,
        retry: template === undefined ? undefined : (files) => fillFiles(template, files),
        exec: (command) => {
          cur.run.fail()
          this.step(cur, `${label}：重跑失败的`, command === c.run ? keys[i] : undefined, command)
          return exec(command)
        }
      })
      out.stable.push(...r.stable)
      out.flaky.push(...r.flaky)
      // 超时：这条命令后面没跑到的测试没有结果，这次不足以判断它们通过了（TK-691）
      if (r.timedOut) out.complete = false
    }
    return out
  }

  // ---------- 结果 ----------

  private notePhases(s: State, reasons: readonly FullTestReason[], commit: string): void {
    for (const r of reasons) {
      const id = phaseOfReason(r)
      if (id !== undefined) s.phases = { ...s.phases, [id]: commit }
    }
  }

  /** 这个提交后来又没通过：以前的通过记录作废，阶段完成前和每晚都要重跑（TK-693）。 */
  private forgetPassed(s: State, commit: string): void {
    if (s.passed?.commit === commit) delete s.passed
    if (s.phases) s.phases = Object.fromEntries(Object.entries(s.phases).filter(([, at]) => at !== commit))
  }

  private async finish(cur: Current, cfg: FullTestConfig, o: Outcome): Promise<void> {
    const { n, commit } = cur
    const [stable, flaky] = [namesOf(o.stable), namesOf(o.flaky)]
    const fixes = await this.recordFailures(cur, cfg, o)
    const { reasons } = cur
    const result: FullTestResult = { n, commit, at: new Date(this.d.now()).toISOString(), minutes: Math.max(0, Math.round((this.d.now() - cur.startedAt) / 60_000)), reasons, stable, flaky }
    const passed = fullTestPassed(result)
    if (!passed) {
      const open = blockingFixes(await this.d.board.listTasks()).map((t) => t.id)
      for (const r of reasons) {
        const phase = phaseOfReason(r)
        if (phase !== undefined && open.length > 0) await this.d.board.assignTasksToPhase(phase, open, this.d.appActor)
      }
    }
    await this.save((s) => {
      delete s.running
      delete s.errorTold
      s.last = result
      if (o.complete) s.runs = [...(s.runs ?? []), { at: result.at, ms: this.d.now() - cur.startedAt }].slice(-KEEP_RUNS)
      if (passed) {
        s.good = commit
        s.passed = { n, commit }
        this.notePhases(s, reasons, commit)
      } else {
        this.forgetPassed(s, commit)
      }
    })
    const made = fixes.length > 0 ? `。处理任务：${fixes.join('、')}` : ''
    await this.event(`全量测试 #${n}（${reasonsText(reasons)}）${resultText(result)}，用时 ${result.minutes} 分钟，${this.short(commit)}${made}`, fixes[0])
    await this.syncMarker()
    if (passed && reasons.includes('nightly')) await this.d.release?.request(commit)
    // 每晚和阶段完成前的只在没通过时说；手动开始的，结果都告诉用户
    if (!passed) await this.d.notifyUser(`全量测试没通过（${reasonsText(reasons)}，${this.short(commit)}）：稳定失败 ${stable.length} 个${flaky.length > 0 ? `，偶发失败 ${flaky.length} 个` : ''}${made}。稳定失败修好前不能发布。`, fixes[0])
    else if (reasons.includes('manual')) await this.d.notifyUser(`全量测试${resultText(result)}（${this.short(commit)}，用时 ${result.minutes} 分钟）${made}。`)
  }

  /** 新的失败建任务，已有任务在修的只追加进展；返回涉及的任务号，稳定失败的在前。 */
  private async recordFailures(cur: Current, cfg: FullTestConfig, o: Outcome): Promise<string[]> {
    const { n } = cur
    const tasks = await this.d.board.listTasks()
    const [openStable, openFlaky] = [openTestFixes(tasks, 'stable'), openTestFixes(tasks, 'flaky')]
    const [stable, flaky] = [namesOf(o.stable), namesOf(o.flaky)]
    const ownerOf = (name: string, list: readonly Task[]): string | undefined => list.find((t) => t.testFix?.tests.includes(name))?.id
    const notes = new Map<string, string[]>()
    const fresh = (names: readonly string[], list: readonly Task[], what: string): string[] =>
      names.filter((x) => {
        const id = ownerOf(x, list)
        if (id !== undefined) notes.set(id, [...(notes.get(id) ?? []), `${x}（${what}）`])
        return id === undefined
      })
    const newStable = fresh(stable, openStable, '仍失败')
    const newFlaky = fresh(flaky, [...openStable, ...openFlaky], '偶发失败')
    for (const [id, items] of notes) {
      await this.d.board.editTask(id, this.d.appActor, `全量测试 #${n}（${this.short(cur.commit)}）：${items.join('；')}`, (t) => {
        if (t.testFix && t.testFix.tests.some((x) => stable.includes(x))) delete t.testFix.passed
      })
    }
    // 没做完、但测试已经都通过的：不再拦住发布
    const failing = new Set([...stable, ...flaky])
    if (o.complete) {
      for (const t of openStable) {
        if (t.testFix?.passed !== undefined || t.testFix?.tests.some((x) => failing.has(x))) continue
        await this.d.board.editTask(t.id, this.d.appActor, `全量测试 #${n}（${this.short(cur.commit)}）里这些测试都通过了，不再拦住发布；确认不需要再改就可以结束本任务`, (x) => {
          if (x.testFix) x.testFix.passed = n
        })
      }
    }
    const since = this.state.passed ? await this.mergedSince(this.state.passed.commit, cur.commit) : undefined
    const create = async (kind: 'stable' | 'flaky', names: string[], failures: readonly TestFailure[]): Promise<string[]> => {
      if (names.length === 0) return []
      const t = await this.d.board.createTask({
        title: fixTitle(kind, names),
        body: fixBody({ kind, n, commit: cur.commit, branch: this.d.repo().mainBranch, names, failures, passed: this.state.passed, since, commands: cfg.commands, log: cur.logFile }),
        priority: kind === 'stable' ? 'P0' : 'P2',
        level: kind === 'stable' ? 2 : 3,
        createdBy: this.d.appActor,
        testFix: { kind, run: n, tests: names }
      })
      const good = this.state.good ?? this.state.passed?.commit
      if (kind === 'stable') await this.d.blame?.enqueue({ fixId: t.id, ...(good !== undefined ? { good } : {}), bad: cur.commit, tests: blameTests(names, failures, cfg.commands) })
      return [t.id]
    }
    return uniq([...(await create('stable', newStable, o.stable)), ...notes.keys(), ...(await create('flaky', newFlaky, o.flaky))])
  }

  // ---------- 发布拦截 ----------

  affects(taskId: string): boolean {
    return this.tracked.has(taskId)
  }

  /** 任务变化后调用：没修好的任务结束了，就解除发布拦截。 */
  async syncMarker(): Promise<void> {
    try {
      const tasks = await this.d.board.listTasks()
      this.tracked = new Set(blockingFixes(tasks).map((t) => t.id))
      const content = releaseMarkerContent(tasks)
      if (content === this.lastMarker) return
      const r = await this.git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
      if (r.code !== 0) return
      for (const name of [RELEASE_BLOCK_FILE, LEGACY_BLOCK_FILE]) {
        const file = join(r.stdout.trim(), name)
        if (content === undefined) await unlink(file).catch(() => undefined)
        else await writeFileAtomic(file, content)
      }
      this.lastMarker = content
    } catch (e) {
      this.d.log(`[全量测试] 同步发布拦截标记失败：${errText(e)}`)
    }
  }
}

function fixTitle(kind: 'stable' | 'flaky', names: readonly string[]): string {
  const first = names[0].length > 60 ? `${names[0].slice(0, 60)}…` : names[0]
  return `${kind === 'stable' ? '修复全量测试的失败' : '修复偶发失败的测试'}：${first}${names.length > 1 ? ` 等 ${names.length} 个` : ''}`
}

function fixBody(x: {
  kind: 'stable' | 'flaky'
  n: number
  commit: string
  branch: string
  names: readonly string[]
  failures: readonly TestFailure[]
  passed: { n: number; commit: string } | undefined
  since: readonly Task[] | undefined
  commands: readonly FullTestCommand[]
  log: string
}): string {
  const stable = x.kind === 'stable'
  const mine = x.failures.filter((f) => f.names.some((t) => x.names.includes(t)))
  const range = x.passed
    ? `上次通过：#${x.passed.n}（${x.passed.commit.slice(0, 7)}）。之后合入的任务：${x.since === undefined ? '查不到' : x.since.map((t) => `${t.id}（${t.mergeCommit?.slice(0, 7) ?? ''}）`).join('、') || '无'}`
    : '之前还没有通过过，没有可以比较的提交'
  return [
    '## 背景',
    '',
    `全量测试 #${x.n} 在 ${x.branch} 的 ${x.commit.slice(0, 7)} 上失败，${stable ? '在同一提交上重跑仍然失败。修好前不能发布，阶段也不能完成。' : '在同一提交上重跑后通过，属于偶发，不影响发布。'}`,
    '',
    ...x.names.map((t) => `- ${t}`),
    '',
    range,
    '',
    `完整输出：\`${x.log}\``,
    ...mine.flatMap((f) => ['', `\`${f.command}\` 的输出末尾：`, '', '```', tail(f.output.trim(), FIX_OUTPUT_TAIL).replace(/```/g, "'''"), '```']),
    '',
    '## 要做什么',
    '',
    stable ? `在最新的 ${x.branch} 上复现，查清是哪个任务的改动引起的，写进进展记录，再修代码或测试。app 也会自动查，查完把结果写进进展记录。不要靠跳过或删除测试来通过。` : '查清为什么时好时坏（时序、共享状态、依赖真实耗时等），修好测试或产品代码。不要靠加重试或延长等待来掩盖。',
    '',
    '## 验收条件',
    '',
    '- 上面的测试重复运行都能通过，进展记录里写明原因',
    `- 相关命令：${uniq(mine.map((f) => x.commands.find((c) => c.run === f.command)?.run ?? f.command)).map((c) => `\`${c}\``).join('、')}`
  ].join('\n')
}
