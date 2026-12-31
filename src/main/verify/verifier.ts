import { join } from 'node:path'
import type { AppMergeLog } from '../../shared/appMerge'
import { openTestFixes } from '../../shared/fullTest'
import { tierOf, type MergeChecks, type VerifyConfig } from '../../shared/mergeChecks'
import { truncateCheckOutput } from '../../shared/rejection'
import { fillFiles } from '../../shared/review/quickChange'
import type { Task } from '../../shared/types'
import { verifyDuration, type TaskVerifyView, type VerifyCurrent, type VerifyPick, type VerifyRecord, type VerifyRun, type VerifySkip, type VerifyUsage, type VerifyView } from '../../shared/verify'
import type { GitResult } from '../artifacts/artifactGit'
import type { FullTestDir } from '../fullTest/fullTestDir'
import { collectEvidence } from '../review/decisionEvidence'
import { killLeftover } from '../review/leftoverProcess'
import { LoggedCommands, tail, type CommandResult, type ExecCommand } from '../review/loggedCommands'
import { namesOf, rerunFailed, type TestFailure } from '../review/rerunFailed'
import { filesOfTests } from '../review/testFailures'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import type { BoardStore } from '../store/boardStore'
import type { EventLog } from '../store/eventLog'
import { mergedCommit } from './mergedCommit'
import { listTests, parseReference, resolveSelection, staleTests } from './selection'
import type { TestSelector } from './testSelector'
import { asArray, asObject, keptCounter, maxNumber, readDataFile, saveCounter } from '../store/dataFile'

/**
 * 合并前验证（docs/requirements/verification-agent.md 第 2 节，docs/requirements/merge-checks.md §7）。
 *
 * 任务请求合并后、进入合并队列之前：在单独的目录里检出「任务分支合到目标分支当时的提交上」的结果，
 * 验证 agent 选测试，app 运行。不占合并目录，合并照常进行；一次验证一个任务。
 *
 * - 队列由合并器给（setQueue），合并器用 {@link Verifier.gate} 决定一个任务能不能合、按哪套命令检查。
 * - 结论跟着任务分支的提交走：分支有新提交就重新验证；目标分支前进不影响。
 * - 选测试没做成（出错、超时、选了不存在的测试）或目录用不了：改跑完整的合并检查，并告诉用户。
 */

export const VERIFY_FILE = 'verify.json'
export const VERIFY_RECORDS_FILE = 'verify-records.json'
const PROC_FILE = 'verify-proc.json'
/** 每条测试命令的时长上限。 */
export const VERIFY_COMMAND_TIMEOUT_SEC = 60 * 60
/** 列参考测试的命令只是帮忙，不等太久。 */
const REFERENCE_TIMEOUT_SEC = 5 * 60
/** 选测试遇到网络、限额等问题时，隔这么久再试；用完就改跑完整检查。 */
export const SELECT_RETRY_MS: readonly number[] = [30_000, 120_000]
const KEEP_RECORDS = 300
const KEEP_RECORD_BYTES = 4 * 1024 * 1024
const FLAKY_OUTPUT_TAIL = 4000

/** passed：合并时只跑必跑命令；normal：按原来的合并检查；pending：还没验证，先不合。 */
export type VerifyGate = 'passed' | 'normal' | 'pending'

interface State {
  seq: number
  /** 正在验证；app 重启后据此清理 */
  running?: string
  /** 验证过的结论，按任务分支的提交记；任务离开待合并后删掉 */
  marks: Record<string, { head: string; gate: 'passed' | 'normal' }>
}

export interface VerifierDeps {
  /** 项目数据目录 */
  dir: string
  board: BoardStore
  events: EventLog
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  repo: () => { path: string; mainBranch: string }
  /** 打开了「app 自动合并」和合并前验证时的设置 */
  checks: () => (MergeChecks & { verify: VerifyConfig }) | undefined
  workdir: Pick<FullTestDir, 'prepare' | 'clean' | 'locate'>
  exec: ExecCommand
  select: TestSelector
  memory: () => Promise<{ content: string; version: string }>
  /** 现在不能开始的原因（本机计算资源被独占等） */
  blocked: () => string | undefined
  notifyUser: (taskId: string, text: string) => Promise<void>
  onChange: () => void
  appActor: string
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  log: (m: string) => void
}

