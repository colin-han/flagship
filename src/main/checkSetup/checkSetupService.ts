import { join } from 'node:path'
import { sameJson, type AgentOp, type AgentRequest, type JsonValue } from '../../shared/agentControl'
import {
  changedChecks,
  CHECK_GATE_REASON,
  checkConfigured,
  checkLabel,
  checkOn,
  configureNotice,
  isCheckKey,
  subCheckKey,
  subPathOf,
  trialSteps,
  type CheckAction,
  type CheckConfig,
  type CheckEntry,
  type CheckKey,
  type CheckSetupView,
  type TrialStep
} from '../../shared/checkSetup'
import type { MergeChecks } from '../../shared/mergeChecks'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'
import { fillFiles } from '../../shared/review/quickChange'
import { globToRegExp } from '../../shared/review/reviewDiff'
import { withoutLegacyBranch, type SubRepoConfig } from '../../shared/subRepos'
import type { ProjectConfig, ProjectSettingsPatch } from '../../shared/types'
import type { AgentToolHandler } from '../agentControl/agentControlService'
import type { GitResult } from '../artifacts/artifactGit'
import type { FullTestDir } from '../fullTest/fullTestDir'
import { killLeftover } from '../review/leftoverProcess'
import { LoggedCommands, tail, type ExecCommand } from '../review/loggedCommands'
import { writeFileAtomic } from '../store/atomicFile'
import { asObject, readDataFile } from '../store/dataFile'
import { trialVerdict, type Verdict } from './trialVerdict'

/**
 * 「合并检查」的开关与配置流程（docs/requirements/merge-checks.md §4），每个项目一份：
 * 打开没配置过的开关 → 通知 Architect → 确认卡 → 用户允许 → 在单独的目录里试跑 → 跑得起来才写进项目设置。
 * 走完之前原来的设置一直有效；状态落盘，app 重启后接着走。
 */

export const CHECK_SETUP_FILE = 'check-setup.json'
const PROC_FILE = 'check-trial-proc.json'
/** 一条命令、一次试跑最长多久 */
const COMMAND_SEC = 20 * 60
const TRIAL_MS = 60 * 60_000
const OUTPUT_TAIL = 4000
const TESTS_SHOWN = 20
/** 和检查命令一起生效的字段：打开自动合并要先有检查命令 */
const HELD_FIELDS: readonly string[] = ['mergeChecks', 'subRepos', 'appMerge']

/** 用户允许了、还没生效的改动 */
interface Trial {
  request: string
  ops: AgentOp[]
  /** 跑完了、有测试没通过：等用户决定 */
  tests?: string[]
}

/** 关掉开关时留下的命令，再打开直接用 */
interface Parked {
  merge?: Pick<MergeChecks, 'commands' | 'tiers' | 'notes' | 'verify'>
  quick?: MergeChecks['quick']
  autoRelease?: true
  subs?: Record<string, string[]>
}

interface State {
  entries: CheckEntry[]
  trials: Trial[]
  parked: Parked
  /** 新项目：合并检查配置好之前任务不能合并 */
  gate?: true
}

export interface SwitchOptions {
  /** 给 Architect 的一句要求 */
  ask?: string
  /** 一起打开「app 自动合并」 */
  appMerge?: boolean
}

