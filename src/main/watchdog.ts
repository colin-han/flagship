import type { SessionRuntime } from '../shared/types'

/** 巡检告警事件（error 事件）的文本前缀：`巡检：<标签>：<详情>`，notifier 据此发系统通知。 */
export const WATCHDOG_PREFIX = '巡检：'

/** 巡检阈值（分钟 / 次数），settings.json 的 `watchdog` 可覆盖。 */
export interface WatchdogThresholds {
  /** 是否启用，默认 true */
  enabled: boolean
  /** 巡检间隔（秒） */
  intervalSec: number
  /** busy 持续超过多少分钟才可能算"卡住" */
  stuckBusyMin: number
  /** 同时 PTY 超过多少分钟没有任何输出才算卡住 */
  stuckSilentMin: number
  /** 会话离线 / 失败（且不是用户手动停止）持续多少分钟才告警（避开启动 / 重启的瞬时状态） */
  offlineMin: number
  /** reviewer 的集成目录持续多少分钟不干净才告警 */
  dirtyMin: number
  /** 同一问题多少分钟内不重复告警 */
  dedupeMin: number
  /** MCP 自检连续失败多少次才告警 */
  mcpFailures: number
}

export const DEFAULT_WATCHDOG: WatchdogThresholds = {
  enabled: true,
  intervalSec: 60,
  stuckBusyMin: 20,
  stuckSilentMin: 10,
  offlineMin: 2,
  dirtyMin: 10,
  dedupeMin: 30,
  mcpFailures: 2
}

/** 一个被巡检的项目（已加载并有窗口使用）。 */
export interface WatchdogProject {
  slug: string
  sessions: readonly SessionRuntime[]
  /** 用户在界面手动停止的会话名：离线不算异常 */
  manuallyStopped: ReadonlySet<string>
  /** 项目里 triage 的会话名（项目级问题如 MCP 异常挂在它名下通知） */
  anchor: string
}

export interface WatchdogReport {
  slug: string
  /** 去重键 */
  key: string
  /** 问题所属会话（项目级问题为 anchor） */
  session: string
  /** 标签，如"可能卡住" */
  label: string
  /** 详情 */
  detail: string
}

export interface WatchdogDeps {
  thresholds: WatchdogThresholds
  now?: () => number
  projects: () => WatchdogProject[]
  /** PTY 最近一次输出的时间（毫秒）；未挂载 / 从未输出返回 undefined */
  lastOutputAt: (sessionName: string) => number | undefined
  /** 本地 MCP 服务自检：服务在响应返回 true */
  probeMcp: () => Promise<boolean>
  /** reviewer 的集成目录是否有未提交改动（git status --porcelain 非空） */
  gitDirty: (cwd: string) => Promise<boolean>
  /** 写 error 事件（已去重） */
  report: (r: WatchdogReport) => void
  /** 在对应会话上显示 / 清除异常原因（左栏） */
  setAlert: (slug: string, session: string, text: string | undefined) => void
  onError?: (message: string) => void
}

interface Problem {
  key: string
  session: string
  label: string
  detail: string
}

const MIN = 60_000

/**
 * 会话异常巡检（只告警，不自动重启、不修改任何东西）：
 * 卡住（busy 很久且 PTY 长时间无输出）、意外离线 / 失败、MCP 服务无响应、reviewer 集成目录长时间不干净。
 */
export class Watchdog {
  private readonly busySince = new Map<string, number>()
  private readonly offlineSince = new Map<string, number>()
  private readonly dirtySince = new Map<string, number>()
  private readonly lastReported = new Map<string, number>()
  /** 当前已显示异常原因的会话（slug:会话名），问题消失时清除 */
  private readonly alerted = new Set<string>()
  private mcpFailures = 0

