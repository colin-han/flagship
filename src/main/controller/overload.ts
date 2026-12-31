import { IPC_PUSH } from '../../shared/ipc'
import type { ExecStatsView, SystemLoadInfo } from '../../shared/types'
import { appendExecLog } from '../execLog'
import { execSnapshot, formatExecStats, resetExecStats, takeLogWindow } from '../execStats'
import { killPlan, scanProcesses, type ProcInfo } from '../procScan'
import { EXEC_LOG_MS, PROC_SCAN_MIN_MS, USER } from './constants'
import type { WindowId } from './types'
import type { AppController } from '../appController'
import { FLAGSHIP_EVENT } from '../../shared/messagePrefix'

/** OverloadService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type OverloadServiceHost = Pick<AppController, 'deps' | 'deliver' | 'requireBound'>

/** 系统过载、长时间运行的命令、子进程统计（TK-75 / TK-81） */
export class OverloadService {
  private systemLoad: SystemLoadInfo | undefined
  execLogTimer: ReturnType<typeof setInterval> | undefined
  private procCache: { at: number; procs: ProcInfo[] } | undefined

  private readonly h: OverloadServiceHost

  constructor(h: OverloadServiceHost) {
    this.h = h
  }

  /** 巡检用的进程快照：每 PROC_SCAN_MIN_MS 最多扫描一次（`ps` 在端点安全软件下代价高，TK-81）。终止命令用实时扫描，不走这里。 */
  async throttledScan(): Promise<ProcInfo[]> {
    const now = Date.now()
    if (this.procCache && now - this.procCache.at < PROC_SCAN_MIN_MS) return this.procCache.procs
    const procs = await (this.h.deps.proc?.scan ?? scanProcesses)()
    this.procCache = { at: now, procs }
    return procs
  }

  /** 系统过载状态变化时推送给所有窗口（界面顶部提示）。 */
  setSystemLoad(info: SystemLoadInfo | undefined): void {
    if (JSON.stringify(info) === JSON.stringify(this.systemLoad)) return
    this.systemLoad = info
    this.h.deps.host.broadcast(IPC_PUSH.systemLoad, info ?? null)
  }

  /** 子进程创建统计；reset 时返回后清零。 */
  async getExecStats(reset = false): Promise<ExecStatsView> {
    const snap = execSnapshot()
    if (reset) resetExecStats()
    return snap
  }

  async getSystemLoad(): Promise<SystemLoadInfo | null> {
    return this.systemLoad ?? null
  }

  /**
   * 终止会话下一个长时间运行的命令（用户在左栏点【终止】）：确认后对该命令的进程组发 SIGTERM（与会话共用进程组时只终止该命令的进程树，
   * 不会连会话一起杀掉），10 秒后仍在运行再 SIGKILL，并给会话注入通知。只允许终止该会话的子孙进程；不会自动终止。
   */
  async killCommand(windowId: WindowId, role: string, pid: number): Promise<{ ok: boolean; detail?: string }> {
    const ctx = this.h.requireBound(windowId)
    const rt = ctx.sessions.list().find((s) => s.role === role)
    if (!rt || rt.pid === undefined) throw new Error(`会话 ${role} 没有运行中的进程`)
    const cmd = rt.longRunning?.find((c) => c.pid === pid)
    if (!cmd) throw new Error('该命令已经不在运行（或不再是长时间运行的命令）')
    const ok = await this.h.deps.host.confirm(windowId, {
      message: `终止 ${rt.name} 下的命令 ${cmd.summary}？`,
      detail: `已运行 ${cmd.minutes} 分钟（CPU ${cmd.cpu}%）。\n${cmd.command}\n\n将发送 SIGTERM，10 秒后仍在运行则 SIGKILL，并通知该会话。`,
      confirmLabel: '终止'
    })
    if (!ok) return { ok: false, detail: '已取消' }
    const procs = await (this.h.deps.proc?.scan ?? scanProcesses)()
    const plan = killPlan(procs, rt.pid, pid, procs.find((x) => x.pid === process.pid)?.pgid ?? 0)
    if (plan.kind === 'refuse') throw new Error(`无法终止：${plan.reason}`)
    const send = this.h.deps.proc?.kill ?? ((p: number, s: NodeJS.Signals) => void process.kill(p, s))
    const signal = (sig: NodeJS.Signals): void => {
      const targets = plan.kind === 'group' ? [-plan.pgid] : plan.pids
      for (const t of targets) {
        try {
          send(t, sig)
        } catch {
          // 进程已退出
        }
      }
    }
    const alive = (): boolean => {
      const targets = plan.kind === 'group' ? [-plan.pgid] : plan.pids
      return targets.some((t) => {
        try {
          send(t, 0 as unknown as NodeJS.Signals)
          return true
        } catch {
          return false
        }
      })
    }
    signal('SIGTERM')
    const timer = setTimeout(() => {
      if (alive()) signal('SIGKILL')
    }, this.h.deps.proc?.killGraceMs ?? 10_000)
    timer.unref?.()
    this.h.deliver(ctx, rt.name, `cmd-killed:${pid}`, `${FLAGSHIP_EVENT} 你在后台运行的命令 ${cmd.summary} 已被用户终止（运行 ${cmd.minutes} 分钟）`, 'notice')
    await ctx.events.append({ actor: USER, kind: 'session_status', ref: rt.name, text: `已终止 ${rt.name} 下的命令 ${cmd.summary}（运行 ${cmd.minutes} 分钟）` }).catch(() => undefined)
    return { ok: true }
  }

  /** 开始定期巡检（只告警，不自动重启、不修改任何东西）。 */
  /** 每 5 分钟把按来源的子进程次数与耗时写进 `logs/exec.log`（有大小上限），并清零重新统计（TK-81 / TK-577）。 */
  startExecStatsLog(): void {
    this.execLogTimer ??= setInterval(() => {
      const snap = takeLogWindow()
      if (snap.total === 0) return
      const line = formatExecStats(snap, 30)
      console.debug(`[exec] ${line}`)
      void appendExecLog(this.h.deps.paths.dataDir, line, new Date()).catch((e: unknown) => console.error('[exec] 写统计日志失败：', e instanceof Error ? e.message : String(e)))
    }, EXEC_LOG_MS)
  }
}