export interface CheckSetupDeps {
  /** 项目数据目录 */
  dir: string
  cfg: () => ProjectConfig
  update: (patch: ProjectSettingsPatch) => Promise<unknown>
  /** 必须送达的通知；没有 Architect 返回 false */
  tellArchitect: (key: string, text: string) => boolean
  tellUser: (text: string) => Promise<void>
  requests: { get: (id: string) => Promise<AgentRequest | undefined>; reject: (id: string, note: string) => Promise<unknown> }
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  workdir: Pick<FullTestDir, 'prepare' | 'clean' | 'locate'>
  /** 把子仓库填进试跑目录，返回填不了的 */
  fillSubRepos: (dir: string) => Promise<Record<string, string>>
  exec: ExecCommand
  /** 本机计算资源被独占时的说明 */
  busy: () => string | undefined
  onChange: () => void
  /** 解除了「不能合并」：让等着的合并继续 */
  onReady: () => void
  now: () => number
  log: (m: string) => void
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const configOf = (cfg: ProjectConfig): CheckConfig => ({ ...(cfg.mergeChecks ? { mergeChecks: cfg.mergeChecks } : {}), subRepos: cfg.subRepos ?? [] })
const overlay = (cfg: CheckConfig, ops: readonly AgentOp[], side: 'before' | 'after'): CheckConfig => {
  const out: CheckConfig = { ...cfg }
  for (const op of ops) {
    if (op.field === 'mergeChecks') out.mergeChecks = (op[side] ?? undefined) as unknown as MergeChecks | undefined
    if (op.field === 'subRepos') out.subRepos = (op[side] ?? []) as unknown as SubRepoConfig[]
  }
  return out
}
const labels = (keys: readonly CheckKey[]): string => keys.map((k) => `「${checkLabel(k)}」`).join('、')
/** 命令里的 {files} 换成的样例：数量最多的那种扩展名里的第一个文件 */
function sampleFile(files: readonly string[]): string | undefined {
  const ext = (f: string): string => /[^/.][^/]*(\.[^./]+)$/.exec(f)?.[1] ?? ''
  const count = new Map<string, number>()
  for (const f of files) if (ext(f) !== '') count.set(ext(f), (count.get(ext(f)) ?? 0) + 1)
  const top = [...count].sort((a, b) => b[1] - a[1])[0]?.[0]
  return files.find((f) => ext(f) === top)
}

export class CheckSetupService {
  private state: State = { entries: [], trials: [], parked: {} }
  private loading: Promise<void> | undefined
  private chain: Promise<unknown> = Promise.resolve()
  private started = false
  private flight: Promise<void> | undefined
  private running: { request: string; ctl: AbortController; current?: CheckSetupView['current'] } | undefined
  private readonly cmds: LoggedCommands

  constructor(private readonly d: CheckSetupDeps) {
    this.cmds = new LoggedCommands({ logDir: join(d.dir, 'logs', 'check-trial'), procFile: join(d.dir, PROC_FILE), exec: d.exec })
  }

  // ---------- 生命周期 ----------

  async start(): Promise<void> {
    if (this.started) return
    await this.stopped()
    await this.load()
    const dir = await this.d.workdir.locate()
    if (dir !== undefined && (await killLeftover(join(this.d.dir, PROC_FILE), dir))) await this.clean()
    // app 退出期间确认卡可能已经处理过、结果没来得及记下
    for (const id of new Set(this.state.entries.flatMap((e) => (e.stage === 'confirming' && e.request !== undefined ? [e.request] : [])))) {
      const req = await this.d.requests.get(id)
      if (req?.status !== 'pending') await this.onRequest(req ?? { id, status: 'expired', ops: [] })
    }
    this.started = true
    await this.tick()
  }

  /** 停下（项目关闭、app 退出）：结束正在试跑的命令，下次打开时重新跑。 */
  stop(): void {
    this.started = false
    this.running?.ctl.abort()
  }

  async stopped(): Promise<void> {
    while (this.flight) await this.flight
  }

  /** 正在试跑：项目不能算空闲。 */
  get working(): boolean {
    return this.running !== undefined
  }

  /** 本机计算资源要让出：停下，等回到共享后重新跑。 */
  yieldResource(): void {
    this.running?.ctl.abort()
  }

  /** 定时调用，项目设置变了也调用：用户手工填好的不用再等 Architect；等待的原因解除了就开始试跑。 */
  async tick(): Promise<void> {
    await this.load()
    const cfg = configOf(this.d.cfg())
    const idle = (e: CheckEntry): boolean => e.stage === 'configuring' || e.stage === 'failed'
    const gone = (e: CheckEntry): boolean => {
      const path = subPathOf(e.key)
      if (path !== undefined && !cfg.subRepos?.some((r) => r.path === path)) return true
      return e.again === undefined && idle(e) && checkConfigured(cfg, e.key)
    }
    const opened = this.state.gate !== undefined && checkConfigured(cfg, 'merge')
    if (opened || this.state.entries.some(gone)) {
      await this.save((s) => {
        s.entries = s.entries.filter((e) => !gone(e))
        if (opened) delete s.gate
      })
      if (opened) this.d.onReady()
    }
    this.kick()
  }