type Stop = 'stop' | 'cancel' | 'stale' | 'busy' | 'broken'

interface Current extends VerifyCurrent {
  ctl: AbortController
  why?: Stop
  logFile: string
  source?: { branch: string; head: string }
}

/** 这次验证里已经得出的部分。 */
interface Draft {
  base: string
  head: string
  changed: number
  tests: VerifyPick[]
  skipped: VerifySkip[]
  reference: string[]
  runs: VerifyRun[]
  usage: VerifyUsage[]
  memory: string
  selectMs?: number
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const split = (s: string): string[] => s.split('\0').filter((x) => x !== '')

export class Verifier {
  private started = false
  private state: State = { seq: 0, marks: {} }
  private cur: Current | undefined
  private flight: Promise<void> | undefined
  private queue: string[] = []
  private lastLog: { title: string; file: string } | undefined
  /** 验证有了结果（或被取消）：合并器接着处理队列 */
  onDone: () => void = () => undefined
  /** 用户取消，或读不到任务：任务停在待合并，等手动重试 */
  onCancelled: (taskId: string, reason: string) => Promise<void> = async () => undefined
  private readonly cmds: LoggedCommands

  constructor(private readonly d: VerifierDeps) {
    this.cmds = new LoggedCommands({ logDir: join(d.dir, 'logs', 'verify'), procFile: join(d.dir, PROC_FILE), exec: d.exec })
  }

  // ---------- 生命周期（跟着合并器走） ----------

  /** 结束上次残余的进程，清理目录；没做完的会重新验证。 */
  async recover(): Promise<void> {
    await this.stopped()
    this.state = await this.read()
    const dir = await this.d.workdir.locate().catch(() => undefined)
    if (dir !== undefined) await killLeftover(join(this.d.dir, PROC_FILE), dir)
    if (this.state.running === undefined) return
    this.d.log(`[合并前验证] 上次没有做完：${this.state.running}`)
    await this.cleanUp()
    await this.save((s) => void delete s.running)
  }

  start(): void {
    this.started = true
  }

  stop(): void {
    this.started = false
    this.abort('stop')
  }

  async stopped(): Promise<void> {
    while (this.flight) await this.flight
  }

  get on(): boolean {
    return this.d.checks() !== undefined
  }

  /** 正在验证，或有任务等着验证。 */
  get pending(): boolean {
    return this.cur !== undefined || this.queue.length > 0
  }

  get working(): boolean {
    return this.cur !== undefined
  }

  get current(): VerifyCurrent | undefined {
    if (!this.cur) return undefined
    const { taskId, parentId, step, command, startedAt, tests } = this.cur
    return { taskId, step, startedAt, ...(parentId !== undefined ? { parentId } : {}), ...(command !== undefined ? { command } : {}), ...(tests ? { tests } : {}) }
  }

  view(): VerifyView | undefined {
    const current = this.current
    if (!this.on && !current) return undefined
    const waiting = this.queue.length > 0 && !current ? this.d.blocked() : undefined
    return { ...(current ? { current } : {}), queue: this.queue.filter((id) => id !== current?.taskId), ...(waiting !== undefined ? { waiting } : {}) }
  }

  async log(): Promise<AppMergeLog | undefined> {
    const l = this.cur ? { title: this.cur.taskId, file: this.cur.logFile } : this.lastLog
    return l && { title: l.title, ...(await this.cmds.view(l.file)) }
  }

  async taskView(taskId: string): Promise<TaskVerifyView> {
    const last = (await this.records()).findLast((r) => r.taskId === taskId)
    const current = this.cur?.taskId === taskId ? this.current : undefined
    return { ...(current ? { current } : {}), ...(!current && this.queue.includes(taskId) ? { queued: true as const } : {}), ...(last ? { last } : {}) }
  }

