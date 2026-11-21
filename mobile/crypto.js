// 端到端加密（docs/requirements/mobile.md 第 5 节）：AES-256-GCM，WebCrypto。
// 线上格式 { v: 1, seq, iv, ct }（base64url）；AAD = `channelId|kind|seq`，kind 取 snapshot / command；ct = 密文 || 16 字节 GCM tag（与 Node crypto 一致）。

const te = new TextEncoder()
const td = new TextDecoder()

/** @param {Uint8Array} bytes */
export function b64uEncode(bytes) {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** @param {string} text */
export function b64uDecode(text) {
  const s = text.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

/** 导入 256 位密钥（base64url）。 */
export async function importKey(k) {
  const raw = b64uDecode(k)
  if (raw.length !== 32) throw new Error('密钥长度不对')
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

const aad = (channelId, kind, seq) => te.encode(`${channelId}|${kind}|${seq}`)

/**
 * 加密一个 JSON 对象。iv 仅供测试向量固定（生产不传，随机 96 位）。
 * @returns {Promise<{ v: 1, seq: number, iv: string, ct: string }>}
 */
export async function encryptMessage(key, channelId, kind, seq, value, iv = crypto.getRandomValues(new Uint8Array(12))) {
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(channelId, kind, seq) }, key, te.encode(JSON.stringify(value)))
  return { v: 1, seq, iv: b64uEncode(iv), ct: b64uEncode(new Uint8Array(ct)) }
}

/** 解密并解析 JSON；格式不对 / 认证失败（密钥错、AAD 不符、被篡改）抛错。 */
export async function decryptMessage(key, channelId, kind, msg) {
  if (!msg || msg.v !== 1 || !Number.isInteger(msg.seq) || typeof msg.iv !== 'string' || typeof msg.ct !== 'string') throw new Error('消息格式不对')
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDecode(msg.iv), additionalData: aad(channelId, kind, msg.seq) }, key, b64uDecode(msg.ct))
  return JSON.parse(td.decode(pt))
}