  // ---------- 给界面和合并流程 ----------

  async view(): Promise<CheckSetupView> {
    await this.load()
    const { entries, trials, parked } = this.state
    const waiting = !this.running && trials.some((t) => t.tests === undefined) ? this.d.busy() : undefined
    return {
      entries: entries.map((e) => ({ ...e })),
      ...(this.running?.current ? { current: this.running.current } : {}),
      ...(waiting !== undefined ? { waiting } : {}),
      gate: (await this.gateReason()) !== undefined,
      parked: [...(parked.merge ? (['merge'] as const) : []), ...(parked.quick ? (['quick'] as const) : []), ...Object.keys(parked.subs ?? {}).map(subCheckKey)]
    }
  }

  /** 现在不能合并的原因；可以合并返回 undefined。 */
  async gateReason(): Promise<string | undefined> {
    await this.load()
    return this.state.gate && !checkConfigured(configOf(this.d.cfg()), 'merge') ? CHECK_GATE_REASON : undefined
  }

  // ---------- 用户操作 ----------

  /** 新项目创建后：打开的开关一起交给 Architect；合并检查配置好之前任务不能合并。 */
  async created(keys: readonly CheckKey[]): Promise<void> {
    const cfg = configOf(this.d.cfg())
    const want = [...new Set([...keys, ...(keys.includes('merge') ? (cfg.subRepos ?? []).filter((r) => r.checks === undefined).map((r) => subCheckKey(r.path)) : [])])].filter((k) => !checkConfigured(cfg, k))
    if (want.length === 0) return
    if (want.includes('merge')) await this.save((s) => void (s.gate = true))
    await this.begin(want.map((key) => ({ key, open: true, ...(key === 'verify' ? { appMerge: true } : {}) })))
  }

  async setSwitch(key: CheckKey, on: boolean, o: SwitchOptions = {}): Promise<void> {
    this.known(key)
    await this.load()
    if (!on) return this.turnOff(key)
    const project = this.d.cfg()
    const cfg = configOf(project)
    const appMerge = project.appMerge === true || (project.subRepos?.length ?? 0) > 0
    if (key === 'verify' && !appMerge && !o.appMerge) throw new Error('合并前验证要先打开「app 自动合并」')
    const ready = this.readyPatch(key)
    const needsMerge = key === 'verify' && !checkConfigured(cfg, 'merge')
    if (ready && !needsMerge) {
      await this.d.update({ ...ready, ...(key === 'verify' && !appMerge ? { appMerge: true } : {}) })
      await this.save((s) => this.unpark(s, key))
      this.d.onChange()
      return
    }
    const busy = (k: CheckKey): boolean => this.state.entries.some((e) => e.key === k && e.stage !== 'failed')
    await this.begin([
      ...(needsMerge && !busy('merge') ? [{ key: 'merge' as const, open: true as const }] : []),
      { key, open: true, ...(o.ask?.trim() ? { ask: o.ask.trim() } : {}), ...(key === 'verify' && !appMerge ? { appMerge: true as const } : {}) }
    ])
  }

  /** 让 Architect（重新）配置；改好之前原来的设置照用。 */
  async configure(key: CheckKey, ask?: string): Promise<void> {
    this.known(key)
    await this.load()
    const cfg = configOf(this.d.cfg())
    if (!checkConfigured(cfg, key)) return this.setSwitch(key, true, { ask })
    await this.begin([{ key, again: true, ...(checkOn(cfg, key) ? { open: true } : {}), ...(ask?.trim() ? { ask: ask.trim() } : {}) }])
  }

