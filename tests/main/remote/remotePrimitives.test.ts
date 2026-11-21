import { describe, expect, it } from 'vitest'
import { decryptMessage, encryptMessage, newPairingSecrets, parseWire, sha256Hex } from '../../../src/main/remote/remoteCrypto'
import { parseCommand, ReplayGuard } from '../../../src/main/remote/commandGuard'
import { BATCH_MS, HEARTBEAT_MS, MIN_INTERVAL_MS, UploadScheduler } from '../../../src/main/remote/uploadScheduler'
import { normalizeRelayUrl, pairingUrl, truncateChars, truncateUtf8 } from '../../../src/shared/remote'
import { manualClock } from '../../helpers/clock'

const flush = (): Promise<void> => new Promise((r) => setImmediate(r))

describe('remoteCrypto（AES-256-GCM，TK-267）', () => {
  const s = newPairingSecrets()

  it('随机值长度：channelId 128 位、K 与 token 256 位（base64url）', () => {
    expect(Buffer.from(s.channelId, 'base64url').length).toBe(16)
    expect(Buffer.from(s.key, 'base64url').length).toBe(32)
    expect(Buffer.from(s.deskToken, 'base64url').length).toBe(32)
    expect(Buffer.from(s.phoneToken, 'base64url').length).toBe(32)
    expect(newPairingSecrets().key).not.toBe(s.key)
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('加解密往返；每条消息 IV 不同；密文不含明文', () => {
    const plain = JSON.stringify({ hello: '项目 Alpha 的讨论正文' })
    const a = encryptMessage(s.key, s.channelId, 'snapshot', 7, plain)
    const b = encryptMessage(s.key, s.channelId, 'snapshot', 7, plain)
    expect(a.v).toBe(1)
    expect(a.seq).toBe(7)
    expect(Buffer.from(a.iv, 'base64url').length).toBe(12)
    expect(a.iv).not.toBe(b.iv)
    expect(JSON.stringify(a)).not.toContain('Alpha')
    expect(decryptMessage(s.key, s.channelId, 'snapshot', parseWire(JSON.parse(JSON.stringify(a))))).toBe(plain)
  })

  it('AAD 不匹配（换通道 / 换 kind / 改 seq）、密钥不对、密文被改都拒绝', () => {
    const m = encryptMessage(s.key, s.channelId, 'command', 3, '{"x":1}')
    expect(() => decryptMessage(s.key, 'other-channel', 'command', m)).toThrow(/解密失败/)
    expect(() => decryptMessage(s.key, s.channelId, 'snapshot', m)).toThrow(/解密失败/)
    expect(() => decryptMessage(s.key, s.channelId, 'command', { ...m, seq: 4 })).toThrow(/解密失败/)
    expect(() => decryptMessage(newPairingSecrets().key, s.channelId, 'command', m)).toThrow(/解密失败/)
    const ct = Buffer.from(m.ct, 'base64url')
    ct[0] ^= 1
    expect(() => decryptMessage(s.key, s.channelId, 'command', { ...m, ct: ct.toString('base64url') })).toThrow(/解密失败/)
  })

  it('线上消息结构校验', () => {
    expect(() => parseWire(null)).toThrow()
    expect(() => parseWire({ v: 2, seq: 1, iv: 'a', ct: 'b' })).toThrow(/版本/)
    expect(() => parseWire({ v: 1, seq: -1, iv: 'a', ct: 'b' })).toThrow(/seq/)
    expect(parseWire({ v: 1, seq: 1, iv: 'a', ct: 'b', extra: 1 })).toEqual({ v: 1, seq: 1, iv: 'a', ct: 'b' })
  })
})

describe('shared/remote 工具', () => {
  it('截断：UTF-8 字节不切断多字节字符；按字符数截断', () => {
    expect(truncateUtf8('abc', 10)).toBe('abc')
    const t = truncateUtf8('中'.repeat(2000), 4096)
    expect(new TextEncoder().encode(t).length).toBeLessThanOrEqual(4096)
    expect(t.endsWith('…')).toBe(true)
    expect(truncateChars('一二三四五', 3)).toBe('一二…')
    expect(truncateChars('一二三', 3)).toBe('一二三')
  })

  it('二维码内容与中继地址校验', () => {
    expect(pairingUrl('https://r.example.com:8443/', 'c1', 'k1', 't1')).toBe('https://r.example.com:8443/m/#c=c1&k=k1&t=t1')
    expect(normalizeRelayUrl(' https://r.example.com:8443/ ')).toBe('https://r.example.com:8443')
    expect(normalizeRelayUrl('http://127.0.0.1:9000')).toBe('http://127.0.0.1:9000')
    expect(() => normalizeRelayUrl('http://r.example.com')).toThrow(/https/)
    expect(() => normalizeRelayUrl('https://r.example.com/?a=1')).toThrow(/查询参数/)
    expect(() => normalizeRelayUrl('https://u:p@r.example.com')).toThrow(/用户名/)
    expect(() => normalizeRelayUrl('不是地址')).toThrow(/URL/)
  })
})

describe('指令白名单与防重放（TK-267）', () => {
  const base = { id: 'a1b2c3d4-0000', ts: new Date().toISOString(), project: 'alpha' }

  it('三类指令通过，多余字段丢弃', () => {
    expect(parseCommand({ ...base, type: 'message', text: '你好', evil: 1 })).toEqual({ ...base, type: 'message', text: '你好' })
    expect(parseCommand({ ...base, type: 'session', session: 'alpha-worker-1', action: 'pause' })).toEqual({ ...base, type: 'session', session: 'alpha-worker-1', action: 'pause' })
    expect(parseCommand({ ...base, type: 'answer', discussionId: 'D-3', formKey: 'question', answers: { q1: { picked: [0], text: '' } } })).toEqual({
      ...base,
      type: 'answer',
      discussionId: 'D-3',
      formKey: 'question',
      answers: { q1: { picked: [0] } }
    })
    expect(parseCommand({ ...base, type: 'answer', discussionId: 'D-3', text: '同意' })).toMatchObject({ type: 'answer', text: '同意' })
  })

  it('白名单外的类型 / 操作、不合法字段都拒绝', () => {
    expect(() => parseCommand({ ...base, type: 'shell', cmd: 'rm -rf /' })).toThrow(/不支持的指令类型/)
    expect(() => parseCommand({ ...base, type: 'session', session: 'alpha-worker-1', action: 'delete' })).toThrow(/白名单/)
    expect(() => parseCommand({ ...base, type: 'message', text: '   ' })).toThrow(/为空/)
    expect(() => parseCommand({ ...base, type: 'answer', discussionId: 'TK-1', text: 'x' })).toThrow(/讨论编号/)
    expect(() => parseCommand({ ...base, type: 'answer', discussionId: 'D-1' })).toThrow(/为空/)
    expect(() => parseCommand({ ...base, project: '../etc', type: 'message', text: 'x' })).toThrow(/项目标识/)
    expect(() => parseCommand({ ...base, id: 'x', type: 'message', text: 'x' })).toThrow(/id/)
    expect(() => parseCommand({ ...base, type: 'session', session: '-rf', action: 'restart' })).toThrow(/会话名/)
    expect(() => parseCommand([])).toThrow()
  })

  it('过期 / 未来时间戳拒绝；重复 id 拒绝；只记最近 N 个', () => {
    const clock = manualClock(Date.parse('2026-11-21T10:00:00Z'))
    const g = new ReplayGuard(clock.now, 10 * 60_000, 3)
    expect(g.admit('id-1', '2026-11-21T09:49:00Z')).toMatch(/过期/)
    expect(g.admit('id-1', '2026-11-21T10:11:00Z')).toMatch(/未来/)
    expect(g.admit('id-1', '2026-11-21T09:55:00Z')).toBeNull()
    expect(g.admit('id-1', '2026-11-21T09:55:00Z')).toMatch(/重复/)
    g.admit('id-2', '2026-11-21T09:59:00Z')
    g.admit('id-3', '2026-11-21T09:59:00Z')
    g.admit('id-4', '2026-11-21T09:59:00Z')
    // id-1 已被挤出去重窗口
    expect(g.admit('id-1', '2026-11-21T09:59:00Z')).toBeNull()
    expect(g.admit('bad', 'not-a-date')).toMatch(/时间戳/)
  })
})

describe('UploadScheduler 上传节奏（注入时钟）', () => {
  function setup(fail = { n: 0 }): { clock: ReturnType<typeof manualClock>; s: UploadScheduler; at: number[] } {
    const clock = manualClock(0)
    const at: number[] = []
    const s = new UploadScheduler({
      upload: async () => {
        at.push(clock.now())
        if (fail.n > 0) {
          fail.n--
          throw new Error('网络错误')
        }
      },
      now: clock.now,
      setTimer: clock.setTimer as (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
      clearTimer: clock.clearTimer as (t: ReturnType<typeof setTimeout>) => void
    })
    return { clock, s, at }
  }
  async function advance(clock: ReturnType<typeof manualClock>, ms: number, step = 1000): Promise<void> {
    for (let t = 0; t < ms; t += step) {
      clock.advance(Math.min(step, ms - t))
      await flush()
    }
  }

  it('启动立即传；无变化每 60 秒心跳', async () => {
    const { clock, s, at } = setup()
    s.start()
    await advance(clock, 0 + 1)
    expect(at).toEqual([0])
    await advance(clock, HEARTBEAT_MS * 2)
    expect(at).toEqual([0, 60_000, 120_000])
    s.stop()
    await advance(clock, HEARTBEAT_MS * 2)
    expect(at.length).toBe(3)
  })

  it('变化合批 5 秒，且两次上传至少间隔 15 秒', async () => {
    const { clock, s, at } = setup()
    s.start()
    await advance(clock, 1)
    // t=1s 变化：最小间隔限制到 15s
    s.markDirty()
    await advance(clock, 20_000)
    expect(at).toEqual([0, MIN_INTERVAL_MS])
    // 过了最小间隔后连续变化：合批，从第一次变化起 5 秒后传
    await advance(clock, 15_000)
    s.markDirty()
    const t0 = clock.now()
    await advance(clock, 1000)
    s.markDirty()
    await advance(clock, 1000)
    s.markDirty()
    await advance(clock, 10_000)
    expect(at).toEqual([0, MIN_INTERVAL_MS, t0 + BATCH_MS])
  })

  it('失败指数退避，成功后复位', async () => {
    const fail = { n: 3 }
    const { clock, s, at } = setup(fail)
    s.start()
    await advance(clock, 200_000)
    // 0 失败 → 15s 失败 → +30s 失败 → +60s 成功 → 之后 60s 心跳
    expect(at.slice(0, 5)).toEqual([0, 15_000, 45_000, 105_000, 165_000])
    expect(s.failureCount()).toBe(0)
  })
})
