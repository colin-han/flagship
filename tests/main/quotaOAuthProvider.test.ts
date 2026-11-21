import { describe, expect, it } from 'vitest'
import { createOAuthUsageProvider } from '../../src/main/quotaOAuthProvider'
import { QuotaUsageService } from '../../src/main/quotaUsage'
import { manualClock } from '../helpers/clock'

const TOKEN = 'sk-ant-oat01-SECRETSECRETSECRETSECRETSECRETSECRET0123'
const cred = (extra: Record<string, unknown> = {}): string => JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: 'sk-ant-ort01-REFRESHREFRESH', ...extra } })
const BODY = { five_hour: { utilization: 20, resets_at: '2026-11-21T15:00:00Z' }, seven_day: { utilization: 60, resets_at: '2026-11-25T00:00:00Z' } }
const ok = (body: unknown = BODY, status = 200) => async () => new Response(JSON.stringify(body), { status })

describe('createOAuthUsageProvider（TK-266）', () => {
  it('用钥匙串里的 token 请求 usage 接口并解析；请求头带 Bearer 与 beta', async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined
    const p = createOAuthUsageProvider({
      platform: 'darwin',
      readKeychain: async () => cred(),
      fetch: async (url, init) => {
        seen = { url: String(url), headers: init?.headers as Record<string, string> }
        return new Response(JSON.stringify(BODY))
      }
    })
    const r = await p.read()
    expect(r.fiveHour?.usedPct).toBe(20)
    expect(r.weekly?.usedPct).toBe(60)
    expect(seen?.url).toBe('https://api.anthropic.com/api/oauth/usage')
    expect(seen?.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(seen?.headers['anthropic-beta']).toBe('oauth-2025-04-20')
  })

  it('钥匙串读不到：退回 .credentials.json，且之后不再碰钥匙串（避免反复弹授权框）', async () => {
    let keychainCalls = 0
    const p = createOAuthUsageProvider({
      platform: 'darwin',
      readKeychain: async () => {
        keychainCalls++
        return undefined
      },
      readCredentialsFile: async () => cred(),
      fetch: ok()
    })
    await p.read()
    await p.read()
    expect(keychainCalls).toBe(1)
  })

  it('非 macOS 直接读文件；两处都没有 → 报「未找到」', async () => {
    let keychainCalls = 0
    const p = createOAuthUsageProvider({ platform: 'linux', readKeychain: async () => (keychainCalls++, cred()), readCredentialsFile: async () => undefined, fetch: ok() })
    await expect(p.read()).rejects.toThrow('未找到 Claude Code 登录凭据')
    expect(keychainCalls).toBe(0)
  })

  it('凭据已过期：不刷新不请求；非 2xx、非 JSON、无额度数据、网络错误都只报原因', async () => {
    const base = { platform: 'linux' as const, now: () => 1_000 }
    let fetched = 0
    const expired = createOAuthUsageProvider({ ...base, readCredentialsFile: async () => cred({ expiresAt: 500 }), fetch: async () => (fetched++, new Response('{}')) })
    await expect(expired.read()).rejects.toThrow('已过期')
    expect(fetched).toBe(0)
    const mk = (f: typeof fetch) => createOAuthUsageProvider({ ...base, readCredentialsFile: async () => cred({ expiresAt: 9_999 }), fetch: f })
    await expect(mk(ok({}, 401)).read()).rejects.toThrow('HTTP 401')
    await expect(mk(async () => new Response('<html>')).read()).rejects.toThrow('不是 JSON')
    await expect(mk(ok({ foo: 1 })).read()).rejects.toThrow('没有额度数据')
    await expect(
      mk(async () => {
        throw new Error(`connect failed Bearer ${TOKEN}`)
      }).read()
    ).rejects.toThrow('网络错误或超时')
  })

  it('token 不出现在日志与快照里：失败、成功两条路径都检查（含 refreshToken）', async () => {
    for (const fail of [true, false]) {
      const clock = manualClock(Date.parse('2026-11-21T10:00:00Z'))
      const logs: string[] = []
      const provider = createOAuthUsageProvider({
        platform: 'linux',
        readCredentialsFile: async () => cred(),
        fetch: fail
          ? async () => {
              throw new Error(`boom Authorization: Bearer ${TOKEN}`)
            }
          : ok()
      })
      const svc = new QuotaUsageService({ provider, now: clock.now, officialLimit: () => undefined, log: (m) => void logs.push(m) })
      await svc.refresh()
      const dump = JSON.stringify({ logs, usage: svc.get(), remote: svc.remote() })
      expect(dump).not.toContain(TOKEN)
      expect(dump).not.toContain('SECRETSECRET')
      expect(dump).not.toContain('REFRESHREFRESH')
      expect(dump).toContain(fail ? '额度接口请求失败' : '"usedPct":20')
    }
  })
})