  async act(key: CheckKey, action: CheckAction): Promise<void> {
    await this.load()
    const e = this.state.entries.find((x) => x.key === key)
    if (!e) throw new Error(`「${checkLabel(key)}」现在没有在配置`)
    if (action === 'cancel') return this.cancel(e)
    if (action === 'retry') {
      if (e.stage !== 'configuring' && e.stage !== 'failed') throw new Error('现在不需要重新通知 Architect')
      return this.begin([e], e)
    }
    const t = this.state.trials.find((x) => x.request === e.request)
    if (e.stage !== 'deciding' || !t) throw new Error('现在没有要决定的')
    if (action === 'open') return void (await this.apply(t))
    await this.finish(t, '有测试没通过，你选择了先不用')
    this.tell(`keep:${t.request}`, `用户看过没通过的测试，决定先不用 ${t.request} 的配置，设置没有改。要不要再改，等用户说。`)
  }

  private known(key: CheckKey): void {
    const path = subPathOf(key)
    if (!isCheckKey(key) || (path !== undefined && !this.d.cfg().subRepos?.some((r) => r.path === path))) throw new Error(`没有「${key}」这一项`)
  }

  /** 通知 Architect 去配置这几项；正在走的先停掉。 */
  private async begin(list: ReadonlyArray<Pick<CheckEntry, 'key' | 'ask' | 'open' | 'again' | 'appMerge'>>, failed?: CheckEntry): Promise<void> {
    const keys = list.map((x) => x.key)
    for (const e of this.state.entries.filter((x) => keys.includes(x.key) && x.stage !== 'configuring' && x.stage !== 'failed')) await this.cancel(e, true)
    const since = this.iso()
    const entries = list.map(({ key, ask, open, again, appMerge }): CheckEntry => ({ key, stage: 'configuring', since, ...(ask ? { ask } : {}), ...(open ? { open } : {}), ...(again ? { again } : {}), ...(appMerge ? { appMerge } : {}) }))
    const gate = (await this.gateReason()) !== undefined
    const told = this.d.tellArchitect(`check-setup:${keys.join('+')}:${since}`, configureNotice({ entries, cfg: configOf(this.d.cfg()), gate, ...(failed ? { failed } : {}) }))
    if (!told) for (const e of entries) Object.assign(e, { stage: 'failed', reason: '项目没有 Architect，请在「高级设置」里填写命令' })
    await this.save((s) => void (s.entries = [...s.entries.filter((e) => !keys.includes(e.key)), ...entries]))
  }

  private async cancel(e: CheckEntry, replaced = false): Promise<void> {
    if (e.stage === 'confirming' && e.request !== undefined) {
      // 结果由 onRequest 收
      await this.d.requests.reject(e.request, '用户在项目设置里取消了').catch((err: unknown) => this.d.log(`[合并检查] 取消 ${e.request} 失败：${errText(err)}`))
      const req = await this.d.requests.get(e.request)
      return this.onRequest(req ?? { id: e.request, status: 'expired', ops: [] })
    }
    const t = this.state.trials.find((x) => x.request === e.request)
    if (t) await this.finish(t, '你取消了试跑')
    else await this.save((s) => this.drop(s, (x) => x.key === e.key, '你取消了配置'))
    if (!replaced && e.stage !== 'failed') this.tell(`cancel:${e.key}:${this.d.now()}`, `用户取消了${labels([e.key])}的配置，设置没有改，不用再做。`)
  }

