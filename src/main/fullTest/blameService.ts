import { isTaskClosed, isTaskLanded } from '@flagship/board-core'
import { join } from 'node:path'
import type { FullTestCommand } from '../../shared/mergeChecks'
import { fillFiles } from '../../shared/review/quickChange'
import { causeText, type Cause } from '../../shared/verifyReview'
import type { Task } from '../../shared/types'
import type { VerifyRecord } from '../../shared/verify'
import type { GitResult } from '../artifacts/artifactGit'
import { killLeftover } from '../review/leftoverProcess'
import { LoggedCommands, tail, type ExecCommand } from '../review/loggedCommands'
import { commandFailure, type TestFailure } from '../review/rerunFailed'
import { failedTestNames, filesOfTests } from '../review/testFailures'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import type { BoardStore } from '../store/boardStore'
import { mergedCommit } from '../verify/mergedCommit'
import { CannotTell, environmentSign, findCause, parentsOf, passedRecord } from './findCause'
import type { FullTestDir } from './fullTestDir'
import { asObject, readDataFile } from '../store/dataFile'

/**
 * 全量测试的稳定失败是谁引起的：用全量测试的目录，在没有全量测试要跑时查（FullTestService 安排），不占合并目录。
 *
 * - 只跑失败的测试；次数和时长有上限，到了就写「没查出来」。
 * - 每跑一次就存盘：被全量测试或独占打断、app 重启后，跑过的不再跑。
 * - 结果写进修复任务。偶发的改成偶发任务；有明确迹象的环境问题不再拦住发布，只告诉用户；
 *   和改动无关但原因不明的保留任务、继续拦住。漏选交给 onMiss。
 */

export const BLAME_FILE = 'blame.json'
const PROC_FILE = 'blame-proc.json'
/** 查一个修复任务最多执行几条命令、一共多久。 */
export const BLAME_MAX_RUNS = 30
export const BLAME_MAX_MS = 60 * 60_000
const COMMAND_TIMEOUT_SEC = 20 * 60
const MISS_OUTPUT_TAIL = 3000

export interface BlameItem {
  fixId: string
  /** 上次通过的提交；从没通过过时没有 */
  good?: string
  bad: string
  tests: Array<{ name: string; command: FullTestCommand; output: string }>
}

interface Entry extends BlameItem {
  runs: number
  ms: number
  /** `提交 命令 第几次` → 失败的测试名；'ok' = 命令通过；'?原因' = 不能判断 */
  seen: Record<string, string[] | 'ok' | `?${string}`>
  /** seen 里同一个键：那次失败的输出里认出的环境迹象 */
  signs?: Record<string, string>
  /** `base head` → 合出来的提交，没有冲突的 */
  trees: Record<string, string>
}

interface State {
  queue: Entry[]
  /** 正在目录里执行命令；app 重启后据此清理 */
  running?: true
}

/** 漏选：任务引起、验证时一个也没选到。 */
export interface FoundMiss {
  taskId: string
  fixId: string
  tests: string[]
  files: string[]
  record: VerifyRecord
  output: string
}

export interface BlameDeps {
  /** 项目数据目录 */
  dir: string
  board: BoardStore
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  repo: () => string
  workdir: Pick<FullTestDir, 'prepare' | 'clean'>
  exec: ExecCommand
  records: () => Promise<VerifyRecord[]>
  onMiss: (m: FoundMiss) => Promise<void>
  notifyUser: (text: string, ref?: string) => Promise<void>
  appActor: string
  now: () => number
  log: (m: string) => void
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
/** 失败的是测试，不是整条命令 */
const isTest = (name: string, command: FullTestCommand): boolean => name !== commandFailure(command.run)

const runKey = (commit: string, command: FullTestCommand, again: boolean): string => `${commit} ${command.run} ${again ? 2 : 1}`
const testList = (causes: readonly Cause[]): string => `${causes.map((c) => c.test).slice(0, 5).join('；')}${causes.length > 5 ? ` 等 ${causes.length} 个` : ''}`

export class BlameService {
  private state: State = { queue: [] }
  private loading: Promise<void> | undefined
  /** 正在做什么，给界面看 */
  step: string | undefined
  private readonly cmds: LoggedCommands

