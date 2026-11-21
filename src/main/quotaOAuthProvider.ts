/**
 * Claude 订阅额度 provider（TK-266，D-49 用户已同意）：读取 Claude Code 的 OAuth 登录凭据，
 * 请求非公开接口 `GET https://api.anthropic.com/api/oauth/usage`，取 5 小时 / 周额度的已用百分比。
 *
 * 凭据约束（D-49）：
 * - token 只在 `read()` 的局部变量里使用，**不缓存、不写日志、不落盘、不进快照**；
 * - 不刷新、不写回凭据（过期就报错，等 Claude Code 自己刷新）；
 * - 频率由 QuotaUsageService 限制（≤ 1 次 / 5 分钟）；
 * - 抛出的错误只含原因（HTTP 状态码 / 说明），绝不带 token、响应体或凭据内容；
 * - 钥匙串读不到（用户拒绝授权、条目不存在、命令失败）→ 本进程内不再碰钥匙串（避免反复弹授权框），改读 ~/.claude/.credentials.json；
 *   两处都没有 → 抛「额度未接入」类错误。
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseUsageResponse, type QuotaReading, type QuotaUsageProvider } from '@shared/quotaUsage'

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const KEYCHAIN_SERVICE = 'Claude Code-credentials'
const REQUEST_TIMEOUT_MS = 10_000

export interface OAuthUsageDeps {
  /** 读钥匙串条目的原始文本；读不到返回 undefined（不抛）。仅 macOS。 */
  readKeychain?: () => Promise<string | undefined>
  /** 读 ~/.claude/.credentials.json 的原始文本；读不到返回 undefined。 */
  readCredentialsFile?: () => Promise<string | undefined>
  fetch?: typeof fetch
  now?: () => number
  platform?: NodeJS.Platform
}

function defaultReadKeychain(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'], { timeout: 15_000, maxBuffer: 1 << 20 }, (err, stdout) => {
      resolve(err ? undefined : stdout.trim() || undefined)
    })
  })
}

async function defaultReadFile(): Promise<string | undefined> {
  try {
    return await readFile(join(homedir(), '.claude', '.credentials.json'), 'utf8')
  } catch {
    return undefined
  }
}

/** 从凭据文本里取 access token 与过期时间；格式不对返回 undefined。 */
function extractToken(text: string | undefined): { token: string; expiresAt?: number } | undefined {
  if (!text) return undefined
  try {
    const raw: unknown = JSON.parse(text)
    const oauth = (raw as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } } | null)?.claudeAiOauth
    if (typeof oauth?.accessToken !== 'string' || !oauth.accessToken) return undefined
    return { token: oauth.accessToken, ...(typeof oauth.expiresAt === 'number' ? { expiresAt: oauth.expiresAt } : {}) }
  } catch {
    return undefined
  }
}

export function createOAuthUsageProvider(deps: OAuthUsageDeps = {}): QuotaUsageProvider {
  const readKeychain = deps.readKeychain ?? defaultReadKeychain
  const readCredentialsFile = deps.readCredentialsFile ?? defaultReadFile
  const doFetch = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const platform = deps.platform ?? process.platform
  // 钥匙串失败过就不再尝试（只在进程内记这个布尔值，不记任何凭据）
  let keychainFailed = platform !== 'darwin'

  async function loadCredential(): Promise<{ token: string; expiresAt?: number } | undefined> {
    if (!keychainFailed) {
      const cred = extractToken(await readKeychain())
      if (cred) return cred
      keychainFailed = true
    }
    return extractToken(await readCredentialsFile())
  }

  return {
    name: 'oauth-usage',
    async read(): Promise<QuotaReading> {
      const cred = await loadCredential()
      if (!cred) throw new Error('未找到 Claude Code 登录凭据（钥匙串与 ~/.claude/.credentials.json 均不可用）')
      if (cred.expiresAt !== undefined && cred.expiresAt <= now()) throw new Error('Claude Code 登录凭据已过期（等待 Claude Code 刷新）')
      let res: Response
      try {
        res = await doFetch(USAGE_URL, {
          headers: { Authorization: `Bearer ${cred.token}`, 'anthropic-beta': 'oauth-2025-04-20', Accept: 'application/json' },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
      } catch {
        // 不透传底层错误文本（可能含请求细节）
        throw new Error('额度接口请求失败（网络错误或超时）')
      }
      if (!res.ok) throw new Error(`额度接口返回 HTTP ${res.status}`)
      let body: unknown
      try {
        body = await res.json()
      } catch {
        throw new Error('额度接口响应不是 JSON')
      }
      const reading = parseUsageResponse(body)
      if (!reading) throw new Error('额度接口响应里没有额度数据（接口可能已变化）')
      return reading
    }
  }
}
