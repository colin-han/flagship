import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { RemoteMessageKind, RemoteWireMessage } from '../../shared/remote'

/** AES-256-GCM：96 位 IV、128 位认证标签（附在密文末尾）。 */
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32

export function b64url(buf: Uint8Array): string {
  return Buffer.from(buf).toString('base64url')
}

export function fromB64url(s: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('不是合法的 base64url')
  return Buffer.from(s, 'base64url')
}

/** CSPRNG 随机值（base64url）。 */
export function randomToken(bytes: number): string {
  return b64url(randomBytes(bytes))
}

/** 配对用的四个随机值（第 4 节）：channelId 128 位、K 256 位、deskToken / phoneToken 各 256 位。 */
export function newPairingSecrets(): { channelId: string; key: string; deskToken: string; phoneToken: string } {
  return { channelId: randomToken(16), key: randomToken(KEY_BYTES), deskToken: randomToken(32), phoneToken: randomToken(32) }
}

/** token 的 SHA-256（hex），登记通道时只提交它。 */
export function sha256Hex(s: string | Uint8Array): string {
  return createHash('sha256').update(s).digest('hex')
}

export function aadOf(channelId: string, kind: RemoteMessageKind, seq: number): Buffer {
  return Buffer.from(`${channelId}|${kind}|${seq}`, 'utf8')
}

function keyBuf(key: string): Buffer {
  const k = fromB64url(key)
  if (k.length !== KEY_BYTES) throw new Error('密钥长度不对（需要 256 位）')
  return k
}

/** 加密一条消息：明文为 JSON 文本；每条消息随机 IV。 */
export function encryptMessage(key: string, channelId: string, kind: RemoteMessageKind, seq: number, plaintext: string): RemoteWireMessage {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('seq 必须是非负整数')
  const iv = randomBytes(IV_BYTES)
  const c = createCipheriv('aes-256-gcm', keyBuf(key), iv, { authTagLength: TAG_BYTES })
  c.setAAD(aadOf(channelId, kind, seq))
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final(), c.getAuthTag()])
  return { v: 1, seq, iv: b64url(iv), ct: b64url(ct) }
}

/** 线上消息的结构校验（来自中继的数据一律视为不可信）。 */
export function parseWire(raw: unknown): RemoteWireMessage {
  if (!raw || typeof raw !== 'object') throw new Error('消息格式不对')
  const m = raw as Record<string, unknown>
  if (m.v !== 1) throw new Error('不支持的消息版本')
  if (typeof m.seq !== 'number' || !Number.isSafeInteger(m.seq) || m.seq < 0) throw new Error('消息 seq 不合法')
  if (typeof m.iv !== 'string' || typeof m.ct !== 'string') throw new Error('消息缺少 iv / ct')
  return { v: 1, seq: m.seq, iv: m.iv, ct: m.ct }
}

/** 解密并校验 AAD（channelId / kind / seq 不匹配时认证失败，抛错）。 */
export function decryptMessage(key: string, channelId: string, kind: RemoteMessageKind, msg: RemoteWireMessage): string {
  const iv = fromB64url(msg.iv)
  const data = fromB64url(msg.ct)
  if (iv.length !== IV_BYTES) throw new Error('IV 长度不对')
  if (data.length < TAG_BYTES) throw new Error('密文太短')
  const d = createDecipheriv('aes-256-gcm', keyBuf(key), iv, { authTagLength: TAG_BYTES })
  d.setAAD(aadOf(channelId, kind, msg.seq))
  d.setAuthTag(data.subarray(data.length - TAG_BYTES))
  try {
    return Buffer.concat([d.update(data.subarray(0, data.length - TAG_BYTES)), d.final()]).toString('utf8')
  } catch {
    throw new Error('解密失败（密钥不对或消息被篡改 / 重放到别的通道）')
  }
}
