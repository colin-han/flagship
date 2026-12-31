import { appendFile, mkdir, open, readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { SetupResult } from '../git/worktreeSetup'
import { killProcessTree } from '../proc/killTree'
import { clearMarker, markProcess } from './leftoverProcess'
import { stripAnsi } from './testFailures'

/** 在 app 自己的目录里执行检查命令：输出写进日志文件，进程组登记在案（app 意外退出后据此结束）。合并和全量测试共用。 */

const OUTPUT_TAIL = 100_000
const LOG_TAIL = 200_000
const KEEP_LOGS = 20

export interface CommandResult {
  ok: boolean
  output: string
  timedOut?: true
}

/** 执行一条命令，输出追加到 logFile；base = 合入的分支（不是主工作分支时）；root = cwd 是子仓库时，它所在的合并目录 */
export type ExecCommand = (o: { command: string; cwd: string; signal: AbortSignal; logFile: string; timeoutSec: number; onSpawn: (pid: number, token?: string) => void; base?: string; root?: string }) => Promise<SetupResult>

export const tail = (s: string, n: number): string => (s.length > n ? s.slice(-n) : s)

export class LoggedCommands {
  constructor(private readonly d: { logDir: string; procFile: string; exec: ExecCommand }) {}

  /** 新开一份日志，只留最近的几份。文件名以 `-<时间>-<序号>.log` 结尾。 */
  async open(name: string): Promise<string> {
    await mkdir(this.d.logDir, { recursive: true })
    const files = (await readdir(this.d.logDir)).filter((f) => f.endsWith('.log'))
    const at = (f: string): number => Number(/-(\d+)-\d+\.log$/.exec(f)?.[1] ?? 0)
    for (const f of files.sort((a, b) => at(b) - at(a)).slice(KEEP_LOGS - 1)) await unlink(join(this.d.logDir, f)).catch(() => undefined)
    const file = this.path(name)
    await appendFile(file, '')
    return file
  }

  path(name: string): string {
    return join(this.d.logDir, name)
  }

  /** 给界面看的末尾部分。 */
  async view(file: string): Promise<{ text: string; truncated: boolean }> {
    const size = await stat(file).then((s) => s.size, () => 0)
    return { text: stripAnsi(await this.readFrom(file, Math.max(0, size - LOG_TAIL))), truncated: size > LOG_TAIL }
  }

  /** 登记进程组，结束后把还留着的后代一起结束（含单独成组的，本机看板 TK-575）。 */
  async tracked<T>(fn: (onSpawn: (pid: number, token?: string) => void) => Promise<T>): Promise<T> {
    let child: { pgid: number; token?: string } | undefined
    try {
      return await fn((pid, token) => {
        child = { pgid: pid, token }
        markProcess(this.d.procFile, pid, Date.now(), token)
      })
    } finally {
      if (child) killProcessTree(child)
      clearMarker(this.d.procFile)
    }
  }

  async run(o: { logFile: string; cwd: string; command: string; timeoutSec: number; signal: AbortSignal; base?: string; root?: string }): Promise<CommandResult> {
    await appendFile(o.logFile, `$ ${o.command}\n`)
    const from = (await stat(o.logFile)).size
    const r = await this.tracked((onSpawn) => this.d.exec({ ...o, onSpawn }))
    const output = tail(stripAnsi(await this.readFrom(o.logFile, from)), OUTPUT_TAIL).trimEnd()
    await appendFile(o.logFile, r.ok ? '\n[通过]\n\n' : `\n[${r.error}]\n\n`)
    return r.ok ? { ok: true, output } : { ok: false, output: `${output}\n[${r.error}]`.trimStart(), ...(r.timedOut ? { timedOut: true } : {}) }
  }

  private async readFrom(file: string, from: number): Promise<string> {
    const h = await open(file, 'r').catch(() => undefined)
    if (!h) return ''
    try {
      const { size } = await h.stat()
      const start = Math.max(from, size - LOG_TAIL)
      const buf = Buffer.alloc(Math.max(0, size - start))
      await h.read(buf, 0, buf.length, start)
      return buf.toString('utf8')
    } finally {
      await h.close()
    }
  }
}