  // ---------- 给合并器用 ----------

  /** 待合并的任务现在能不能合；head = 任务分支的提交。 */
  gate(t: Pick<Task, 'id' | 'syncFix'>, head: string | undefined): VerifyGate {
    // 只解决主线冲突的，按同步的检查来
    if (!this.on || head === undefined || t.syncFix) return 'normal'
    const m = this.state.marks[t.id]
    return m?.head === head ? m.gate : 'pending'
  }

  /** 等着验证的任务，按处理的先后；reviewing = 全部待合并的任务，其余的结论不再保留。 */
  async setQueue(ids: readonly string[], reviewing: readonly string[]): Promise<void> {
    this.queue = [...ids]
    const gone = Object.keys(this.state.marks).filter((id) => !reviewing.includes(id))
    if (gone.length > 0) await this.save((s) => gone.forEach((id) => delete s.marks[id]))
    this.kick()
  }

  cancel(taskId: string): void {
    if (this.cur?.taskId !== taskId) throw new Error(`${taskId} 没有在验证`)
    this.abort('cancel')
  }

  /** 本机计算资源要让出：停下，之后重新验证。 */
  yieldResource(): void {
    this.abort('busy')
  }

  /** 正在验证的任务还有没有效：离开待合并、分支有新提交、功能关掉的，停下。 */
  async validate(): Promise<void> {
    const cur = this.cur
    if (!cur) return
    if (!this.on) return this.abort('stale', cur)
    const t = await this.d.board.getTask(cur.taskId)
    if (t.status !== 'review' || (cur.source && (t.branch !== cur.source.branch || (await this.tip(cur.source.branch)) !== cur.source.head))) this.abort('stale', cur)
  }

  // ---------- 队列 ----------

  private kick(): void {
    if (!this.started || this.flight) return
    this.flight = this.pump()
      .catch((e: unknown) => this.d.log(`[合并前验证] 处理队列出错：${errText(e)}`))
      .finally(() => {
        this.flight = undefined
        this.d.onChange()
      })
  }

  private async pump(): Promise<void> {
    while (this.started && this.on && this.d.blocked() === undefined) {
      const [id] = this.queue
      if (id === undefined) return
      const why = await this.process(id)
      this.queue = this.queue.filter((x) => x !== id)
      if (why === 'cancel' || why === 'broken') await this.onCancelled(id, why === 'cancel' ? '你取消了合并前验证' : '合并前验证出错')
      // 停下的重新排队由合并器决定
      this.onDone()
      if (why === 'busy') return
    }
  }

  private abort(why: Stop, cur = this.cur): void {
    if (!cur || cur.why !== undefined) return
    cur.why = why
    cur.ctl.abort()
  }

  private async process(taskId: string): Promise<Stop | undefined> {
    const startedAt = this.d.now()
    const n = this.state.seq + 1
    const name = `${taskId}-${startedAt}-${n}.log`
    const cur: Current = { taskId, step: '准备', startedAt, ctl: new AbortController(), logFile: this.cmds.path(name) }
    this.cur = cur
    this.d.onChange()
    try {
      await this.save((s) => {
        s.seq = n
        s.running = taskId
      })
      await this.cmds.open(name)
      await this.verify(cur, n)
    } catch (e) {
      if (cur.why === undefined) {
        this.d.log(`[合并前验证] ${taskId} 出错：${errText(e)}`)
        // 不能一直重来：这个提交按原来的合并检查
        if (cur.source) {
          await this.mark(taskId, cur.source.head, 'normal')
          await this.tellBroken(taskId, errText(e))
        } else {
          // 连任务或分支都没读到，没法记结论：先停在待合并，免得一直重来
          await this.d.notifyUser(taskId, `${taskId} 的合并前验证出错：${errText(e).slice(0, 500)}。任务停在待合并，处理好后在左栏「合并」里重试。`).catch((x: unknown) => this.d.log(`[合并前验证] ${taskId} 出错后没能通知用户：${errText(x)}`))
          cur.why = 'broken'
        }
      }
    } finally {
      this.lastLog = { title: taskId, file: cur.logFile }
      if (cur.why !== 'stop') {
        await this.cleanUp()
        await this.save((s) => void delete s.running)
      }
      this.cur = undefined
      this.d.onChange()
    }
    if (cur.why !== undefined && cur.why !== 'stop') this.d.log(`[合并前验证] ${taskId} 停下：${cur.why}`)
    return cur.why
  }

