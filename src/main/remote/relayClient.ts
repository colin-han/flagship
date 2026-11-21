import type { RemoteWireMessage } from '../../shared/remote'
import { parseWire } from './remoteCrypto'

/** 长轮询等待秒数（中继最多挂起这么久）；部署在不支持长轮询的平台时，中继会立即返回空，调用方按间隔再拉。 */
export const COMMAND_WAIT_SEC = 25
/** 单次请求超时：长轮询之外再留 10 秒余量。 */
const REQUEST_TIMEOUT_MS = (COMMAND_WAIT_SEC + 10) * 1000

export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>

export class RelayError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message)
  }
}

/**
 * 中继 HTTP 客户端（mobile.md 第 6 节）。只发出站请求；token 只放在 Authorization 头里，绝不进 URL、日志或错误信息。
 */
export class RelayClient {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchFn: FetchFn
  ) {}

  private async call(method: string, path: string, token: string, body?: unknown, signal?: AbortSignal): Promise<{ status: number; json: unknown }> {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS)
    const onAbort = (): void => ctl.abort()
    signal?.addEventListener('abort', onAbort)
    try {
      const res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: ctl.signal
      })
      const text = await res.text()
      let json: unknown
      try {
        json = text === '' ? undefined : (JSON.parse(text) as unknown)
      } catch {
        json = undefined
      }
      if (res.status >= 400) {
        const reason = json && typeof json === 'object' && 'error' in json && typeof json.error === 'string' ? json.error.slice(0, 200) : ''
        throw new RelayError(`中继返回 ${res.status}${reason ? `：${reason}` : ''}（${method} ${path.replace(/\/v1\/channels\/[^/]+/, '/v1/channels/…')}）`, res.status)
      }
      return { status: res.status, json }
    } catch (e) {
      if (e instanceof RelayError) throw e
      if (signal?.aborted) throw new RelayError('已取消')
      throw new RelayError(`连接中继失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /** 登记通道：管理口令鉴权，只提交两个 token 的 SHA-256。 */
  async createChannel(adminToken: string, channelId: string, deskTokenHash: string, phoneTokenHash: string): Promise<void> {
    await this.call('POST', '/v1/channels', adminToken, { channelId, deskTokenHash, phoneTokenHash })
  }

  /** 撤销通道（中继删除其全部数据）；通道已不存在（404）视为成功。 */
  async deleteChannel(channelId: string, deskToken: string): Promise<void> {
    try {
      await this.call('DELETE', `/v1/channels/${encodeURIComponent(channelId)}`, deskToken)
    } catch (e) {
      if (e instanceof RelayError && e.status === 404) return
      throw e
    }
  }

  async putSnapshot(channelId: string, deskToken: string, msg: RemoteWireMessage): Promise<void> {
    await this.call('PUT', `/v1/channels/${encodeURIComponent(channelId)}/snapshot`, deskToken, msg)
  }

  /** 取指令：长轮询（最多 wait 秒）；返回出队的线上消息（结构不合法的丢弃）。 */
  async pollCommands(channelId: string, deskToken: string, signal?: AbortSignal): Promise<RemoteWireMessage[]> {
    const { json } = await this.call('GET', `/v1/channels/${encodeURIComponent(channelId)}/commands?wait=${COMMAND_WAIT_SEC}`, deskToken, undefined, signal)
    const list = json && typeof json === 'object' && 'commands' in json && Array.isArray(json.commands) ? (json.commands as unknown[]) : Array.isArray(json) ? (json as unknown[]) : []
    const out: RemoteWireMessage[] = []
    for (const raw of list) {
      try {
        out.push(parseWire(raw))
      } catch {
        // 结构不合法的消息直接丢弃（中继不可信）
      }
    }
    return out
  }

  /** 取中继提供的手机网页文件（无鉴权），用于计算哈希供手动核对。 */
  async fetchPage(path: string): Promise<string> {
    const res = await this.fetchFn(`${this.baseUrl}${path}`, { method: 'GET', headers: {} })
    if (res.status >= 400) throw new RelayError(`中继返回 ${res.status}（GET ${path}）`, res.status)
    return res.text()
  }
}
