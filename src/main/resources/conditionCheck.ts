import { homedir } from 'node:os'
import type { ConditionCheckResult } from '../../shared/conditionResources'
import { execBounded, type BoundedExecError } from '../proc/boundedExec'
import { cleanEnv } from '../session/modelProvider'
import { firstLine } from './mutexCheck'

export const CONDITION_CHECK_TIMEOUT_MS = 10_000

/**
 * 运行条件检查脚本：退出码 0 = 可用，其他 = 不可用；126 / 127 或启动不了 = 脚本无法执行。
 * 返回内容里不能带脚本原文：execFile 的错误信息里有完整命令，这里只用退出码与输出。
 */
export async function runConditionCheck(script: string, opts: { baseEnv?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<ConditionCheckResult> {
  const timeout = opts.timeoutMs ?? CONDITION_CHECK_TIMEOUT_MS
  const withDetail = (r: ConditionCheckResult, out: string): ConditionCheckResult => {
    const detail = firstLine(out)
    return detail ? { ...r, detail } : r
  }
  try {
    const { stdout } = await execBounded('/bin/bash', ['-c', script], { cwd: homedir(), env: cleanEnv(opts.baseEnv ?? process.env), timeout, maxBuffer: 64 * 1024 })
    return withDetail({ ok: true }, stdout)
  } catch (e) {
    const err = e as BoundedExecError
    if (err.timedOut) return { ok: false, detail: `超过 ${Math.round(timeout / 1000)} 秒没有结束` }
    if (typeof err.code !== 'number') return { ok: false, failed: true, detail: `无法执行（${err.code ?? err.signal ?? '未知错误'}）` }
    const failed = err.code === 126 || err.code === 127
    return withDetail(failed ? { ok: false, failed: true } : { ok: false }, err.stdout || err.stderr || `退出码 ${err.code}`)
  }
}