  private async turnOff(key: CheckKey): Promise<void> {
    const cfg = configOf(this.d.cfg())
    const mc = cfg.mergeChecks
    const parked: Parked = {}
    let patch: ProjectSettingsPatch | undefined
    const rest = (next: MergeChecks): MergeChecks | null => (next.commands.length > 0 || next.full || next.quick ? next : null)
    if (checkOn(cfg, key) && key.startsWith('sub:')) {
      const path = subPathOf(key) as string
      patch = { subRepos: (cfg.subRepos ?? []).map((r) => (r.path === path ? { ...r, checks: 'none' as const } : r)) }
      parked.subs = { [path]: cfg.subRepos?.find((r) => r.path === path)?.checks as string[] }
    } else if (mc && checkOn(cfg, key)) {
      const { commands, tiers, notes, verify, quick, full } = mc
      if (key === 'merge') {
        parked.merge = { commands, ...(tiers ? { tiers } : {}), ...(notes ? { notes } : {}), ...(verify ? { verify } : {}) }
        patch = { mergeChecks: rest({ commands: [], ...(full ? { full } : {}), ...(quick ? { quick } : {}) }) }
      } else if (key === 'quick') {
        parked.quick = quick
        patch = { mergeChecks: rest({ commands, ...(tiers ? { tiers } : {}), ...(notes ? { notes } : {}), ...(verify ? { verify } : {}), ...(full ? { full } : {}) }) }
      } else if (key === 'verify' && verify) {
        patch = { mergeChecks: { ...mc, verify: { ...verify, enabled: false } } }
      } else if (full) {
        if (full.autoRelease) parked.autoRelease = true
        patch = { mergeChecks: { ...mc, full: { commands: full.commands, ...(full.nightlyAt !== undefined ? { nightlyAt: full.nightlyAt } : {}) } } }
      }
    }
    // 关不掉（如 app 自动合并要用）时抛出原因，正在走的配置也不动
    if (patch) await this.d.update(patch)
    const e = this.state.entries.find((x) => x.key === key)
    const released = key === 'merge' && this.state.gate !== undefined
    if (released) await this.save((s) => void delete s.gate)
    if (e) await this.cancel(e)
    await this.save((s) => void (s.parked = { ...s.parked, ...parked, ...(parked.subs ? { subs: { ...s.parked.subs, ...parked.subs } } : {}) }))
    if (released) this.d.onReady()
  }

  /** 命令已经有了，打开它只要改这些；还要配置的返回 undefined。 */
  private readyPatch(key: CheckKey): ProjectSettingsPatch | undefined {
    const cfg = configOf(this.d.cfg())
    const mc: MergeChecks = cfg.mergeChecks ?? { commands: [] }
    const { merge, quick, autoRelease, subs } = this.state.parked
    const path = subPathOf(key)
    if (path !== undefined) {
      const checks = subs?.[path]
      return checks && { subRepos: (cfg.subRepos ?? []).map((r) => (r.path === path ? { ...r, checks } : r)) }
    }
    if (key === 'merge') return merge && { mergeChecks: { ...mc, ...merge } }
    if (key === 'quick') return quick && { mergeChecks: { ...mc, quick } }
    if (key === 'verify') return mc.verify && { mergeChecks: { ...mc, verify: { ...mc.verify, enabled: true } } }
    return mc.full && { mergeChecks: { ...mc, full: { ...mc.full, nightly: true, ...(autoRelease ? { autoRelease } : {}) } } }
  }

  private unpark(s: State, key: CheckKey): void {
    const path = subPathOf(key)
    if (path !== undefined) delete s.parked.subs?.[path]
    else if (key === 'nightly') delete s.parked.autoRelease
    else if (key === 'merge' || key === 'quick') delete s.parked[key]
  }

  // ---------- 确认卡 ----------

  /** 确认卡提交或有了结果。在确认服务的串行队列里调用，不能反过来等它。 */
  async onRequest(req: Pick<AgentRequest, 'id' | 'status' | 'ops' | 'error' | 'result' | 'note'>): Promise<void> {
    await this.load()
    if (req.status === 'pending') {
      const cfg = configOf(this.d.cfg())
      const keys = this.changed(cfg, req.ops)
      if (keys.length === 0) return
      const since = this.iso()
      await this.save((s) => {
        for (const key of keys) {
          const old = s.entries.find((e) => e.key === key)
          // 上一份已经允许、正在试跑的先走完
          if (old && (old.stage === 'trial' || old.stage === 'deciding')) continue
          const next: CheckEntry = { ...(old ?? { key, ...(checkConfigured(cfg, key) ? { again: true as const } : {}) }), stage: 'confirming', since, request: req.id }
          delete next.reason
          delete next.output
          s.entries = [...s.entries.filter((e) => e.key !== key), next]
        }
      })
      return
    }
    if (req.status === 'approved') return
    const why = { rejected: `你没有允许${req.note ? `（${req.note}）` : ''}`, expired: '确认卡 30 分钟没有处理，已作废', stale: req.result ?? '设置已经被改过', failed: req.error ?? '没有写进设置' }[req.status]
    const mine = (e: CheckEntry): boolean => e.request === req.id && e.stage === 'confirming'
    if (!this.state.entries.some(mine)) return
    await this.save((s) => {
      s.trials = s.trials.filter((t) => t.request !== req.id)
      if (req.status === 'rejected') this.drop(s, mine, why)
      else for (const e of s.entries.filter(mine)) this.fail(e, why)
    })
  }

