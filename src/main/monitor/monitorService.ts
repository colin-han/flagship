import { internalMonitorName, monitorLabel, resolveMonitor } from '../../shared/monitorIdentity'
import { validateDisplayName } from '../../shared/workerIdentity'
import type { EventLog } from '../store/eventLog'
import type { NewItem } from '../store/timeline/timelineDb'
import type { MonitorConfig, MonitorDetail, MonitorFileKind, MonitorStatus, MonitorView } from '../../shared/monitor'
import type { MonitorRunner } from './monitorRunner'
import { MONITOR_DEFAULTS, type MonitorStore, type MonitorUpdate } from './monitorStore'

export type { MonitorDetail, MonitorView }

export interface MonitorServiceDeps {
  slug: string
  store: MonitorStore
  runner: MonitorRunner
  events: EventLog
  /** 同项目内 worker 与 scheduler 的显示名：Monitor 显示名不能与之重名（D-56） */
  foreignNames: () => Promise<readonly string[]>
  /** 项目里已有的全部角色名（新 Monitor 的内部名 m-<n> 不能撞） */
  roles: () => string[]
  /** 角色名 → 会话名（与运行时会话的命名一致：dev / prod 前缀不同，TK-292） */
  sessionName: (role: string) => string
  /** 创建 Monitor 会话（写项目配置、worktree、启动会话；失败抛出） */
  createSession: (role: string, model?: string) => Promise<void>
  /** 移除 Monitor 会话（停止并从项目配置删除；保留 worktree） */
  removeSession: (role: string) => Promise<void>
  /** 处理要求变化后重写该 Monitor 的提示词（处理要求并入系统提示词，D-82 q4）；失败自行记录，不抛出 */
  refreshPrompt: (role: string) => Promise<void>
  /** 旧 Monitor 改到主工作目录的迁移（TK-660）：项目激活与批准后启动，项目关闭时停 */
  migration?: { start: () => void; stop: () => void }
}

export interface MonitorCreateInput {
  /** 显示名（必填）；内部名按编号生成 m-<n> */
  name: string
  script: string
  instructions: string
  model?: string
  debounceSec?: number
  minIntervalSec?: number
  maxBatchLines?: number
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 项目级 Monitor 服务：配置存储 + 脚本运行器 + 会话创建 / 移除 + 时间线事件，MCP 工具与界面 IPC 共用。 */
/** 事件的 ref 是内部名；时间线按编号 M-n 归属。 */
const about = (c: MonitorConfig): Pick<NewItem, 'objects'> => (c.monitorId === undefined ? {} : { objects: [{ object: `M-${c.monitorId}`, role: 'about' }] })

export class MonitorService {
  constructor(private readonly d: MonitorServiceDeps) {}

  private migrated: Promise<void> | undefined

  /** 首次使用前给旧 Monitor 补 M-n 编号与显示名（幂等，改写前备份）。 */
  private ensureMigrated(): Promise<void> {
    this.migrated ??= this.d.store.migrateIdentities().then((notes) => {
      for (const n of notes) console.log(`[迁移] Monitor 编号（D-56）：${n}`)
    })
    return this.migrated
  }

  /** 同项目内其他 worker / scheduler / Monitor 的显示名（排除 except 这个 Monitor 自己与已归档的）。 */
  private async otherNames(except?: string): Promise<string[]> {
    const mine = (await this.d.store.list()).filter((w) => w.name !== except).map((w) => w.config.displayName ?? w.name)
    return [...(await this.d.foreignNames()), ...mine]
  }

  /** 把 `M-n` / 显示名 / 内部名 / 会话名解析成内部名；找不到抛错。显示名重名时报错并提示改用编号。 */
  async resolve(input: string): Promise<string> {
    await this.ensureMigrated()
    const all = await this.d.store.list({ includeArchived: true })
    const live = all.filter((w) => !w.config.archived)
    const hit = resolveMonitor(input, live, (n) => this.sessionName(n)) ?? resolveMonitor(input, all, (n) => this.sessionName(n))
    if (!hit) throw new Error(`未知的 Monitor：${input}（M-n、显示名、内部名或会话名均可；可用 monitor_list 查看）`)
    return hit.name
  }

