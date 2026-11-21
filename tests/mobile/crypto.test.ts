import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { b64uDecode, b64uEncode, decryptMessage, encryptMessage, importKey } from '../../mobile/crypto.js'

/**
 * 手机端 WebCrypto 与第 5 节协议互通（TK-268）：电脑端用 Node crypto（AES-256-GCM，密文 || tag），
 * 这里用固定向量（由 Node crypto 生成并写死）与双向互解校验。
 */
const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8' // 0x00..0x1f
const IV = 'oKGio6Slpqeoqaqr' // 0xa0..0xab
const VECTOR = { v: 1 as const, seq: 7, iv: IV, ct: 'nToKD3_6Lp0KAOu_aFj6_JQUz_cHO2ARCBGZdsGz9XBM0OrUXIla_A' }
const PLAIN = { v: 1, hello: '世界' }

describe('mobile/crypto.js 与 Node crypto 互通', () => {
  it('固定向量：手机端能解开电脑端（Node）加密的快照', async () => {
    const key = await importKey(KEY)
    await expect(decryptMessage(key, 'chan-test', 'snapshot', VECTOR)).resolves.toEqual(PLAIN)
  })

  it('同样的 key / iv / AAD：手机端加密结果与 Node 逐字节一致（密文 || 16 字节 tag）', async () => {
    const key = await importKey(KEY)
    const msg = await encryptMessage(key, 'chan-test', 'snapshot', 7, PLAIN, b64uDecode(IV))
    expect(msg).toEqual(VECTOR)
  })

  it('手机端加密的指令，电脑端（Node）能解开', async () => {
    const key = await importKey(KEY)
    const cmd = { id: 'u-1', ts: '2026-11-21T00:00:00.000Z', project: 'p', type: 'message', text: '你好' }
    const msg = await encryptMessage(key, 'chan-test', 'command', 42, cmd)
    const raw = Buffer.from(msg.ct, 'base64url')
    const d = createDecipheriv('aes-256-gcm', Buffer.from(KEY, 'base64url'), Buffer.from(msg.iv, 'base64url'))
    d.setAAD(Buffer.from('chan-test|command|42'))
    d.setAuthTag(raw.subarray(raw.length - 16))
    const text = Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString('utf8')
    expect(JSON.parse(text)).toEqual(cmd)
  })

  it('AAD 绑定通道 / 类型 / 序号：快照当指令重放、换通道、改序号都解不开', async () => {
    const key = await importKey(KEY)
    await expect(decryptMessage(key, 'chan-test', 'command', VECTOR)).rejects.toThrow()
    await expect(decryptMessage(key, 'other', 'snapshot', VECTOR)).rejects.toThrow()
    await expect(decryptMessage(key, 'chan-test', 'snapshot', { ...VECTOR, seq: 8 })).rejects.toThrow()
  })

  it('密钥不对 / 密文被改 / 格式不对都抛错', async () => {
    const bad = await importKey(b64uEncode(randomBytes(32)))
    await expect(decryptMessage(bad, 'chan-test', 'snapshot', VECTOR)).rejects.toThrow()
    const key = await importKey(KEY)
    const flipped = Buffer.from(VECTOR.ct, 'base64url')
    flipped[0] ^= 1
    await expect(decryptMessage(key, 'chan-test', 'snapshot', { ...VECTOR, ct: flipped.toString('base64url') })).rejects.toThrow()
    await expect(decryptMessage(key, 'chan-test', 'snapshot', { v: 2, seq: 7, iv: IV, ct: VECTOR.ct })).rejects.toThrow('格式')
    await expect(importKey(b64uEncode(randomBytes(16)))).rejects.toThrow('长度')
  })

  it('base64url 往返；随机 IV 每次不同', async () => {
    const bytes = randomBytes(33)
    expect(Buffer.from(b64uDecode(b64uEncode(bytes)))).toEqual(bytes)
    const key = await importKey(KEY)
    const a = await encryptMessage(key, 'c', 'snapshot', 1, { x: 1 })
    const b = await encryptMessage(key, 'c', 'snapshot', 1, { x: 1 })
    expect(a.iv).not.toBe(b.iv)
    // 与 Node 的互通不依赖 createCipheriv 的具体实现细节：再确认一次 Node 加密 → 手机解密
    const iv = randomBytes(12)
    const ci = createCipheriv('aes-256-gcm', Buffer.from(KEY, 'base64url'), iv)
    ci.setAAD(Buffer.from('c|snapshot|9'))
    const ct = Buffer.concat([ci.update('{"ok":true}'), ci.final(), ci.getAuthTag()])
    await expect(decryptMessage(key, 'c', 'snapshot', { v: 1, seq: 9, iv: b64uEncode(iv), ct: b64uEncode(ct) })).resolves.toEqual({ ok: true })
  })
})