  /** 用户允许后：要试跑的先留着，跑得起来才生效；不用试跑的直接写入。返回哪些字段由这里负责，以及告诉 Architect 的话。 */
  hold: NonNullable<AgentToolHandler['hold']> = async (ops, request) => {
    await this.load()
    const cfg = configOf(this.d.cfg())
    if (this.changed(cfg, ops).length === 0) return undefined
    const mine = ops.filter((o) => HELD_FIELDS.includes(o.field))
    const t: Trial = { request, ops: mine }
    if (this.steps(cfg, t).length === 0) {
      await this.write(t)
      await this.save((s) => void (s.entries = s.entries.filter((e) => e.request !== request)))
      return { fields: HELD_FIELDS, text: '不用试跑，已生效' }
    }
    await this.save((s) => {
      s.trials = [...s.trials.filter((x) => x.request !== request), t]
      for (const e of s.entries) if (e.request === request) Object.assign(e, { stage: 'trial', since: this.iso() })
    })
    this.kick()
    return { fields: HELD_FIELDS, text: '检查命令还没有生效：app 正在试跑，跑得起来才写进设置，结果会再通知你' }
  }

  private changed = (cfg: CheckConfig, ops: readonly AgentOp[]): CheckKey[] => changedChecks(overlay(cfg, ops, 'before'), overlay(cfg, ops, 'after'))
  private steps = (cfg: CheckConfig, t: Trial): TrialStep[] => trialSteps(overlay(cfg, t.ops, 'before'), overlay(cfg, t.ops, 'after'))

  // ---------- 试跑 ----------

  private kick(): void {
    if (!this.started || this.flight || this.d.busy() !== undefined) return
    const t = this.state.trials.find((x) => x.tests === undefined)
    if (!t) return
    const ctl = new AbortController()
    this.running = { request: t.request, ctl }
    this.flight = this.runTrial(t, ctl.signal)
      .catch((e: unknown) => this.d.log(`[合并检查] 试跑 ${t.request} 出错：${errText(e)}`))
      .finally(() => {
        this.flight = this.running = undefined
        this.d.onChange()
        // 被让出资源打断的等下一次 tick
        if (!ctl.signal.aborted) this.kick()
      })
    this.d.onChange()
  }

  private async runTrial(t: Trial, signal: AbortSignal): Promise<void> {
    let v: Verdict & { output?: string }
    try {
      v = await this.tryAll(t, signal)
    } catch (e) {
      v = { kind: 'broken', reason: errText(e) }
    } finally {
      await this.clean()
    }
    // 停下的重启后重跑；取消的已经不在列表里
    if (signal.aborted || !this.state.trials.includes(t)) return
    const names = labels(this.keysOf(t))
    if (v.kind === 'ok') return void (await this.apply(t))
    if (v.kind === 'tests') {
      const { tests } = v
      await this.save((s) => {
        t.tests = tests
        for (const e of s.entries) if (e.request === t.request) Object.assign(e, { stage: 'deciding', since: this.iso(), tests })
      })
      await this.d.tellUser(`${names}试跑完了：命令能跑，但有 ${tests.length} 个测试没通过。请到项目设置 → 合并检查里决定要不要打开。\n${tests.slice(0, TESTS_SHOWN).map((x) => `- ${x}`).join('\n')}`)
      return
    }
    await this.broken(t, v.reason, v.output)
  }