  private sessionName(name: string): string {
    return this.d.sessionName(name)
  }

  /** 应运行：已启用、已批准、未归档。 */
  private static runnable(c: MonitorConfig): boolean {
    return c.enabled && c.approved && c.archived !== true
  }

  private summaryOf(c: MonitorConfig, st: MonitorStatus): string {
    if (c.archived) return '已归档'
    if (!c.approved) return '待用户批准（批准前脚本不会运行）'
    if (!c.enabled) return '已停用'
    return { starting: '启动中', running: '运行中', backoff: `脚本异常，退避重启中（连续失败 ${st.failures} 次）`, failed: '脚本连续失败，已停止重启', stopped: '未运行' }[st.state]
  }

  private view(name: string, config: MonitorConfig): MonitorView {
    const status = this.d.runner.status(name)
    return { name, label: monitorLabel(name, config), sessionName: this.sessionName(name), config, status, summary: this.summaryOf(config, status) }
  }

  async create(actor: string, input: MonitorCreateInput): Promise<MonitorView> {
    await this.ensureMigrated()
    const displayName = input.name.trim()
    const problem = validateDisplayName(displayName, await this.otherNames())
    if (problem) throw new Error(`Monitor 显示名不合法：${problem}`)
    // 编号项目内自增（含已归档，不复用）；内部名 m-<n> 若已被角色占用就继续往后找
    let monitorId = await this.d.store.nextMonitorId()
    const roles = this.d.roles()
    while (roles.includes(internalMonitorName(monitorId)) || (await this.d.store.exists(internalMonitorName(monitorId)))) monitorId++
    const name = internalMonitorName(monitorId)
    if (!input.script.trim()) throw new Error('watch 脚本不能为空')
    if (!input.instructions.trim()) throw new Error('处理要求不能为空')
    const config = await this.d.store.create(name, {
      monitorId,
      displayName,
      script: input.script,
      instructions: input.instructions,
      createdBy: actor,
      approved: false,
      debounceSec: input.debounceSec,
      minIntervalSec: input.minIntervalSec,
      maxBatchLines: input.maxBatchLines
    })
    try {
      await this.d.createSession(name, input.model)
    } catch (e) {
      await this.d.store.archive(name).catch(() => undefined) // 会话没建成：不留一个半成品在运行
      throw new Error(`创建 Monitor 会话失败：${errMsg(e)}`, { cause: e })
    }
    await this.d.events.append({
      actor,
      kind: 'monitor_created',
      ref: name,
      text: `创建 Monitor ${monitorLabel(name, config)}（待用户批准后启动脚本；debounce ${config.debounceSec}s，最小间隔 ${config.minIntervalSec}s，每批最多 ${config.maxBatchLines} 行）`
    }, about(config))
    return this.view(name, config)
  }

  async list(opts: { includeArchived?: boolean } = {}): Promise<MonitorView[]> {
    await this.ensureMigrated()
    return (await this.d.store.list(opts)).map((w) => this.view(w.name, w.config))
  }

  async get(name: string): Promise<MonitorDetail> {
    await this.ensureMigrated()
    const f = await this.d.store.get(name)
    return { ...this.view(name, f.config), script: f.script, instructions: f.instructions, history: await this.d.store.history(name), batches: this.d.runner.recentBatches(name) }
  }

  /** 改显示名（不检查引用、不要求唯一）：时间线记"谁把什么改成什么"。 */
  async rename(name: string, actor: string, displayName: string): Promise<MonitorView> {
    await this.ensureMigrated()
    const next = displayName.trim()
    const problem = validateDisplayName(next, await this.otherNames(name))
    if (problem) throw new Error(`Monitor 显示名不合法：${problem}`)
    const { config, before } = await this.d.store.rename(name, next)
    if (before !== next) await this.d.events.append({ actor, kind: 'monitor_updated', ref: name, text: `${actor} 把 Monitor ${monitorLabel(name, config).replace(/（.*）$/, '')} 的显示名由「${before}」改为「${next}」` }, about(config))
    return this.view(name, config)
  }