  // ---------- 验证一个任务 ----------

  private async verify(cur: Current, n: number): Promise<void> {
    const t = await this.d.board.getTask(cur.taskId)
    const mc = this.d.checks()
    const head = t.branch === undefined ? undefined : await this.tip(t.branch)
    if (!mc || t.status !== 'review' || t.branch === undefined || head === undefined) return
    cur.source = { branch: t.branch, head }
    if (t.parentId !== undefined) cur.parentId = t.parentId
    const draft: Draft = { base: '', head, changed: 0, tests: [], skipped: [], reference: [], runs: [], usage: [], memory: '' }
    let failures: { stable: TestFailure[]; flaky: TestFailure[] }
    try {
      const target = t.parentId === undefined ? this.d.repo().mainBranch : (await this.d.board.getTask(t.parentId)).branch
      const base = target === undefined ? undefined : await this.tip(target)
      // 目标分支不在、已经合入、有冲突：交给合并器按原来的办法处理
      if (target === undefined || base === undefined || (await this.git(['merge-base', '--is-ancestor', head, base])).code === 0) return await this.mark(t.id, head, 'normal')
      draft.base = base
      const commit = await mergedCommit((args) => this.git(args), base, head, `verify ${t.id}`)
      if (commit === undefined) return await this.mark(t.id, head, 'normal')
      const changed = split(await this.out(['diff', '--name-only', '--no-renames', '-z', base, commit]))
      draft.changed = changed.length
      if (changed.length === 0 || tierOf(mc, changed)) return await this.mark(t.id, head, 'normal')

      this.step(cur, '准备目录')
      const dir = await this.d.workdir.prepare(commit, cur.ctl.signal)
      await this.select(cur, t, mc.verify, draft, { dir, commit, target })
      failures = await this.runTests(cur, mc.verify, draft, dir, target)
    } catch (e) {
      this.alive(cur)
      return this.fallback(cur, t, n, draft, errText(e))
    }
    this.step(cur, '记录结果')
    await this.finish(cur, t, n, draft, failures)
  }

  /** 选好的测试写进 draft；没做成抛错。 */
  private async select(cur: Current, t: Task, v: VerifyConfig, draft: Draft, at: { dir: string; commit: string; target: string }): Promise<void> {
    const tests = listTests(v.groups, split(await this.out(['ls-tree', '-r', '--name-only', '-z', at.commit])))
    if (tests.every((x) => x.files.length === 0)) throw new Error('没有找到可选的测试，请检查项目设置里的测试文件规则')
    if (v.reference !== undefined) {
      this.step(cur, '列出现有规则选的测试', v.reference)
      const r = await this.run(cur, at.dir, v.reference, at.target, REFERENCE_TIMEOUT_SEC)
      if (r.ok) draft.reference = parseReference(r.output, tests)
      else this.d.log(`[合并前验证] ${t.id} 的参考命令失败，不用参考结果`)
    }
    const memory = await this.d.memory()
    draft.memory = memory.version
    const staleInMemory = staleTests(memory.content, tests)
    const { background } = await collectEvidence(this.d.board, t.id, async () => undefined)
    const last = (await this.records()).findLast((r) => r.taskId === t.id)
    const failedBefore = last?.outcome === 'failed' ? filesOfTests(last.stable) : []
    const started = this.d.now()
    for (let i = 0; ; i++) {
      this.step(cur, i === 0 ? '选择测试' : `选择测试（第 ${i + 1} 次）`)
      const r = await this.cmds.tracked((onSpawn) =>
        this.d.select({ taskId: t.id, cwd: at.dir, base: draft.base, head: at.commit, background, memory: memory.content, staleInMemory, tests, reference: draft.reference, failedBefore, onSpawn }, cur.ctl.signal)
      )
      draft.usage.push(...r.usage)
      this.alive(cur)
      if (r.ok) {
        const s = resolveSelection(r.raw, tests, draft.reference, failedBefore, staleInMemory)
        draft.tests = s.tests
        draft.skipped = s.skipped
        break
      }
      const delay = r.retryable ? SELECT_RETRY_MS[i] : undefined
      if (delay === undefined) throw new Error(`没能选出测试（${r.reason}）`)
      this.step(cur, '没能选出测试，等待重试')
      await this.sleep(cur, delay)
    }
    draft.selectMs = this.d.now() - started
    cur.tests = draft.tests
    this.d.onChange()
  }

