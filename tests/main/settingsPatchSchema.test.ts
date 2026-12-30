import { describe, expect, it } from 'vitest'
import { settingsPatch } from '../../src/main/settingsPatchSchema'
import { saveSettings, loadSettings } from '../../src/main/settings'
import type { AppSettings } from '../../src/shared/types'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 每个 AppSettings 键都必须在这里登记（TK-207）：
 * - 界面会提交的键给一个典型补丁值，必须能通过 IPC schema；
 * - 只能手改 settings.json 的键标 null（IPC 不接收）。
 * 新增 AppSettings 字段而忘了登记 → `satisfies Record<keyof AppSettings, …>` 在 typecheck 失败；
 * 登记了却没加进 settingsPatch → 下面的用例失败（以前 contextWindow / costPrices 就是这样漏掉的）。
 */
const UI_PATCHES = {
  claudePath: '/usr/local/bin/claude',
  mcpPort: 47831,
  selfProject: 'flagship',
  autoUpdate: true,
  hotUpdate: true,
  signingNoticeDismissed: true,
  releaseBranch: 'main',
  notifications: true,
  taskReviewIntervalMin: 30,
  gitAutoFetchMin: 5,
  watchdog: { enabled: true, idleMin: 10 },
  contextWindow: { default: 200000, extended: 1000000, models: { 'glm-5.3': 1000000 } },
  longRunExclude: ['jdtls'],
  costPrices: { 'glm-4.7': { input: 2, output: 8, cacheWrite: 0, cacheRead: 0.4, currency: 'CNY' } },
  autoRestartStaleSessions: true,
  backgroundStatusLine: false,
  showActivity: false,
  coordinator: true,
  coordinatorResources: true,
  coordinatorSlot: 'worker-low',
  disabledSessionPlugins: ['foo@bar'],
  preventIdleSleep: true,
  hangGuard: true,
  runMode: 'poor',
  triageRouter: 'jev',
  jevConfidence: 0.8,
  mainEntryView: 'grouped',
  archiveDir: '/Volumes/backup/flagship-archives',
  sleepGuardNotBeforeHours: 2,
  defaultModel: 'opus',
  recentCustomModels: ['glm-4.7', 'claude-opus-4-5'],
  terminal: { fontSize: 13, lineHeight: 1.4 },
  modelProviders: { glm: { set: { ANTHROPIC_BASE_URL: 'https://x' }, clear: ['ANTHROPIC_API_KEY'], secretKeys: ['ANTHROPIC_AUTH_TOKEN'] } },
  // 模型 Profile（TK-278）：schema 层形状宽松，6 槽位由 parseSettings 统一校验
  defaultModelProvider: 'claude-official',
  defaultModelProfile: '性能组',
  smartProfiles: { 自动: { kind: 'smart', gateways: [{ ip: '192.168.1.1', mac: 'aa:bb:cc:dd:ee:ff', profile: '性能组' }] } },
  modelProfiles: { 性能组: { plan: { model: 'opus', modelProvider: 'claude-official' }, triage: { model: 'sonnet', modelProvider: 'glm' } } }
} as const
const JSON_ONLY = ['agentsPoll', 'terminalAttach', 'sessionEnv', 'dispatch'] as const

const ALL_KEYS = {
  ...Object.fromEntries(Object.keys(UI_PATCHES).map((k) => [k, true])),
  ...Object.fromEntries(JSON_ONLY.map((k) => [k, false]))
} as Record<string, boolean>

// 编译期保证登记完整：缺任何一个 AppSettings 键这里都会报类型错误
const _complete: Record<keyof AppSettings, true> = {
  ...(Object.fromEntries([...Object.keys(UI_PATCHES), ...JSON_ONLY].map((k) => [k, true])) as Record<keyof typeof UI_PATCHES | (typeof JSON_ONLY)[number], true>)
}
void _complete

describe('IPC settingsPatch schema（TK-207）', () => {
  it('界面会提交的每个设置键都能通过（逐键）', () => {
    for (const [k, v] of Object.entries(UI_PATCHES)) {
      expect(settingsPatch.safeParse({ [k]: v }).success, `键 ${k} 被 IPC schema 拒绝`).toBe(true)
      expect(settingsPatch.safeParse({ [k]: null }).success, `键 ${k} 不接受 null（清除）`).toBe(true)
    }
    expect(Object.keys(ALL_KEYS)).toHaveLength(Object.keys(UI_PATCHES).length + JSON_ONLY.length)
  })

  it('GLM profile 保存的补丁（modelProviders + contextWindow.models）通过', () => {
    const r = settingsPatch.safeParse({
      modelProviders: { 'glm-main': { set: { ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic', ANTHROPIC_MODEL: 'glm-5.3' }, clear: [], secretKeys: ['ANTHROPIC_AUTH_TOKEN'] } },
      contextWindow: { models: { 'glm-5.3': 1000000, 'glm-4.7': 200000 } }
    })
    expect(r.success).toBe(true)
  })

  it('ModelLimits 保存的补丁（contextWindow + costPrices，含清除为 null）通过', () => {
    expect(settingsPatch.safeParse({ contextWindow: { default: 200000, models: { 'glm-5.3': 1000000 } }, costPrices: { 'glm-5.3': { input: 8, output: 28, cacheWrite: 0, cacheRead: 2, currency: 'CNY' } } }).success).toBe(true)
    expect(settingsPatch.safeParse({ contextWindow: null, costPrices: null }).success).toBe(true)
  })

  it('未知字段仍被拒绝（顶层与 contextWindow / costPrices 内部）', () => {
    expect(settingsPatch.safeParse({ bogus: 1 }).success).toBe(false)
    expect(settingsPatch.safeParse({ contextWindow: { nope: 1 } }).success).toBe(false)
    expect(settingsPatch.safeParse({ costPrices: { m: { input: 1, tokens: 2 } } }).success).toBe(false)
    expect(settingsPatch.safeParse({ costPrices: { m: { currency: 'EUR' } } }).success).toBe(false)
    expect(settingsPatch.safeParse({ contextWindow: { models: { m: 'big' } } }).success).toBe(false)
  })

  it('通过 schema 的 GLM / ModelLimits 补丁能真正保存进 settings（取值范围由 parseSettings 校验）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'settingspatch-'))
    try {
      const patch = settingsPatch.parse({ contextWindow: { models: { 'glm-5.3': 1000000 } }, costPrices: { 'glm-5.3': { input: 8, output: 28, cacheWrite: 0, cacheRead: 2, currency: 'CNY' } } })
      await saveSettings(dir, patch as Parameters<typeof saveSettings>[1])
      const s = await loadSettings(dir)
      expect(s.contextWindow?.models).toEqual({ 'glm-5.3': 1000000 })
      expect(s.costPrices?.['glm-5.3']).toMatchObject({ input: 8, currency: 'CNY' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