  constructor(private readonly deps: WatchdogDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  async tick(): Promise<void> {
    const t = this.deps.thresholds
    if (!t.enabled) return
    const now = this.now()
    const projects = this.deps.projects()
    const mcpDown = await this.checkMcp(t)
    const activeAlerts = new Set<string>()
    for (const p of projects) {
      const problems: Problem[] = [...this.sessionProblems(p, now, t)]
      try {
        const dirty = await this.integrationProblem(p, now, t)
        if (dirty) problems.push(dirty)
      } catch (e) {
        this.deps.onError?.(`检查集成目录失败：${e instanceof Error ? e.message : String(e)}`)
      }
      if (mcpDown) {
        problems.push({ key: 'mcp', session: p.anchor, label: 'MCP 服务异常', detail: `本地 MCP 服务连续 ${this.mcpFailures} 次自检无响应，agent 的看板工具可能不可用` })
      }
      for (const pr of problems) {
        activeAlerts.add(`${p.slug}:${pr.session}`)
        this.deps.setAlert(p.slug, pr.session, `${pr.label}：${pr.detail}`)
        this.maybeReport(p.slug, pr, now, t)
      }
    }
    // 问题已消失的会话：清除左栏的异常原因。
    for (const key of [...this.alerted]) {
      if (activeAlerts.has(key)) continue
      this.alerted.delete(key)
      const i = key.indexOf(':')
      this.deps.setAlert(key.slice(0, i), key.slice(i + 1), undefined)
    }
    for (const key of activeAlerts) this.alerted.add(key)
  }

  private async checkMcp(t: WatchdogThresholds): Promise<boolean> {
    let ok: boolean
    try {
      ok = await this.deps.probeMcp()
    } catch {
      ok = false
    }
    this.mcpFailures = ok ? 0 : this.mcpFailures + 1
    return this.mcpFailures >= t.mcpFailures
  }

  private *sessionProblems(p: WatchdogProject, now: number, t: WatchdogThresholds): Generator<Problem> {
    const seen = new Set<string>()
    for (const s of p.sessions) {
      seen.add(s.name)
      // busy 起点
      if (s.status === 'busy') {
        if (!this.busySince.has(s.name)) this.busySince.set(s.name, now)
      } else this.busySince.delete(s.name)
      // 离线 / 失败起点（手动停止不算）
      const down = (s.status === 'offline' || s.status === 'failed') && !p.manuallyStopped.has(s.name)
      if (down) {
        if (!this.offlineSince.has(s.name)) this.offlineSince.set(s.name, now)
      } else this.offlineSince.delete(s.name)

      const busyFor = this.busySince.has(s.name) ? now - (this.busySince.get(s.name) as number) : 0
      const last = this.deps.lastOutputAt(s.name)
      if (s.status === 'busy' && busyFor >= t.stuckBusyMin * MIN && last !== undefined && now - last >= t.stuckSilentMin * MIN) {
        yield {
          key: `stuck:${s.name}`,
          session: s.name,
          label: '可能卡住',
          detail: `已忙碌 ${Math.floor(busyFor / MIN)} 分钟，且 ${Math.floor((now - last) / MIN)} 分钟没有任何输出`
        }
      }
      const downFor = this.offlineSince.has(s.name) ? now - (this.offlineSince.get(s.name) as number) : 0
      if (down && downFor >= t.offlineMin * MIN) {
        yield {
          key: `offline:${s.name}`,
          session: s.name,
          label: s.status === 'failed' ? '会话失败' : '意外离线',
          detail: `会话${s.status === 'failed' ? '处于失败状态' : '已离线'}超过 ${Math.floor(downFor / MIN)} 分钟，不是在界面手动停止的${s.error ? `（${s.error}）` : ''}`
        }
      }
    }
    // 已不在列表里的会话（如被删除的 worker）：清理状态
    for (const m of [this.busySince, this.offlineSince]) for (const name of [...m.keys()]) if (!seen.has(name) && name.startsWith(`${p.slug}-`)) m.delete(name)
  }

  private async integrationProblem(p: WatchdogProject, now: number, t: WatchdogThresholds): Promise<Problem | undefined> {
    const reviewer = p.sessions.find((s) => s.role === 'reviewer')
    const key = `dirty:${p.slug}`
    if (!reviewer || !reviewer.cwd || reviewer.status === 'offline' || reviewer.status === 'failed') {
      this.dirtySince.delete(key)
      return undefined
    }
    if (!(await this.deps.gitDirty(reviewer.cwd))) {
      this.dirtySince.delete(key)
      return undefined
    }
    const since = this.dirtySince.get(key) ?? now
    this.dirtySince.set(key, since)
    if (now - since < t.dirtyMin * MIN) return undefined
    return {
      key,
      session: reviewer.name,
      label: '集成目录不干净',
      detail: `${reviewer.cwd} 有未提交的改动已超过 ${Math.floor((now - since) / MIN)} 分钟（合并会被"暂缓"，需要用户清理）`
    }
  }

  private maybeReport(slug: string, pr: Problem, now: number, t: WatchdogThresholds): void {
    const key = `${slug}:${pr.key}`
    const last = this.lastReported.get(key)
    if (last !== undefined && now - last < t.dedupeMin * MIN) return
    this.lastReported.set(key, now)
    this.deps.report({ slug, key: pr.key, session: pr.session, label: pr.label, detail: pr.detail })
  }
}
