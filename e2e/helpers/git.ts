import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * e2e 与 app 进程共享同一个仓库，两边都可能随时跑 git：测试进程的 git 偶发撞上 app 正持有的 `.git/index.lock`
 * （全量测试 #13 / #14 见过：worktree add、commit 偶发失败，单独重跑必过）。这类瞬时冲突按 stderr 特征识别，
 * 短间隔自动重试吸收掉；其余失败（真正的断言场景，如「文件不存在」）立即抛出，不掩盖。
 */

const TRANSIENT_RE = /index\.lock|failed to lock|Unable to create/i
const RETRIES = 5
const RETRY_DELAY_MS = 150

/** 跑 git 并返回 stdout（已 trim）。瞬时冲突自动重试；其它失败抛出带 stderr 的错误（原始错误保留在 cause 里）。 */
export async function gitSync(cwd: string, args: string[]): Promise<string> {
  let lastErr: unknown
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 })
      return stdout.trim()
    } catch (e) {
      lastErr = e
      const err = e as { stderr?: string; message: string }
      if (!TRANSIENT_RE.test(err.stderr ?? err.message) || attempt === RETRIES) break
      console.warn(`[e2e git] ${args[0]} 瞬时冲突（第 ${attempt} 次重试）：${(err.stderr ?? err.message).split('\n')[0]}`)
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    }
  }
  const err = lastErr as { stderr?: string; message: string }
  throw new Error(`git ${args.join(' ')} 失败：${err.stderr ?? err.message}`, { cause: lastErr })
}