  private async runTests(cur: Current, v: VerifyConfig, draft: Draft, dir: string, target: string): Promise<{ stable: TestFailure[]; flaky: TestFailure[] }> {
    const picked = draft.tests.map((p) => p.file)
    const plan = listTests(v.groups, picked).filter((x) => x.files.length > 0)
    const out: { stable: TestFailure[]; flaky: TestFailure[] } = { stable: [], flaky: [] }
    for (const [i, { group, files }] of plan.entries()) {
      const label = `运行测试 ${i + 1}/${plan.length}：${group.name}（${files.length} 个文件）`
      const command = fillFiles(group.run, files)
      this.step(cur, label, command)
      const at = this.d.now()
      const first = await this.run(cur, dir, command, target)
      let ok = first.ok
      if (!first.ok) {
        const mine = new Set(files)
        const r = await rerunFailed({
          command,
          first,
          // 输出里的路径可能不是选的那个写法：对不上就整条重跑
          retry: (failed) => (failed.every((f) => mine.has(f)) ? fillFiles(group.run, failed) : command),
          exec: (c) => {
            this.step(cur, `${label}：重跑失败的`, c)
            return this.run(cur, dir, c, target)
          }
        })
        out.stable.push(...r.stable)
        out.flaky.push(...r.flaky)
        ok = r.stable.length === 0
      }
      draft.runs.push({ group: group.name, files: files.length, ms: this.d.now() - at, ok })
    }
    return out
  }

  // ---------- 结果 ----------

  private async finish(cur: Current, t: Task, n: number, draft: Draft, f: { stable: TestFailure[]; flaky: TestFailure[] }): Promise<void> {
    await this.check(cur)
    const [stable, flaky] = [namesOf(f.stable), namesOf(f.flaky)]
    const others = openTestFixes(await this.d.board.listTasks(), 'stable').filter((x) => x.id !== t.id && x.testFix?.tests.some((y) => stable.includes(y)))
    const known = stable.filter((x) => others.some((o) => o.testFix?.tests.includes(x)))
    const record = await this.record(cur, n, draft, { outcome: stable.length > 0 ? 'failed' : 'passed', stable, ...(known.length > 0 ? { known } : {}), flaky })
    if (flaky.length > 0) await this.flakyTask(t, flaky, f.flaky)
    if (stable.length === 0) {
      await this.d.board.updateTask(t.id, this.d.appActor, { note: `合并前验证通过：选了 ${draft.tests.length} 个测试文件，用时 ${verifyDuration(record)}${flaky.length > 0 ? `；偶发失败 ${flaky.length} 个，重跑后通过` : ''}` })
      return this.mark(t.id, draft.head, 'passed')
    }
    const note = [
      `合并前验证没通过（重跑一次仍失败）：${stable.slice(0, 10).join('；')}${stable.length > 10 ? ` 等 ${stable.length} 个` : ''}`,
      ...(others.length > 0 ? [`其中有的在主工作分支上也失败，${others.map((x) => x.id).join('、')} 正在修；确认和这次改动无关的，可以等它合入后再请求合并`] : [])
    ].join('。')
    const lastRejection = { reason: 'checks_failed' as const, note, at: new Date(this.d.now()).toISOString(), checkOutput: truncateCheckOutput(f.stable.map((x) => `$ ${x.command}\n${x.output}`).join('\n\n')) }
    await this.d.board.updateTask(t.id, this.d.appActor, { status: 'rejected', conflicts: [], lastRejection, note })
    await this.d.events.append({ actor: this.d.appActor, kind: 'merge_result', ref: t.id, text: `合并 ${t.id} 被驳回，冲突文件：无`, action: { type: 'merge', result: 'rejected' } })
  }

