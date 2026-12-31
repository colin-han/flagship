/**
 * 验证 agent 的一次性会话：给它一次改动和说明，要一份 JSON。选测试和分析漏选都用它。
 * 只有读文件和搜索的工具，不读任何设置与 MCP，不落会话记录；和一次性审查（review/decisionReview.ts）同一套运行方式。
 */
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { VerifyUsage } from '../../shared/verify'
import { readChanges, type ChangedFile } from '../review/decisionDiff'
import { maskValues, OneShotError, oneShotEnv, parseClaudeOutput, profileSecrets, readOnlyArgs, recordUsage, requireResult, requireRuntime, runOneShot, usageOf, type runClaude, type OneShotRuntime } from '../session/oneShotClaude'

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
  /** 进程登记目录 */
  procDir?: string
  /** 测试注入 */
  run?: typeof runClaude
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

export function createReadOnlyAsk(deps: ReadOnlyAskDeps): <T>(a: Ask<T>, signal: AbortSignal) => Promise<AskResult<T>> {
  return async <T>(a: Ask<T>, signal: AbortSignal): Promise<AskResult<T>> => {
    let usage: VerifyUsage[] = []
    let secrets: string[] = []
    let tmp: string | undefined
    try {
      signal.throwIfAborted()
      const runtime = requireRuntime(deps.runtime)
      secrets = profileSecrets(runtime.profile)

      const files = await readChanges(a.cwd, a.base, a.head, signal)
      if (files.reduce((n, f) => n + f.text.length, 0) > INLINE_DIFF_LIMIT) {
        const dir = (tmp = await mkdtemp(join(tmpdir(), 'flagship-verify-')))
        await Promise.all(files.map((f, n) => writeFile(join(dir, `${n + 1}.diff`), f.text)))
      }
      signal.throwIfAborted()
      const args = readOnlyArgs({ model: runtime.model, system: a.system, ...(tmp !== undefined ? { addDir: tmp } : {}) })
      const run = await runOneShot(deps.binary(), args, a.text(files, tmp), {
        source: 'verify-select',
        ...(deps.procDir !== undefined ? { procDir: deps.procDir } : {}),
        ...(deps.run ? { run: deps.run } : {}),
        cwd: a.cwd,
        env: oneShotEnv(deps.baseEnv(), deps.sessionEnv?.() ?? {}, runtime.profile),
        timeoutMs: deps.timeoutMs ?? TIMEOUT_MS,
        signal,
        what: a.what
      })
      const out = parseClaudeOutput(run.stdout)
      usage = usageOf(out)
      await recordUsage(deps.usageFile, usage)
      requireResult(run, out)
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
