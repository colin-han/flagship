import type { ConnectionResult } from '../../shared/ipc/thirdParty'
import type { ModelProvider } from '../../shared/types'

export type { ConnectionResult }

export interface ProbeRequest {
  url: string
  headers: Record<string, string>
  body: string
  model: string
}

const TIMEOUT_MS = 30_000

/** 测试连接用的最小请求所用的模型：profile 里 haiku → sonnet → ANTHROPIC_MODEL 的第一个，都没有则 glm-4.7。 */
export function probeModel(set: Record<string, string>): string {
  return set.ANTHROPIC_DEFAULT_HAIKU_MODEL || set.ANTHROPIC_DEFAULT_SONNET_MODEL || set.ANTHROPIC_MODEL || 'glm-4.7'
}

/**
 * 构造 `<BASE_URL>/v1/messages` 的最小请求（max_tokens=1）。
 * 鉴权与 Claude Code 一致：ANTHROPIC_AUTH_TOKEN → `Authorization: Bearer`，ANTHROPIC_API_KEY → `x-api-key`。
 */
export function buildProbeRequest(profile: Pick<ModelProvider, 'set'>): ProbeRequest {
  const base = profile.set.ANTHROPIC_BASE_URL?.trim()
  if (!base) throw new Error('profile 没有设置 ANTHROPIC_BASE_URL，无法测试连接')
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new Error(`ANTHROPIC_BASE_URL 不是合法的 URL：${base}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('ANTHROPIC_BASE_URL 必须是 http(s) 地址')
  const token = profile.set.ANTHROPIC_AUTH_TOKEN
  const apiKey = profile.set.ANTHROPIC_API_KEY
  if (!token && !apiKey) throw new Error('profile 没有可用的密钥（ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY）')
  const model = probeModel(profile.set)
  const root = base.replace(/\/+$/, '')
  return {
    url: `${root}/v1/messages`,
    headers: {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(token ? { authorization: `Bearer ${token}` } : { 'x-api-key': apiKey as string })
    },
    body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
    model
  }
}

/** 去掉文本里的密钥值（日志与界面都不能出现）。 */
export function scrub(text: string, secrets: readonly string[]): string {
  let out = text
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join('***')
  return out
}

export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>

/** 发一次最小请求并报告结果；失败原因里的密钥值一律替换。fetch / 时钟可注入以便测试。 */
export async function testConnection(profile: ModelProvider, secretValues: readonly string[], fetchFn: FetchFn = fetch as unknown as FetchFn, now: () => number = Date.now): Promise<ConnectionResult> {
  let req: ProbeRequest
  try {
    req = buildProbeRequest(profile)
  } catch (e) {
    return { ok: false, latencyMs: 0, model: probeModel(profile.set), error: scrub(e instanceof Error ? e.message : String(e), secretValues) }
  }
  const started = now()
  try {
    const res = await fetchFn(req.url, { method: 'POST', headers: req.headers, body: req.body, signal: AbortSignal.timeout(TIMEOUT_MS) })
    const latencyMs = now() - started
    if (res.ok) return { ok: true, status: res.status, latencyMs, model: req.model }
    const body = scrub((await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300), secretValues)
    return { ok: false, status: res.status, latencyMs, model: req.model, error: `HTTP ${res.status}${body ? `：${body}` : ''}` }
  } catch (e) {
    const msg = e instanceof Error ? (e.name === 'TimeoutError' ? `请求超时（${TIMEOUT_MS / 1000} 秒）` : e.message) : String(e)
    return { ok: false, latencyMs: now() - started, model: req.model, error: scrub(msg, secretValues) }
  }
}