  /** 没验证成：按完整的合并检查合并，并告诉用户。 */
  private async fallback(cur: Current, t: Task, n: number, draft: Draft, why: string): Promise<void> {
    await this.check(cur)
    const note = why.slice(0, 500)
    await this.record(cur, n, draft, { outcome: 'fallback', note, stable: [], flaky: [] })
    await this.d.board.updateTask(t.id, this.d.appActor, { note: `合并前验证没做成：${note}。改跑完整的合并检查` })
    await this.mark(t.id, draft.head, 'normal')
    await this.d.notifyUser(t.id, `${t.id} 的合并前验证没做成：${note}。已改跑完整的合并检查，不影响合并。`)
  }

  /** 验证环节自己出错：结论已改成完整的合并检查，告诉用户。已经打回的不用说。 */
  private async tellBroken(taskId: string, why: string): Promise<void> {
    try {
      if ((await this.d.board.getTask(taskId)).status !== 'review') return
      await this.d.notifyUser(taskId, `${taskId} 的合并前验证出错：${why.slice(0, 500)}。已改跑完整的合并检查，不影响合并。`)
    } catch (e) {
      this.d.log(`[合并前验证] ${taskId} 出错后没能通知用户：${errText(e)}`)
    }
  }

  private async mark(taskId: string, head: string, gate: 'passed' | 'normal'): Promise<void> {
    await this.save((s) => void (s.marks[taskId] = { head, gate }))
  }

  /** 偶发失败另建任务；已有没做完的任务在修同样的测试时，只追加进展。 */
  private async flakyTask(t: Task, names: readonly string[], failures: readonly TestFailure[]): Promise<void> {
    const tasks = await this.d.board.listTasks()
    const open = [...openTestFixes(tasks, 'stable'), ...openTestFixes(tasks, 'flaky')]
    const fresh: string[] = []
    const seen = new Map<string, string[]>()
    for (const x of names) {
      const id = open.find((o) => o.testFix?.tests.includes(x))?.id
      if (id === undefined) fresh.push(x)
      else seen.set(id, [...(seen.get(id) ?? []), x])
    }
    for (const [id, list] of seen) await this.d.board.updateTask(id, this.d.appActor, { note: `${t.id} 合并前验证时又偶发失败：${list.join('；')}` })
    if (fresh.length === 0) return
    const mine = failures.filter((f) => f.names.some((x) => fresh.includes(x)))
    await this.d.board.createTask({
      title: `修复偶发失败的测试：${fresh[0].slice(0, 60)}${fresh.length > 1 ? ` 等 ${fresh.length} 个` : ''}`,
      body: [
        '## 背景', '', `${t.id} 合并前验证时失败，在同一提交上重跑后通过，属于偶发，没有挡住合并。`, '', ...fresh.map((x) => `- ${x}`), '',
        '第一次失败的输出末尾：', '', ...mine.flatMap((f) => ['````', tail(`$ ${f.command}\n${f.output}`.trim(), FLAKY_OUTPUT_TAIL), '````', '']),
        '## 要做什么', '', '找出偶发的原因并修好：先复现，再判断是产品的时序问题还是测试的问题。不要只加长等待时间或重试。', '',
        '## 验收条件', '', '- 写明根因；重复运行这些测试多次都通过'
      ].join('\n'),
      priority: 'P2',
      level: 3,
      createdBy: this.d.appActor,
      testFix: { kind: 'flaky', run: 0, tests: fresh, from: t.id }
    })
  }

