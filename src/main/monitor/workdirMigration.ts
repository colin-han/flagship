import { isBusyStatus, isRunningStatus } from '../../shared/sessionState'
import type { CwdKind, SessionStatus } from '../../shared/types'
import { monitorScriptBlockers } from './scriptBlockers'

const isRunning = (s: SessionStatus | undefined): boolean => s !== undefined && isRunningStatus(s)

/** 项目启动后隔多久第一次检查（等会话对账完）。 */
export const MIGRATE_DELAY_MS = 30_000
/** Monitor 忙时隔多久再看。 */
export const MIGRATE_RETRY_MS = 60_000

export interface MigratingMonitor {
  name: string
  label: string
}

export interface WorkdirMigrationDeps {
  /** 未归档且有会话配置的 Monitor */
  list: () => Promise<MigratingMonitor[]>
  /** 会话配置的工作目录类型；没有会话返回 undefined */
  cwdOf: (name: string) => CwdKind | undefined
  /** 原来的 worktree：`<worktreeRoot>/<role>` */
  oldDir: (name: string) => string
  /** 原目录顶层的名字；目录不存在返回 undefined；读不到抛错 */
  oldDirEntries: (name: string) => Promise<string[] | undefined>
  script: (name: string) => Promise<string>
  /** 主工作目录不存在就创建；失败抛错 */
  ensureMainDir: (name: string) => Promise<void>
  session: (name: string) => { status?: SessionStatus; cwd?: string; pending: number }
  /** 写回项目配置并让会话下次以新会话在新目录启动 */
  setCwd: (name: string, cwd: CwdKind) => Promise<void>
  /** 以新会话重启；没起来抛错 */
  restartSession: (name: string) => Promise<void>
  /** 停下脚本但保留还没发出的输出；返回原来是否在运行 */
  pauseScript: (name: string) => boolean
  /** 重新启动脚本并续发保留的输出；返回是否起来了 */
  resumeScript: (name: string) => Promise<boolean>
  /** 删除干净的原 worktree（不强制）；保留时返回原因 */
  removeOldDir: (name: string) => Promise<string | undefined>
  /** 需要让用户知道的情况（同一内容只说一次由实现负责） */
  tell: (name: string, text: string) => Promise<void>
  log: (name: string, text: string) => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * 已有 Monitor 从自己的 worktree 改到主工作目录（D-161「改进二」，TK-660）。可以重复执行：
 * 进度就是会话配置里的 `cwd` 加原目录还在不在，中途退出后下次接着做；切换失败退回原来的目录。
 */
export class MonitorWorkdirMigrator {
  private timer: unknown
  private running: Promise<void> | undefined
  private stopped = false
  /** 这次运行里切换失败过的：不反复重试，下次启动 app 再试 */
  private readonly failed = new Set<string>()

  constructor(private readonly d: WorkdirMigrationDeps) {}

  /** 项目激活时调用：稍后开始检查。 */
  start(): void {
    this.stopped = false
    this.arm(MIGRATE_DELAY_MS)
  }

  stop(): void {
    this.stopped = true
    this.disarm()
  }

  private disarm(): void {
    if (this.timer !== undefined) (this.d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer)
    this.timer = undefined
  }

  private arm(ms: number): void {
    this.disarm()
    const set = this.d.setTimer ?? ((f: () => void, t: number) => {
      const h = setTimeout(f, t)
      h.unref?.()
      return h
    })
    this.timer = set(() => {
      this.timer = undefined
      void this.run().catch((e: unknown) => console.error('[monitor] 工作目录迁移失败：', errMsg(e)))
    }, ms)
  }

  /** 检查一遍；还有要等的就定时再来。并发调用共用同一次。 */
  run(): Promise<void> {
    this.running ??= this.pass().finally(() => {
      this.running = undefined
    })
    return this.running
  }

  private async pass(): Promise<void> {
    let waiting = false
    for (const m of await this.d.list()) {
      if (this.stopped) return
      try {
        if (await this.one(m)) waiting = true
      } catch (e) {
        this.d.log(m.name, `Monitor ${m.label} 的工作目录迁移出错：${errMsg(e)}`)
      }
    }
    if (waiting && !this.stopped) this.arm(MIGRATE_RETRY_MS)
  }

  /** 返回是否还要再来。 */
  private async one(m: MigratingMonitor): Promise<boolean> {
    const cwd = this.d.cwdOf(m.name)
    if (cwd === 'integration') return this.cleanup(m)
    if (cwd !== 'worktree' || this.failed.has(m.name)) return false

    let blockers: string[]
    try {
      const entries = (await this.d.oldDirEntries(m.name)) ?? []
      blockers = monitorScriptBlockers(await this.d.script(m.name), { oldDir: this.d.oldDir(m.name), entries })
    } catch (e) {
      blockers = [`读不到脚本或原目录，判断不了（${errMsg(e)}）`]
    }
    if (blockers.length > 0) {
      await this.d.tell(m.name, `Monitor ${m.label} 仍在自己的 worktree（${this.d.oldDir(m.name)}）里运行，没有改到主工作目录：脚本${blockers.join('；')}。改掉这些依赖（主工作目录用 $FLAGSHIP_INTEGRATION_DIR）并批准后会自动切换。`)
      return false
    }

    const s = this.d.session(m.name)
    if (s.pending > 0 || (s.status !== undefined && isBusyStatus(s.status))) return true
    try {
      await this.d.ensureMainDir(m.name)
    } catch (e) {
      this.failed.add(m.name)
      await this.d.tell(m.name, `Monitor ${m.label} 没有改到主工作目录：主工作目录创建失败（${errMsg(e)}），仍在原目录运行。`)
      return false
    }
    await this.switch(m, s.status === 'idle')
    return this.d.cwdOf(m.name) === 'integration' ? this.cleanup(m) : false
  }

  private async switch(m: MigratingMonitor, restart: boolean): Promise<void> {
    const wasRunning = this.d.pauseScript(m.name)
    try {
      await this.d.setCwd(m.name, 'integration')
      if (restart) await this.d.restartSession(m.name)
      if (wasRunning && !(await this.d.resumeScript(m.name))) throw new Error('脚本在 Monitor 数据目录里启动失败')
      this.d.log(m.name, `Monitor ${m.label} 已改到主工作目录工作，脚本在 Monitor 数据目录运行`)
    } catch (e) {
      this.failed.add(m.name)
      const problems = [errMsg(e)]
      this.d.pauseScript(m.name)
      await this.d.setCwd(m.name, 'worktree').catch((x: unknown) => problems.push(`退回配置失败：${errMsg(x)}`))
      if (restart) await this.d.restartSession(m.name).catch((x: unknown) => problems.push(`重启会话失败：${errMsg(x)}`))
      if (wasRunning) await this.d.resumeScript(m.name)
      await this.d.tell(m.name, `Monitor ${m.label} 改到主工作目录失败，已退回原来的 worktree：${problems.join('；')}`)
    }
  }

  /** 已经切换的：原目录干净就删掉，有改动就保留并告诉用户。会话还在原目录里运行时等它离开。 */
  private async cleanup(m: MigratingMonitor): Promise<boolean> {
    if ((await this.d.oldDirEntries(m.name)) === undefined) return false
    const s = this.d.session(m.name)
    if (isRunning(s.status) && s.cwd === this.d.oldDir(m.name)) return true
    const kept = await this.d.removeOldDir(m.name)
    if (kept !== undefined) await this.d.tell(m.name, `Monitor ${m.label} 已改到主工作目录；原 worktree ${this.d.oldDir(m.name)} 保留：${kept}。处理完可手动 git worktree remove。`)
    return false
  }
}
