import { describe, expect, it } from 'vitest'
import { probeProviders, type ProviderProbe } from '../../../src/main/project/preflight'

const FIVE_MIN = 5 * 60_000

describe('probeProviders（按 modelProvider 逐个探测凭据，缓存 5 分钟）', () => {
  it('每个 provider 探测一次，保留顺序；没有 detail 时不带 detail 字段', async () => {
    const seen: string[] = []
    const r = await probeProviders(['claude-official', 'glm'], async (name) => {
      seen.push(name)
      return name === 'glm' ? { ok: true } : { ok: false, detail: '退出码 1：Invalid API key' }
    })
    expect(seen).toEqual(['claude-official', 'glm'])
    expect(r).toEqual([
      { name: 'claude-official', ok: false, detail: '退出码 1：Invalid API key' },
      { name: 'glm', ok: true }
    ])
  })

  it('5 分钟内同一 provider 不重复探测；过期后重新探测（注入时钟）', async () => {
    let now = 1_000_000
    let calls = 0
    const cache = new Map<string, { at: number; value: ProviderProbe }>()
    const probe = async () => {
      calls++
      return { ok: true }
    }
    await probeProviders(['glm'], probe, cache, () => now)
    now += FIVE_MIN - 1
    await probeProviders(['glm'], probe, cache, () => now)
    expect(calls).toBe(1)
    now += 1
    await probeProviders(['glm'], probe, cache, () => now)
    expect(calls).toBe(2)
  })

  it('探测抛错（如找不到 claude 可执行文件）原样抛出，由调用方记为 CLI 不可用', async () => {
    const cache = new Map<string, { at: number; value: ProviderProbe }>()
    await expect(
      probeProviders(['glm'], async () => {
        throw new Error('未找到 claude 可执行文件')
      }, cache)
    ).rejects.toThrow('未找到 claude 可执行文件')
    expect(cache.size).toBe(0)
  })
})