  constructor(private readonly d: BlameDeps) {
    this.cmds = new LoggedCommands({ logDir: join(d.dir, 'logs', 'blame'), procFile: join(d.dir, PROC_FILE), exec: d.exec })
  }

  /** 结束上次残余的进程，丢掉测试留在目录里的改动。 */
  async recover(dir: string | undefined): Promise<void> {
    await this.load()
    if (dir !== undefined) await killLeftover(join(this.d.dir, PROC_FILE), dir)
    if (!this.state.running) return
    await this.d.workdir.clean()
    await this.save((s) => void delete s.running)
  }

  async enqueue(item: BlameItem): Promise<void> {
    await this.load()
    await this.save((s) => void s.queue.push({ ...item, tests: item.tests.map((t) => ({ ...t, output: tail(t.output, MISS_OUTPUT_TAIL) })), runs: 0, ms: 0, seen: {}, trees: {} }))
  }

  /** 查一个；没有要查的返回 undefined。signal 中止时抛错，下次接着查。返回 environment = 这个提交上的失败是环境问题。 */
  async next(signal: AbortSignal): Promise<{ environment?: string } | undefined> {
    await this.load()
    const [e] = this.state.queue
    if (e === undefined) return undefined
    const fix = await this.d.board.getTask(e.fixId)
    // 已经修好合入的照样查：考核要用
    if (isTaskClosed(fix) && !isTaskLanded(fix)) {
      await this.save((s) => void s.queue.shift())
      return {}
    }
    const [tasks, records] = [await this.d.board.listTasks(), await this.d.records()]
    const logFile = await this.cmds.open(`${e.fixId}-${this.d.now()}-1.log`)
    const causes: Cause[] = []
    try {
      for (const t of e.tests) {
        this.step = `查 ${e.fixId} 是哪个任务引起的（${causes.length + 1}/${e.tests.length}）`
        causes.push(
          await findCause(t.name, e.good, e.bad, {
            git: this.git,
            tasks,
            records,
            fails: (commit, again) => this.fails(e, t, commit, again === true, logFile, signal),
            sign: (commit, again) => e.signs?.[runKey(commit, t.command, again === true)],
            merged: (base, head) => this.merged(e, base, head)
          })
        )
      }
    } catch (err) {
      signal.throwIfAborted()
      // 目录用不了等：剩下的说明原因，不反复重来
      for (const t of e.tests.slice(causes.length)) causes.push({ test: t.name, kind: 'unknown', note: errText(err) })
    } finally {
      this.step = undefined
      await this.cleanUp()
    }
    signal.throwIfAborted()
    const environment = await this.apply(e, causes, tasks, records)
    await this.save((s) => void s.queue.shift())
    return environment ? { environment: e.bad } : {}
  }

  private git = (args: readonly string[]): Promise<GitResult> => this.d.git(this.d.repo(), args)

  private async merged(e: Entry, base: string, head: string): Promise<string | undefined> {
    const key = `${base} ${head}`
    const had = e.trees[key]
    if (had !== undefined) return had
    const c = await mergedCommit(this.git, base, head, `blame ${e.fixId}`)
    if (c !== undefined) await this.save(() => void (e.trees[key] = c))
    return c
  }

  private async exists(e: Entry, commit: string, file: string): Promise<boolean> {
    const at = async (c: string): Promise<boolean> => (await this.git(['cat-file', '-e', `${c}:${file}`])).code === 0
    // 失败的那个提交上都找不到：输出里的路径不是相对仓库根目录的（如多个包），没法判断，当作一直都有
    return (await at(commit)) || !(await at(e.bad))
  }