  /** 改脚本 / 处理要求 / 启停 / 节流参数：写 history、时间线记"谁改了什么"（含 diff 摘要）；改脚本重启脚本进程，改处理要求下一批生效。 */
  async update(name: string, actor: string, patch: MonitorUpdate & { displayName?: string }): Promise<MonitorView> {
    if (patch.displayName !== undefined) {
      const { displayName, ...rest } = patch
      await this.rename(name, actor, displayName)
      if (Object.keys(rest).length === 0) return this.view(name, (await this.d.store.get(name)).config)
      return this.update(name, actor, rest)
    }
    if (patch.script !== undefined && !patch.script.trim()) throw new Error('watch 脚本不能为空')
    if (patch.instructions !== undefined && !patch.instructions.trim()) throw new Error('处理要求不能为空')
    const r = await this.d.store.update(name, patch)
    if (r.summary.length > 0) {
      await this.d.events.append({ actor, kind: 'monitor_updated', ref: name, text: `${actor} 修改 Monitor ${name}：${r.summary.join('；')}` }, about(r.config))
    }
    if (r.instructionsChanged) await this.d.refreshPrompt(name)
    await this.sync(name, r.config, r.scriptChanged)
    return this.view(name, r.config)
  }

  /** 读取某个历史版本的全文（界面 diff 预览）。 */
  historyText(name: string, kind: MonitorFileKind, version: string): Promise<string> {
    return this.d.store.readHistory(name, kind, version)
  }

  /** 用户批准（界面）：批准后才启动脚本。 */
  async approve(name: string, actor: string): Promise<MonitorView> {
    const before = (await this.d.store.get(name)).config
    const config = await this.d.store.approve(name)
    if (!before.approved) await this.d.events.append({ actor, kind: 'monitor_updated', ref: name, text: `${actor} 批准了 Monitor ${name}，脚本开始运行` }, about(config))
    await this.sync(name, config, false)
    this.d.migration?.start()
    return this.view(name, config)
  }

  /** 回退到历史版本（界面）：等同于用该版本内容 update。 */
  async revert(name: string, actor: string, kind: MonitorFileKind, version: string): Promise<MonitorView> {
    const text = await this.d.store.readHistory(name, kind, version)
    return this.update(name, actor, kind === 'script' ? { script: text } : { instructions: text })
  }

  /** 立即重启脚本（界面）；失败计数清零。 */
  async restart(name: string, actor: string): Promise<MonitorView> {
    const { config } = await this.d.store.get(name)
    if (!MonitorService.runnable(config)) throw new Error(`monitor ${name} 当前不会运行（${this.summaryOf(config, this.d.runner.status(name))}）`)
    await this.d.events.append({ actor, kind: 'monitor_run', ref: name, text: `${actor} 重启 Monitor ${name} 的脚本` }, about(config))
    await this.d.runner.restart(name)
    return this.view(name, config)
  }

  /** 删除 = 归档：停止脚本、移除会话，文件保留。 */
  async remove(name: string, actor: string): Promise<void> {
    const cur = await this.d.store.get(name)
    if (cur.config.archived) return
    this.d.runner.stop(name)
    await this.d.store.archive(name)
    await this.d.removeSession(name)
    await this.d.events.append({ actor, kind: 'monitor_updated', ref: name, text: `${actor} 归档了 Monitor ${name}（停止脚本与会话，文件保留）` }, about(cur.config))
  }

  private async sync(name: string, config: MonitorConfig, scriptChanged: boolean): Promise<void> {
    if (!MonitorService.runnable(config)) {
      this.d.runner.stop(name)
      return
    }
    if (scriptChanged || !this.d.runner.isRunning(name)) await this.d.runner.restart(name)
  }

  /** 项目激活：启动全部应运行的 Monitor。 */
  async activate(): Promise<void> {
    await this.ensureMigrated()
    for (const w of await this.d.store.list()) {
      if (MonitorService.runnable(w.config)) await this.d.runner.start(w.name)
    }
    this.d.migration?.start()
  }

  /** 项目关闭 / app 退出：停止全部脚本（进程组）。 */
  deactivate(): void {
    this.d.migration?.stop()
    this.d.runner.stopAll()
  }

  /** app 退出：立即结束全部脚本（进程组），不等宽限（TK-671）。 */
  stopForExit(): void {
    this.d.runner.stopAllForExit()
  }

  static readonly DEFAULTS = MONITOR_DEFAULTS
}
