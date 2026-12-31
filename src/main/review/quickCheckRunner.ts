import { open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { ReviewCheckRun } from '../../shared/review/types'
import { runSetupCommand } from '../git/worktreeSetup'
import { clearMarker, markIn } from './leftoverProcess'

/** 单条检查命令的时长上限。 */
export const QUICK_CHECK_TIMEOUT_SEC = 600
/** 只保留输出末尾这么多字节：失败原因通常在最后。 */
const OUTPUT_TAIL = 100_000

export type QuickCheckRunner = (input: { command: string; cwd: string; signal: AbortSignal }) => Promise<Pick<ReviewCheckRun, 'status' | 'output'>>

async function tailOf(file: string): Promise<string> {
  const h = await open(file, 'r')
  try {
    const { size } = await h.stat()
    const from = Math.max(0, size - OUTPUT_TAIL)
    const buf = Buffer.alloc(size - from)
    await h.read(buf, 0, buf.length, from)
    return `${from > 0 ? '（前面的输出已省略）\n' : ''}${buf.toString('utf8')}`
  } finally {
    await h.close()
  }
}

/** 在改动所在的目录里执行一条检查命令（与 worktree 初始化同一套：登录 shell、独立进程组、超时整组结束）。失败、超时、命令不存在都是 failed。 */
export function quickCheckRunner(o: { logDir: string; env: (cwd: string) => NodeJS.ProcessEnv; timeoutSec?: number; shellArgs?: readonly string[]; markers?: string }): QuickCheckRunner {
  let n = 0
  return async ({ command, cwd, signal }) => {
    const logFile = join(o.logDir, `quick-check-${Date.now()}-${++n}.log`)
    let marker: string | undefined
    const onSpawn = (pid: number, token: string): void => {
      if (o.markers !== undefined) marker = markIn(o.markers, { pid, cwd, token })
    }
    const r = await runSetupCommand({ onSpawn, command, cwd, signal, env: o.env(cwd), logFile, sweep: true, timeoutSec: o.timeoutSec ?? QUICK_CHECK_TIMEOUT_SEC, ...(o.shellArgs ? { shellArgs: o.shellArgs } : {}) })
    if (marker !== undefined) clearMarker(marker)
    const output = await tailOf(logFile).catch(() => '')
    await unlink(logFile).catch(() => undefined)
    return r.ok ? { status: 'passed', output } : { status: 'failed', output: `${output.trimEnd()}\n[${r.error}]`.trimStart() }
  }
}