  private async fails(e: Entry, t: Entry['tests'][number], commit: string, again: boolean, logFile: string, signal: AbortSignal): Promise<boolean> {
    const { command, name } = t
    const test = isTest(name, command)
    const [file] = filesOfTests([name])
    // 那时还没有这个测试
    if (test && !(await this.exists(e, commit, file))) return false
    const key = runKey(commit, command, again)
    const r = (e.seen[key] ??= await this.probe(e, command, commit, key, logFile, signal))
    await this.save(() => undefined)
    if (r === 'ok') return false
    if (typeof r === 'string') throw new CannotTell(`在 ${commit.slice(0, 7)} 上${r.slice(1)}`)
    if (!test || r.includes(name)) return true
    if (r.length === 0) throw new CannotTell(`在 ${commit.slice(0, 7)} 上命令失败，但认不出是哪个测试`)
    if (r.includes(file)) throw new CannotTell(`在 ${commit.slice(0, 7)} 上 ${file} 没能加载`)
    return false
  }

  /** 在某个提交上把这条命令里失败过的测试一起跑一遍。 */
  private async probe(e: Entry, command: FullTestCommand, commit: string, key: string, logFile: string, signal: AbortSignal): Promise<string[] | 'ok' | `?${string}`> {
    if (e.runs >= BLAME_MAX_RUNS) throw new CannotTell(`已经跑了 ${BLAME_MAX_RUNS} 次还没查到，不再继续`)
    if (e.ms >= BLAME_MAX_MS) throw new CannotTell(`已经查了 ${BLAME_MAX_MS / 60_000} 分钟还没查到，不再继续`)
    const names = e.tests.filter((t) => t.command.run === command.run && isTest(t.name, command)).map((t) => t.name)
    const files: string[] = []
    for (const f of filesOfTests(names)) if (await this.exists(e, commit, f)) files.push(f)
    signal.throwIfAborted()
    await this.save((s) => void (s.running = true))
    const dir = await this.d.workdir.prepare(commit, signal)
    const startedAt = this.d.now()
    const r = await this.cmds.run({ logFile, cwd: dir, command: command.retry !== undefined && files.length > 0 ? fillFiles(command.retry, files) : command.run, timeoutSec: COMMAND_TIMEOUT_SEC, signal })
    signal.throwIfAborted()
    e.runs++
    e.ms += this.d.now() - startedAt
    await this.cleanUp()
    if (r.ok) return 'ok'
    const sign = environmentSign(r.output)
    if (sign !== undefined) (e.signs ??= {})[key] = sign
    return r.timedOut ? '?超时' : failedTestNames(r.output)
  }

  // ---------- 结果 ----------

  /** 写进修复任务，挑出漏选；全部是环境问题时返回 true。 */
  private async apply(e: Entry, causes: readonly Cause[], tasks: readonly Task[], records: readonly VerifyRecord[]): Promise<boolean> {
    // 没有失败可查：不改任务、不通知
    if (causes.length === 0) return false
    const all = (...kinds: Cause['kind'][]): boolean => causes.every((c) => kinds.includes(c.kind))
    const environment = all('environment')
    const flaky = !environment && all('environment', 'flaky')
    const missed = await this.missed(e, causes, tasks, records)
    const lines = causes.map((c) => `  - ${causeText(c)}${missed.notes.get(c.test) ?? ''}`)
    // 一次失败里只要有说不清的，就保留修复任务
    const unrelated = causes.filter((c) => c.kind === 'unrelated')
    const what = environment
      ? '。是环境问题，不再拦住发布；环境恢复后不需要改代码就可以结束本任务'
      : flaky
        ? '。改按偶发处理，不再拦住发布'
        : unrelated.length > 0
          ? '。有的失败和这段时间的改动无关，可能是测试依赖日期，也可能是环境，所以保留本任务、继续拦住发布；确认是环境问题时，取消本任务即可解除拦截'
          : ''
    const fix = await this.d.board.editTask(e.fixId, this.d.appActor, `app 查了是哪次合入引起的（跑了 ${e.runs} 次）${what}：\n${lines.join('\n')}`, (t) => {
      if (!t.testFix) return
      if (environment) t.testFix.environment = true
      if (flaky) t.testFix.kind = 'flaky'
    })
    if (flaky && fix.priority !== 'P2') await this.d.board.updateTask(e.fixId, this.d.appActor, { priority: 'P2' })
    if (environment) {
      // 还没人接手就不用做了
      if (fix.status === 'todo') await this.d.board.updateTask(e.fixId, this.d.appActor, { status: 'cancelled', note: '环境问题，不需要改代码' })
      await this.d.notifyUser(`全量测试的失败是环境问题，不是代码引起的，不再拦住发布：${testList(causes)}。${causes[0].note}。请检查电脑的网络、磁盘和依赖，处理好后在左栏「全量测试」里重新开始。`, e.fixId)
    } else if (unrelated.length > 0) {
      await this.d.notifyUser(`全量测试的失败和这段时间的改动无关，可能是测试依赖日期，也可能是环境：${testList(unrelated)}。修复任务 ${e.fixId} 保留，仍然拦住发布；确认是环境问题时，取消 ${e.fixId} 即可解除拦截。`, e.fixId)
    }
    for (const m of missed.list) await this.d.onMiss(m)
    return environment
  }

