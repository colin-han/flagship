/**
 * 验证 agent 的一次性会话：给它一次改动和说明，要一份 JSON。选测试和分析漏选都用它。
 * 只有读文件和搜索的工具，不读任何设置与 MCP，不落会话记录；和一次性审查（review/decisionReview.ts）同一套运行方式。
 */
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { VerifyUsage } from '../../shared/verify'
import { appendActivityUsage } from '../cost/activityUsage'
import { recordExec } from '../execStats'
import { readChanges, type ChangedFile } from '../review/decisionDiff'
import { retryableError } from '../review/decisionVerdict'
import { claudeFailure, maskValues, OneShotError, oneShotEnv, parseClaudeOutput, profileSecrets, runClaude, usageOf, type OneShotRuntime } from '../session/oneShotClaude'

/** 一次的时长上限。 */
const TIMEOUT_MS = 10 * 60_000
/** diff 超过这么多字符就写成文件让它自己读。 */
const INLINE_DIFF_LIMIT = 150_000

export interface ReadOnlyAskDeps {
  binary: () => string
  baseEnv: () => NodeJS.ProcessEnv
  sessionEnv?: () => Record<string, string>
  /** 模型槽位的设置，每次现取 */
  runtime: () => OneShotRuntime
  /** 用量记账文件 */
  usageFile: string
  log?: (message: string) => void
  timeoutMs?: number
}

export interface Ask<T> {
  taskId: string
  /** 代码目录，已检出 head */
  cwd: string
  base: string
  head: string
  /** 做什么，用在报错里 */
  what: string
  system: string
  /** 输入；dir = 改动太大时写成文件的目录 */
  text: (files: readonly ChangedFile[], dir?: string) => string
  parse: (reply: string) => T
  /** 进程启动后立即回调（pid 也是进程组号） */
  onSpawn?: (pid: number) => void
}

export type AskResult<T> = { usage: VerifyUsage[] } & ({ ok: true; value: T } | { ok: false; reason: string; retryable: boolean })

/** 资料放进带随机后缀的标签里：资料内容没法伪造结束标签。 */
export function tagger(): { nonce: string; wrap: (tag: string, body: string) => string } {
  const nonce = randomBytes(4).toString('hex')
  return { nonce, wrap: (tag, body) => `<${tag} ${nonce}>\n${body}\n</${tag} ${nonce}>` }
}

export const changeText = (files: readonly ChangedFile[], dir?: string): string =>
  dir
    ? `改动太大，没有放在这里。下面是全部 ${files.length} 个改动文件，每个的改动内容在对应的文件里，请逐个读相关的：\n${files.map((f, n) => `${f.path} → ${join(dir, `${n + 1}.diff`)}`).join('\n')}`
    : files.map((f) => f.text).join('\n\n')

const askArgs = (model: string, system: string, addDir?: string): string[] => [
  '-p', '--model', model, '--system-prompt', system, '--tools', 'Read,Grep,Glob', '--permission-mode', 'default', '--setting-sources', '',
  '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--output-format', 'json', ...(addDir ? ['--add-dir', addDir] : [])
]

export function createReadOnlyAsk(deps: ReadOnlyAskDeps): <T>(a: Ask<T>, signal: AbortSignal) => Promise<AskResult<T>> {
  return async <T>(a: Ask<T>, signal: AbortSignal): Promise<AskResult<T>> => {
    let usage: VerifyUsage[] = []
    let secrets: string[] = []
    let tmp: string | undefined
    try {
      signal.throwIfAborted()
      let runtime: OneShotRuntime
      try {
        runtime = deps.runtime()
      } catch (e) {
        throw new OneShotError(e instanceof Error ? e.message : String(e), false)
      }
      if ('awaitingNetwork' in runtime) throw new OneShotError(`等待网络确认（智能 Profile ${runtime.awaitingNetwork}）`, true)
      secrets = profileSecrets(runtime.profile)

      const files = await readChanges(a.cwd, a.base, a.head, signal)
      if (files.reduce((n, f) => n + f.text.length, 0) > INLINE_DIFF_LIMIT) {
        const dir = (tmp = await mkdtemp(join(tmpdir(), 'flagship-verify-')))
        await Promise.all(files.map((f, n) => writeFile(join(dir, `${n + 1}.diff`), f.text)))
      }
      signal.throwIfAborted()
      recordExec('claude:verify-select')
      const run = await runClaude(deps.binary(), askArgs(runtime.model, a.system, tmp), a.text(files, tmp), {
        cwd: a.cwd,
        env: oneShotEnv(deps.baseEnv(), deps.sessionEnv?.() ?? {}, runtime.profile),
        timeoutMs: deps.timeoutMs ?? TIMEOUT_MS,
        signal,
        what: a.what,
        ...(a.onSpawn ? { onSpawn: a.onSpawn } : {})
      })
      const out = parseClaudeOutput(run.stdout)
      usage = usageOf(out)
      const t = new Date().toISOString()
      for (const u of usage) await appendActivityUsage(deps.usageFile, { t, ...u })
      const detail = claudeFailure(run, out)
      if (detail !== undefined) throw new OneShotError(`claude -p 失败：${detail.slice(0, 300)}`, retryableError(detail))
      try {
        if (typeof out?.result !== 'string') throw new Error('claude -p 的输出不是预期的 JSON')
        return { ok: true, value: a.parse(out.result), usage }
      } catch (e) {
        throw new OneShotError(`输出格式不对：${e instanceof Error ? e.message : String(e)}`, true)
      }
    } catch (e) {
      const reason = maskValues(e instanceof Error ? e.message : String(e), secrets)
      deps.log?.(`[合并前验证] ${a.taskId} ${a.what}没做成：${reason}`)
      return { ok: false, reason, retryable: !signal.aborted && (e instanceof OneShotError ? e.retryable : true), usage }
    } finally {
      if (tmp) await rm(tmp, { recursive: true, force: true })
    }
  }
}