  private async record(cur: Current, n: number, d: Draft, r: Pick<VerifyRecord, 'outcome' | 'note' | 'stable' | 'known' | 'flaky'>): Promise<VerifyRecord> {
    const rec: VerifyRecord = { n, taskId: cur.taskId, ...(cur.parentId !== undefined ? { parentId: cur.parentId } : {}), startedAt: new Date(cur.startedAt).toISOString(), at: new Date(this.d.now()).toISOString(), ...d, ...r }
    const file = join(this.d.dir, VERIFY_RECORDS_FILE)
    await withLock(`${file}.lock`, async () => {
      const list = [...(await this.records()), rec].slice(-KEEP_RECORDS)
      const rows = list.map((x) => JSON.stringify(x))
      let bytes = rows.reduce((sum, x) => sum + Buffer.byteLength(x), 0)
      while (rows.length > 1 && bytes > KEEP_RECORD_BYTES) bytes -= Buffer.byteLength(rows.shift() as string)
      await writeFileAtomic(file, `[\n${rows.join(',\n')}\n]\n`)
    })
    return rec
  }

  /** 全部记录，旧的在前。 */
  async records(): Promise<VerifyRecord[]> {
    return ((await readDataFile(join(this.d.dir, VERIFY_RECORDS_FILE), asArray)) ?? []) as VerifyRecord[]
  }

  // ---------- 工具 ----------

  private alive(cur: Current): void {
    cur.ctl.signal.throwIfAborted()
  }

  private async check(cur: Current): Promise<void> {
    await this.validate()
    this.alive(cur)
  }

  private step(cur: Current, step: string, command?: string): void {
    this.alive(cur)
    cur.step = step
    if (command === undefined) delete cur.command
    else cur.command = command
    this.d.onChange()
  }

  private async run(cur: Current, cwd: string, command: string, target: string, timeoutSec = VERIFY_COMMAND_TIMEOUT_SEC): Promise<CommandResult> {
    const r = await this.cmds.run({ logFile: cur.logFile, cwd, command, timeoutSec, signal: cur.ctl.signal, ...(target !== this.d.repo().mainBranch ? { base: target } : {}) })
    this.alive(cur)
    return r
  }

  private sleep(cur: Current, ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const { signal } = cur.ctl
      const onAbort = (): void => {
        this.d.clearTimer(timer)
        reject(new Error('已停下'))
      }
      const timer = this.d.setTimer(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private git(args: readonly string[]): Promise<GitResult> {
    return this.d.git(this.d.repo().path, args)
  }

  private async out(args: readonly string[]): Promise<string> {
    const r = await this.git(args)
    if (r.code !== 0) throw new Error(`git ${args[0]} 失败：${r.stderr.trim() || r.stdout.trim()}`)
    return r.stdout.trim()
  }

  private async tip(branch: string): Promise<string | undefined> {
    const r = await this.git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
    return r.code === 0 ? r.stdout.trim() : undefined
  }

  private async cleanUp(): Promise<void> {
    await this.d.workdir.clean().catch((e: unknown) => this.d.log(`[合并前验证] 清理目录失败：${errText(e)}`))
  }

  private async read(): Promise<State> {
    const file = join(this.d.dir, VERIFY_FILE)
    const s = (await readDataFile(file, asObject, (raw) => saveCounter(file, maxNumber(raw, /"seq":\s*(\d+)/g)))) as Partial<State> | undefined
    return { seq: await keptCounter(file, s?.seq ?? 0), marks: s?.marks ?? {}, ...(s?.running !== undefined ? { running: s.running } : {}) }
  }

  private async save(fn: (s: State) => void): Promise<void> {
    fn(this.state)
    const file = join(this.d.dir, VERIFY_FILE)
    await saveCounter(file, this.state.seq)
    await withLock(`${file}.lock`, () => writeFileAtomic(file, JSON.stringify(this.state, null, 2)))
  }
}