  /** 哪些算漏选：能归到某个任务（或父任务的子任务合在一起）、验证通过了、当时没选这个测试。同一个任务的算一次。 */
  private async missed(e: Entry, causes: readonly Cause[], tasks: readonly Task[], records: readonly VerifyRecord[]): Promise<{ list: FoundMiss[]; notes: Map<string, string> }> {
    const byTask = new Map<string, FoundMiss>()
    const notes = new Map<string, string>()
    for (const c of causes) {
      const t = e.tests.find((x) => x.name === c.test)
      if (!t || c.taskId === undefined || (c.kind === 'combo' && !c.within) || !isTest(c.test, t.command)) continue
      const commit = tasks.find((x) => x.id === c.taskId)?.mergeCommit
      const head = commit === undefined ? undefined : (await parentsOf(this.git, commit))[1]
      const record = head === undefined ? undefined : passedRecord(records, c.taskId, head)
      const [file] = filesOfTests([c.test])
      if (!record) notes.set(c.test, `。${c.taskId} 合入前没有用验证 agent 选测试，不算漏选`)
      else if (record.tests.some((x) => x.file === file)) notes.set(c.test, `。${c.taskId} 验证时选了 ${file} 并且通过了，不算漏选`)
      else {
        notes.set(c.test, `。${c.taskId} 验证时没有选 ${file}，算漏选`)
        const m = byTask.get(c.taskId) ?? { taskId: c.taskId, fixId: e.fixId, tests: [], files: [], record, output: t.output }
        m.tests.push(c.test)
        if (!m.files.includes(file)) m.files.push(file)
        byTask.set(c.taskId, m)
      }
    }
    return { list: [...byTask.values()], notes }
  }

  // ---------- 工具 ----------

  private async cleanUp(): Promise<void> {
    if (!this.state.running) return
    await this.d.workdir.clean().catch((e: unknown) => this.d.log(`[失败归因] 清理目录失败：${errText(e)}`))
    await this.save((s) => void delete s.running)
  }

  private load(): Promise<void> {
    this.loading ??= (async () => {
      this.state = ((await readDataFile(join(this.d.dir, BLAME_FILE), asObject)) ?? { queue: [] }) as unknown as State
    })().catch((e: unknown) => {
      this.loading = undefined
      throw e
    })
    return this.loading
  }

  private async save(fn: (s: State) => void): Promise<void> {
    fn(this.state)
    const file = join(this.d.dir, BLAME_FILE)
    await withLock(`${file}.lock`, () => writeFileAtomic(file, `${JSON.stringify(this.state)}\n`))
  }
}

/** 稳定失败里要查的：每个新失败的测试，和它所属的命令。 */
export function blameTests(names: readonly string[], failures: readonly TestFailure[], commands: readonly FullTestCommand[]): BlameItem['tests'] {
  return names.flatMap((name) => {
    const f = failures.find((x) => x.names.includes(name))
    const command = f && commands.find((c) => c.run === f.command)
    return command ? [{ name, command, output: f.output }] : []
  })
}