  private async tryAll(t: Trial, signal: AbortSignal): Promise<Verdict & { output?: string }> {
    const project = this.d.cfg()
    const steps = this.steps(configOf(project), t)
    const until = this.d.now() + TRIAL_MS
    const head = await this.d.git(project.repoPath, ['rev-parse', `refs/heads/${project.mainBranch}`])
    if (head.code !== 0) throw new Error(`读不到主工作分支 ${project.mainBranch}`)
    const dir = await this.d.workdir.prepare(head.stdout.trim(), signal)
    if (steps.some((s) => s.sub !== undefined)) {
      const bad = Object.entries(await this.d.fillSubRepos(dir)).filter(([path]) => steps.some((s) => s.sub === path))
      if (bad.length > 0) throw new Error(`子仓库没有准备好：${bad.map(([path, why]) => `${path}（${why}）`).join('；')}`)
    }
    const logFile = await this.cmds.open(`${t.request}-${this.d.now()}-1.log`)
    const tests = new Set<string>()
    for (const [i, step] of steps.entries()) {
      signal.throwIfAborted()
      const left = Math.floor((until - this.d.now()) / 1000)
      if (left <= 0) return { kind: 'broken', reason: '试跑总共超过 1 小时，已停止' }
      const cwd = step.sub === undefined ? dir : join(dir, step.sub)
      const command = await this.fill(step, cwd)
      if (this.running) this.running.current = { command, n: i + 1, total: steps.length, startedAt: this.d.now() }
      this.d.onChange()
      const r = await this.cmds.run({ logFile, cwd, command, timeoutSec: Math.min(COMMAND_SEC, left), signal, ...(step.sub !== undefined ? { root: dir } : {}) })
      signal.throwIfAborted()
      const v = trialVerdict(command, r)
      if (v.kind === 'broken') return { ...v, output: tail(r.output, OUTPUT_TAIL) }
      if (v.kind === 'tests') for (const x of v.tests) tests.add(x)
    }
    return tests.size > 0 ? { kind: 'tests', tests: [...tests] } : { kind: 'ok' }
  }

  private async fill(step: TrialStep, cwd: string): Promise<string> {
    if (step.pick === undefined) return step.command
    const r = await this.d.git(cwd, ['-c', 'core.quotePath=false', 'ls-files', '-z'])
    const files = r.stdout.split('\0').filter((f) => f !== '')
    const rules = step.pick === 'any' ? undefined : step.pick.map(globToRegExp)
    const file = rules ? files.find((f) => rules.some((re) => re.test(f))) : sampleFile(files)
    if (file === undefined) throw new Error(`${step.command}：仓库里没有文件符合 ${step.pick === 'any' ? '要求' : step.pick.join('、')}，没法试跑`)
    return fillFiles(step.command, [file])
  }

  private async clean(): Promise<void> {
    await this.d.workdir.clean().catch((e: unknown) => this.d.log(`[合并检查] 清理试跑目录失败：${errText(e)}`))
  }

  // ---------- 收尾 ----------

  private keysOf = (t: Trial): CheckKey[] => this.changed(configOf(this.d.cfg()), t.ops)

  /** 写进项目设置；用户打开的开关一起打开。 */
  private async write(t: Trial): Promise<void> {
    const project = this.d.cfg() as unknown as Record<string, JsonValue | undefined>
    const changed = t.ops.find((op) => !sameJson(this.current(project, op.field), op.before))
    if (changed) throw new Error(`「${changed.fieldLabel}」在这期间被改过`)
    const patch = structuredClone(Object.fromEntries(t.ops.map((op) => [op.field, op.after]))) as ProjectSettingsPatch
    const mine = this.state.entries.filter((e) => e.request === t.request)
    const open = (k: CheckKey): boolean => mine.some((e) => e.key === k && e.open)
    const mc = patch.mergeChecks
    if (mc?.verify && open('verify')) mc.verify = { ...mc.verify, enabled: true }
    if (mc?.full && open('nightly')) mc.full = { ...mc.full, nightly: true }
    if (mine.some((e) => e.appMerge)) patch.appMerge = true
    await this.d.update(patch)
  }

