import { spawn as realSpawn, type ChildProcess } from 'node:child_process'
import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanEnv } from '../session/modelProvider'
import { guardDir } from './healthMonitor'

export interface HangGuardDeps {
  /** resources/bin/hang-guard.sh */
  script: string
  dataDir: string
  /** 正在运行的 .app；未打包时为 undefined，按 relaunch 重新启动 */
  appPath: string | undefined
  /** 未打包时重新启动用的命令 */
  relaunch: readonly string[]
  env?: NodeJS.ProcessEnv
  spawn?: (cmd: string, args: string[], opts: { detached: true; stdio: 'ignore'; env: Record<string, string> }) => ChildProcess
  onError?: (message: string) => void
}

/** 未打包（dev / e2e）时，重新启动的实例要沿用的变量：都不是密钥。 */
const DEV_ENV_RE = /^(FLAGSHIP_|E2E_|ELECTRON_|TMPDIR$)/

/** 卡死守护进程的启停（TK-564）；判断与处理都在脚本里，主进程卡住时它照常工作。 */
export class HangGuard {
  private child: ChildProcess | undefined

  constructor(private readonly deps: HangGuardDeps) {}

  get running(): boolean {
    return this.child !== undefined
  }

  /** 按设置启动或结束；已经是目标状态时不做事（守护意外退出后，下次调用会补上）。 */
  refresh(enabled: boolean): void {
    if (!enabled) return this.stop()
    if (this.child) return
    const source = this.deps.env ?? process.env
    const env = cleanEnv(source)
    if (this.deps.appPath === undefined) {
      for (const [k, v] of Object.entries(source)) if (DEV_ENV_RE.test(k) && v !== undefined) env[k] = v
      env.FLAGSHIP_HANG_RELAUNCH ??= this.deps.relaunch.join('\n')
    }
    try {
      // detached：独立进程组，主进程被结束后它继续运行，把 app 重新打开
      const child = (this.deps.spawn ?? realSpawn)('/bin/bash', [this.deps.script, this.deps.dataDir, String(process.pid), this.deps.appPath ?? '-'], { detached: true, stdio: 'ignore', env })
      child.on('error', (e) => {
        this.deps.onError?.(`卡死守护启动失败：${e.message}`)
        if (this.child === child) this.child = undefined
      })
      child.on('exit', () => {
        if (this.child === child) this.child = undefined
      })
      child.unref()
      this.child = child
    } catch (e) {
      this.deps.onError?.(`卡死守护启动失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** 结束守护（连同它正在等的 sleep）。 */
  stop(): void {
    const pid = this.child?.pid
    this.child = undefined
    if (pid === undefined) return
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      // 已经结束
    }
  }
}

export interface HangReport {
  /** 最后一次响应的时间（秒） */
  stalledAt: number
  detectedAt: number
  /** 证据目录名（logs 下） */
  evidence: string
  /** false：超过自动重启次数，只通知 */
  restarted: boolean
}

/** 读上次卡死的记录并改名留档（只报告一次）；没有或读不懂返回 undefined。 */
export async function takeHangReport(dataDir: string): Promise<HangReport | undefined> {
  const file = join(guardDir(dataDir), 'last-hang.json')
  try {
    const r = JSON.parse(await readFile(file, 'utf8')) as Partial<HangReport>
    await rename(file, join(guardDir(dataDir), 'last-hang.reported.json'))
    if (typeof r.stalledAt !== 'number' || typeof r.detectedAt !== 'number') return undefined
    return { stalledAt: r.stalledAt, detectedAt: r.detectedAt, evidence: typeof r.evidence === 'string' ? r.evidence : '', restarted: r.restarted === true }
  } catch {
    return undefined
  }
}

const two = (n: number): string => String(n).padStart(2, '0')

export function hangReportText(r: HangReport, dataDir: string, now: number = Date.now()): string {
  const at = new Date(r.stalledAt * 1000)
  const minutes = Math.max(1, Math.round((now / 1000 - r.stalledAt) / 60))
  const span = minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`
  const when = `${at.getMonth() + 1} 月 ${at.getDate()} 日 ${two(at.getHours())}:${two(at.getMinutes())}`
  return [
    `Flagship 从 ${when} 起没有响应，停了约 ${span}${r.restarted ? '，已自动重启' : '；短时间内已多次自动重启，这次没有再自动重启'}。`,
    'claude 会话没有中断，积压的任务和消息会接着处理。',
    ...(r.evidence ? [`当时的调用栈、内存和进程情况保存在 ${join(dataDir, 'logs', r.evidence)}`] : [])
  ].join('')
}
