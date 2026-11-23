import { validateWorkerName } from '../../shared/roles'
import type { EventLog } from '../store/eventLog'
import type { WatcherConfig, WatcherDetail, WatcherFileKind, WatcherStatus, WatcherView } from '../../shared/watcher'
import type { WatcherRunner } from './watcherRunner'
import { WATCHER_DEFAULTS, type WatcherStore, type WatcherUpdate } from './watcherStore'

export type { WatcherDetail, WatcherView }

export interface WatcherServiceDeps {
  slug: string
  store: WatcherStore
  runner: WatcherRunner
  events: EventLog
  /** 项目里已有的全部角色名（校验新 watcher 名） */
  roles: () => string[]
  /** 角色名 → 会话名（与运行时会话的命名一致：dev / prod 前缀不同，TK-292） */
  sessionName: (role: string) => string
  /** 未归档的 scheduler 名（watcher 名不能与之重名，@ 解析不能有歧义；TK-149） */
  schedulerNames?: () => Promise<string[]>
  /** 创建 watcher 会话（写项目配置、worktree、启动会话；失败抛出） */
  createSession: (role: string, model?: string) => Promise<void>
  /** 移除 watcher 会话（停止并从项目配置删除；保留 worktree） */
  removeSession: (role: string) => Promise<void>
}

export interface WatcherCreateInput {
  name: string
  script: string
  instructions: string
  model?: string
  debounceSec?: number
  minIntervalSec?: number
  maxBatchLines?: number
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 项目级 watcher 服务：配置存储 + 脚本运行器 + 会话创建 / 移除 + 时间线事件，MCP 工具与界面 IPC 共用。 */
export class WatcherService {
  constructor(private readonly d: WatcherServiceDeps) {}

  private sessionName(name: string): string {
    return this.d.sessionName(name)
  }

  /** 应运行：已启用、已批准、未归档。 */
  private static runnable(c: WatcherConfig): boolean {
    return c.enabled && c.approved && c.archived !== true
  }

  private summaryOf(c: WatcherConfig, st: WatcherStatus): string {
    if (c.archived) return '已归档'
    if (!c.approved) return '待用户批准（批准前脚本不会运行）'
    if (!c.enabled) return '已停用'
    return { starting: '启动中', running: '运行中', backoff: `脚本异常，退避重启中（连续失败 ${st.failures} 次）`, failed: '脚本连续失败，已停止重启', stopped: '未运行' }[st.state]
  }

  private view(name: string, config: WatcherConfig): WatcherView {
    const status = this.d.runner.status(name)
    return { name, sessionName: this.sessionName(name), config, status, summary: this.summaryOf(config, status) }
  }

  async create(actor: string, input: WatcherCreateInput): Promise<WatcherView> {
    const name = input.name.trim()
    const problem = validateWorkerName(name, this.d.roles())
    if (problem) throw new Error(`watcher 名字不合法：${problem}`)
    if ((await this.d.schedulerNames?.())?.includes(name)) throw new Error(`watcher 名字不合法：${name} 与已有的计划任务重名`)
    if (!input.script.trim()) throw new Error('watch 脚本不能为空')
    if (!input.instructions.trim()) throw new Error('处理要求不能为空')
    const config = await this.d.store.create(name, {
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
      throw new Error(`创建 watcher 会话失败：${errMsg(e)}`, { cause: e })
    }
    await this.d.events.append({
      actor,
      kind: 'watcher_created',
      ref: name,
      text: `创建 watcher ${name}（待用户批准后启动脚本；debounce ${config.debounceSec}s，最小间隔 ${config.minIntervalSec}s，每批最多 ${config.maxBatchLines} 行）`
    })
    return this.view(name, config)
  }

  async list(opts: { includeArchived?: boolean } = {}): Promise<WatcherView[]> {
    return (await this.d.store.list(opts)).map((w) => this.view(w.name, w.config))
  }

  async get(name: string): Promise<WatcherDetail> {
    const f = await this.d.store.get(name)
    return { ...this.view(name, f.config), script: f.script, instructions: f.instructions, history: await this.d.store.history(name), batches: this.d.runner.recentBatches(name) }
  }

  /** 改脚本 / 处理要求 / 启停 / 节流参数：写 history、时间线记"谁改了什么"（含 diff 摘要）；改脚本重启脚本进程，改处理要求下一批生效。 */
  async update(name: string, actor: string, patch: WatcherUpdate): Promise<WatcherView> {
    if (patch.script !== undefined && !patch.script.trim()) throw new Error('watch 脚本不能为空')
    if (patch.instructions !== undefined && !patch.instructions.trim()) throw new Error('处理要求不能为空')
    const r = await this.d.store.update(name, patch)
    if (r.summary.length > 0) {
      await this.d.events.append({ actor, kind: 'watcher_updated', ref: name, text: `${actor} 修改 watcher ${name}：${r.summary.join('；')}` })
    }
    await this.sync(name, r.config, r.scriptChanged)
    return this.view(name, r.config)
  }

  /** 读取某个历史版本的全文（界面 diff 预览）。 */
  historyText(name: string, kind: WatcherFileKind, version: string): Promise<string> {
    return this.d.store.readHistory(name, kind, version)
  }

  /** 用户批准（界面）：批准后才启动脚本。 */
  async approve(name: string, actor: string): Promise<WatcherView> {
    const before = (await this.d.store.get(name)).config
    const config = await this.d.store.approve(name)
    if (!before.approved) await this.d.events.append({ actor, kind: 'watcher_updated', ref: name, text: `${actor} 批准了 watcher ${name}，脚本开始运行` })
    await this.sync(name, config, false)
    return this.view(name, config)
  }

  /** 回退到历史版本（界面）：等同于用该版本内容 update。 */
  async revert(name: string, actor: string, kind: WatcherFileKind, version: string): Promise<WatcherView> {
    const text = await this.d.store.readHistory(name, kind, version)
    return this.update(name, actor, kind === 'script' ? { script: text } : { instructions: text })
  }

  /** 立即重启脚本（界面）；失败计数清零。 */
  async restart(name: string, actor: string): Promise<WatcherView> {
    const { config } = await this.d.store.get(name)
    if (!WatcherService.runnable(config)) throw new Error(`watcher ${name} 当前不会运行（${this.summaryOf(config, this.d.runner.status(name))}）`)
    await this.d.events.append({ actor, kind: 'watcher_run', ref: name, text: `${actor} 重启 watcher ${name} 的脚本` })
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
    await this.d.events.append({ actor, kind: 'watcher_updated', ref: name, text: `${actor} 归档了 watcher ${name}（停止脚本与会话，文件保留）` })
  }

  private async sync(name: string, config: WatcherConfig, scriptChanged: boolean): Promise<void> {
    if (!WatcherService.runnable(config)) {
      this.d.runner.stop(name)
      return
    }
    if (scriptChanged || !this.d.runner.isRunning(name)) await this.d.runner.restart(name)
  }

  /** 项目激活：启动全部应运行的 watcher。 */
  async activate(): Promise<void> {
    for (const w of await this.d.store.list()) {
      if (WatcherService.runnable(w.config)) await this.d.runner.start(w.name)
    }
  }

  /** 项目关闭 / app 退出：停止全部脚本（进程组）。 */
  deactivate(): void {
    this.d.runner.stopAll()
  }

  static readonly DEFAULTS = WATCHER_DEFAULTS
}