  private current(project: Record<string, JsonValue | undefined>, field: string): JsonValue {
    const v = project[field]
    if (field !== 'subRepos' || !Array.isArray(v)) return v === undefined ? null : v
    return withoutLegacyBranch(v as unknown as SubRepoConfig[]) as unknown as JsonValue
  }

  private async apply(t: Trial): Promise<void> {
    const keys = this.keysOf(t)
    try {
      await this.write(t)
    } catch (e) {
      return this.broken(t, `没有写进设置：${errText(e)}`)
    }
    await this.save((s) => {
      s.trials = s.trials.filter((x) => x !== t)
      s.entries = s.entries.filter((e) => e.request !== t.request)
      for (const k of keys) this.unpark(s, k)
    })
    const skipped = t.tests ? `（${t.tests.length} 个测试没通过，用户决定照样使用）` : ''
    this.tell(`done:${t.request}`, `${t.request} 试跑完成${skipped}，${labels(keys)}已生效。`)
    await this.d.tellUser(`${labels(keys)}已生效${t.tests ? '' : '，试跑通过'}。`)
    await this.tick()
  }

  /** 跑不起来：设置不动，原因交给 Architect。 */
  private async broken(t: Trial, reason: string, output?: string): Promise<void> {
    const keys = this.keysOf(t)
    await this.save((s) => {
      s.trials = s.trials.filter((x) => x !== t)
      for (const e of s.entries) if (e.request === t.request) this.fail(e, reason, output)
    })
    this.tell(`broken:${t.request}`, `${t.request} 没有生效，设置保持原样。试跑结果：${reason}${output ? `\n\n\`\`\`\n${output}\n\`\`\`` : ''}\n\n请根据原因修改后重新提交（用户要再确认一次）；看不出怎么改就问用户。`)
    await this.d.tellUser(`${labels(keys)}没跑通，设置没有改：${reason}。已经交给 Architect 修改。`)
  }

  /** 用户不要这份配置了。 */
  private async finish(t: Trial, why: string): Promise<void> {
    await this.save((s) => {
      s.trials = s.trials.filter((x) => x !== t)
      this.drop(s, (e) => e.request === t.request, why)
    })
    if (this.running?.request === t.request) this.running.ctl.abort()
  }

  /** 去掉记录，回到原来的设置。新项目的合并检查还没配置好，留着说明为什么不能合并。 */
  private drop(s: State, match: (e: CheckEntry) => boolean, why: string): void {
    const gone = s.entries.filter(match)
    s.entries = s.entries.filter((e) => !gone.includes(e))
    const merge = gone.find((e) => e.key === 'merge')
    if (s.gate && merge) {
      this.fail(merge, why)
      s.entries.push(merge)
    }
  }

  private fail(e: CheckEntry, reason: string, output?: string): void {
    delete e.tests
    delete e.output
    Object.assign(e, { stage: 'failed', since: this.iso(), reason, ...(output ? { output } : {}) })
  }

  private tell(key: string, text: string): void {
    this.d.tellArchitect(`check-setup:${key}`, `${FLAGSHIP_EVENT} ${text}`)
  }

  private iso = (): string => new Date(this.d.now()).toISOString()

  // ---------- 落盘 ----------

  private load(): Promise<void> {
    this.loading ??= readDataFile(join(this.d.dir, CHECK_SETUP_FILE), asObject).then(
      (v) => {
        const raw = v as Partial<State> | undefined
        this.state = { entries: raw?.entries ?? [], trials: raw?.trials ?? [], parked: raw?.parked ?? {}, ...(raw?.gate ? { gate: true } : {}) }
      },
      (e: unknown) => {
        this.loading = undefined
        throw e
      }
    )
    return this.loading
  }

  private async save(edit: (s: State) => void): Promise<void> {
    await this.load()
    edit(this.state)
    const text = `${JSON.stringify(this.state, null, 2)}\n`
    const next = this.chain.then(() => writeFileAtomic(join(this.d.dir, CHECK_SETUP_FILE), text))
    this.chain = next.catch(() => undefined)
    await next
    this.d.onChange()
  }
}
