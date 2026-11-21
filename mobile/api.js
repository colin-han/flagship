// 与中继的通信：页面由中继在 /m/ 下提供，接口同源（/v1/...），令牌放 Authorization。
import { decryptMessage, encryptMessage } from './crypto.js'

export class ApiError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

async function call(path, token, init = {}) {
  let res
  try {
    res = await fetch(path, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` }, cache: 'no-store' })
  } catch {
    throw new ApiError('无法连接中继', 0)
  }
  if (!res.ok) throw new ApiError(res.status === 401 || res.status === 403 ? '配对已失效' : res.status === 404 ? '没有数据' : `中继返回 ${res.status}`, res.status)
  return res
}

/** 取并解密最新快照；还没有快照（404）返回 undefined。meta 里是中继时钟：{ receivedAt, now }。 */
export async function fetchSnapshot(p, key) {
  let res
  try {
    res = await call(`/v1/channels/${encodeURIComponent(p.c)}/snapshot`, p.t)
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return undefined
    throw e
  }
  const body = await res.json()
  let snapshot
  let msg
  try {
    msg = typeof body.msg === 'string' ? JSON.parse(body.msg) : body.msg
    snapshot = await decryptMessage(key, p.c, 'snapshot', msg)
  } catch {
    throw new ApiError('无法解密快照（密钥不匹配，请重新扫码配对）', -1)
  }
  return { snapshot, seq: msg.seq, meta: { receivedAt: body.receivedAt, now: body.now } }
}

/** 加密并发送一条指令。 */
export async function sendCommand(p, key, command) {
  const msg = await encryptMessage(key, p.c, 'command', Date.now(), command)
  await call(`/v1/channels/${encodeURIComponent(p.c)}/commands`, p.t, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(msg) })
}
