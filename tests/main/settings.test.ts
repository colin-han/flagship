import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ModelSlot } from '../../src/shared/modelProfiles'
import { loadSettings, parseSettings, resolveArchiveDir, sanitizeRawModelProviders, saveSettings, SETTING_EFFECTS, type ModelProviderMigration } from '../../src/main/settings'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'settings-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})
const write = (json: string): Promise<void> => writeFile(join(dir, 'settings.json'), json)
const read = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>

describe('旧版评测字段（TK-486）', () => {
  it('带已删除的 Jev 评测相关字段的 settings.json 照常加载（忽略这些字段，保留分诊设置）', () => {
    const s = parseSettings({ triageRouter: 'jev', jevConfidence: 0.9, jevEval: { models: ['jev', 'haiku'], rounds: 3 }, jevEvalRounds: 5, jevEvalMaxSamples: 100 }, 'settings.json')
    expect(s.triageRouter).toBe('jev')
    expect(s.jevConfidence).toBe(0.9)
    expect(Object.keys(s).filter((k) => k.toLowerCase().includes('eval'))).toEqual([])
  })
})

describe('modelProfiles（TK-278）', () => {
  const f = 'settings.json'
  const slots = (): Record<ModelSlot, { model: string; modelProvider: string }> => Object.fromEntries(['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'].map((s) => [s, { model: 'sonnet', modelProvider: 'claude-official' }])) as Record<ModelSlot, { model: string; modelProvider: string }>

  it('合法内容规范化读回；生效方式 sessions', () => {
    const s = parseSettings({ modelProfiles: { ' 性能组 ': { ...slots(), plan: { model: ' opus ', modelProvider: ' glm ' } } } }, f)
    expect(s.modelProfiles?.['性能组']?.plan).toEqual({ model: 'opus', modelProvider: 'glm' })
    expect(s.modelProfiles?.['性能组']?.triage).toEqual({ model: 'sonnet', modelProvider: 'claude-official' })
    expect(SETTING_EFFECTS.modelProfiles).toBe('sessions')
  })

  it('不合法内容抛错（缺槽位 / 坏模型名）', () => {
    const bad = slots()
    delete (bad as Partial<Record<ModelSlot, unknown>>)['reviewer']
    expect(() => parseSettings({ modelProfiles: { 组: bad } }, f)).toThrow(/reviewer/)
    expect(() => parseSettings({ modelProfiles: { 组: { ...slots(), plan: { model: '-x' } } } }, f)).toThrow(/plan.model/)
  })

  it('saveSettings：null 删除整个字段', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fs-settings-'))
    try {
      await saveSettings(dir, { modelProfiles: { 组: slots() } })
      expect((await loadSettings(dir)).modelProfiles?.['组']).toBeDefined()
      await saveSettings(dir, { modelProfiles: null })
      expect((await loadSettings(dir)).modelProfiles).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('parseSettings 校验', () => {
  const f = 'settings.json'
  it('各项合法值通过', () => {
    expect(
      parseSettings({ defaultModel: 'opus', terminal: { fontSize: 15, lineHeight: 1.5 }, mcpPort: 50000, taskReviewIntervalMin: 0 }, f)
    ).toMatchObject({ defaultModel: 'opus', terminal: { fontSize: 15, lineHeight: 1.5 }, mcpPort: 50000, taskReviewIntervalMin: 0 })
  })
  it('terminalAttach：idleMin 不小于 1、maxResident 不小于 0 的整数，其余报错（TK-116）', () => {
    expect(parseSettings({ terminalAttach: { idleMin: 10, maxResident: 0 } }, f).terminalAttach).toEqual({ idleMin: 10, maxResident: 0 })
    expect(parseSettings({}, f).terminalAttach).toBeUndefined()
    expect(() => parseSettings({ terminalAttach: { idleMin: 0 } }, f)).toThrow('terminalAttach.idleMin')
    expect(() => parseSettings({ terminalAttach: { maxResident: -1 } }, f)).toThrow('terminalAttach.maxResident')
    expect(() => parseSettings({ terminalAttach: { foo: 1 } }, f)).toThrow('不支持字段 foo')
  })

  it('agentsPoll：四个间隔均为不小于 1000 的整数毫秒，其余报错（TK-81）', () => {
    expect(parseSettings({ agentsPoll: { steadyMs: 15_000, fastMs: 1000 } }, f).agentsPoll).toEqual({ steadyMs: 15_000, fastMs: 1000 })
    expect(parseSettings({}, f).agentsPoll).toBeUndefined()
    expect(() => parseSettings({ agentsPoll: { steadyMs: 500 } }, f)).toThrow('agentsPoll.steadyMs')
    expect(() => parseSettings({ agentsPoll: { x: 5000 } }, f)).toThrow('不支持字段 x')
    expect(() => parseSettings({ agentsPoll: 3 }, f)).toThrow('agentsPoll 必须是对象')
  })
  it('costPrices：模型 → 四项非负单价，其余报错（TK-72）', () => {
    const price = { input: 1, output: 2, cacheWrite: 3, cacheRead: 0.5 }
    expect(parseSettings({ costPrices: { 'claude-x': price } }, f).costPrices).toEqual({ 'claude-x': price })
    expect(parseSettings({ costPrices: { 'claude-x': { input: 1 } } }, f).costPrices).toEqual({ 'claude-x': { input: 1, output: 0, cacheWrite: 0, cacheRead: 0 } })
    expect(parseSettings({}, f).costPrices).toBeUndefined()
    expect(() => parseSettings({ costPrices: { x: { input: -1 } } }, f)).toThrow('costPrices.x.input')
    expect(() => parseSettings({ costPrices: { x: { bogus: 1 } } }, f)).toThrow('不支持字段 bogus')
    expect(() => parseSettings({ costPrices: [] }, f)).toThrow('costPrices')
  })

  it('contextWindow：default / extended 为正整数，其余报错（TK-54）', () => {
    expect(parseSettings({ contextWindow: { default: 128000, extended: 2000000 } }, f).contextWindow).toEqual({ default: 128000, extended: 2000000 })
    expect(parseSettings({}, f).contextWindow).toBeUndefined()
    expect(parseSettings({ contextWindow: { models: { 'glm-5.3': 1_000_000 } } }, f).contextWindow).toEqual({ models: { 'glm-5.3': 1_000_000 } })
    expect(() => parseSettings({ contextWindow: { models: { x: 0 } } }, f)).toThrow('contextWindow.models.x')
    expect(() => parseSettings({ contextWindow: { models: [] } }, f)).toThrow('contextWindow.models')
    expect(() => parseSettings({ contextWindow: { default: 0 } }, f)).toThrow('contextWindow.default')
    expect(() => parseSettings({ contextWindow: { extended: 1.5 } }, f)).toThrow('contextWindow.extended')
    expect(() => parseSettings({ contextWindow: { huge: 1 } }, f)).toThrow('不支持字段 huge')
    expect(() => parseSettings({ contextWindow: 3 }, f)).toThrow('contextWindow 必须是对象')
  })
  it('recentCustomModels：合法列表通过；非字符串数组报错；预设别名与非法模型名静默过滤、去重、截断（TK-217）', () => {
    expect(parseSettings({ recentCustomModels: ['glm-4.7', 'claude-opus-4-5'] }, f).recentCustomModels).toEqual(['glm-4.7', 'claude-opus-4-5'])
    expect(parseSettings({}, f).recentCustomModels).toBeUndefined()
    expect(() => parseSettings({ recentCustomModels: 'glm-4.7' }, f)).toThrow('recentCustomModels 必须是字符串数组')
    expect(() => parseSettings({ recentCustomModels: [3] }, f)).toThrow('recentCustomModels 必须是字符串数组')
    expect(parseSettings({ recentCustomModels: ['haiku', 'glm-4.7', 'bad name', '-x', 'glm-4.7'] }, f).recentCustomModels).toEqual(['glm-4.7'])
    expect(parseSettings({ recentCustomModels: Array.from({ length: 15 }, (_, i) => `m-${i + 1}`) }, f).recentCustomModels).toHaveLength(10)
  })
  it('hotUpdate（TK-181）：布尔值，未设置为 undefined（默认开启）；立即生效', () => {
    expect(parseSettings({ hotUpdate: false }, f)).toMatchObject({ hotUpdate: false })
    expect(parseSettings({}, f).hotUpdate).toBeUndefined()
    expect(() => parseSettings({ hotUpdate: 'yes' }, f)).toThrow('hotUpdate')
    expect(SETTING_EFFECTS['hotUpdate']).toBe('immediate')
  })

  it('hangGuard（TK-564）：缺省开启，类型校验', () => {
    expect(parseSettings({}, f).hangGuard).toBeUndefined()
    expect(parseSettings({ hangGuard: false }, f)).toMatchObject({ hangGuard: false })
    expect(() => parseSettings({ hangGuard: 'no' }, f)).toThrow('hangGuard')
  })

  it('preventIdleSleep / sleepGuardNotBeforeHours（TK-98）：类型校验', () => {
    expect(parseSettings({ preventIdleSleep: false, sleepGuardNotBeforeHours: 3 }, f)).toMatchObject({ preventIdleSleep: false, sleepGuardNotBeforeHours: 3 })
    expect(parseSettings({}, f).preventIdleSleep).toBeUndefined()
    expect(() => parseSettings({ preventIdleSleep: 'yes' }, f)).toThrow('preventIdleSleep')
    expect(() => parseSettings({ sleepGuardNotBeforeHours: -1 }, f)).toThrow('sleepGuardNotBeforeHours')
  })

  it('disabledSessionPlugins（TK-143）：name@marketplace 字符串数组；缺省未设置；空数组合法', () => {
    expect(parseSettings({ disabledSessionPlugins: ['a@b', 'x-y@builtin'] }, f).disabledSessionPlugins).toEqual(['a@b', 'x-y@builtin'])
    expect(parseSettings({ disabledSessionPlugins: [] }, f).disabledSessionPlugins).toEqual([])
    expect(parseSettings({}, f).disabledSessionPlugins).toBeUndefined()
    expect(() => parseSettings({ disabledSessionPlugins: ['no-at'] }, f)).toThrow('disabledSessionPlugins')
    expect(() => parseSettings({ disabledSessionPlugins: 'a@b' }, f)).toThrow('disabledSessionPlugins')
  })

  it('archiveDir（D-69）：绝对路径通过，相对路径 / 非字符串报错；resolveArchiveDir 空 = <数据目录>/archives', () => {
    expect(parseSettings({ archiveDir: '/x/arch' }, f).archiveDir).toBe('/x/arch')
    expect(() => parseSettings({ archiveDir: 'rel/dir' }, f)).toThrow('archiveDir')
    expect(() => parseSettings({ archiveDir: 3 }, f)).toThrow('archiveDir')
    expect(resolveArchiveDir({}, '/data')).toBe('/data/archives')
    expect(resolveArchiveDir({ archiveDir: '  ' }, '/data')).toBe('/data/archives')
    expect(resolveArchiveDir({ archiveDir: '/x/arch' }, '/data')).toBe('/x/arch')
    expect(SETTING_EFFECTS['archiveDir']).toBe('immediate')
  })
  it('runMode（TK-365）：三种取值通过，未设置为 undefined（默认模式），其它报错；立即生效', () => {
    for (const m of ['default', 'poor', 'efficiency'] as const) expect(parseSettings({ runMode: m }, f).runMode).toBe(m)
    expect(parseSettings({}, f).runMode).toBeUndefined()
    expect(() => parseSettings({ runMode: 'rich' }, f)).toThrow('runMode')
    expect(SETTING_EFFECTS['runMode']).toBe('immediate')
  })
  it('triageRouter / jevConfidence（TK-467）：haiku | jev 与 0.5–1 的阈值通过，未设置为 undefined，其它报错；立即生效', () => {
    for (const r of ['haiku', 'jev'] as const) expect(parseSettings({ triageRouter: r }, f).triageRouter).toBe(r)
    expect(parseSettings({}, f).triageRouter).toBeUndefined()
    expect(() => parseSettings({ triageRouter: 'gpt' }, f)).toThrow('triageRouter')
    expect(parseSettings({ jevConfidence: 0.9 }, f).jevConfidence).toBe(0.9)
    for (const bad of [0.4, 1.1, 'x']) expect(() => parseSettings({ jevConfidence: bad }, f)).toThrow('jevConfidence')
    expect(SETTING_EFFECTS['triageRouter']).toBe('immediate')
    expect(SETTING_EFFECTS['jevConfidence']).toBe('immediate')
  })
  it('mainEntryView（D-99）：timeline | grouped 通过，未设置为 undefined，其它报错；立即生效', () => {
    for (const v of ['timeline', 'grouped'] as const) expect(parseSettings({ mainEntryView: v }, f).mainEntryView).toBe(v)
    expect(parseSettings({}, f).mainEntryView).toBeUndefined()
    expect(() => parseSettings({ mainEntryView: 'tree' }, f)).toThrow('mainEntryView')
    expect(SETTING_EFFECTS['mainEntryView']).toBe('immediate')
  })
  it('coordinator / coordinatorSlot：类型校验，默认未设置（关闭）', () => {
    expect(parseSettings({ coordinator: true, coordinatorSlot: 'plan' }, f)).toMatchObject({ coordinator: true, coordinatorSlot: 'plan' })
    expect(parseSettings({}, f).coordinator).toBeUndefined()
    expect(() => parseSettings({ coordinator: 1 }, f)).toThrow('coordinator')
    expect(parseSettings({ coordinatorResources: true }, f).coordinatorResources).toBe(true)
    expect(() => parseSettings({ coordinatorResources: 1 }, f)).toThrow('coordinatorResources')
    expect(() => parseSettings({ coordinatorSlot: 'boss' }, f)).toThrow('coordinatorSlot')
  })

  it('backgroundStatusLine：布尔值通过，非布尔报错，默认未设置（TK-83）', () => {
    expect(parseSettings({ backgroundStatusLine: true }, f).backgroundStatusLine).toBe(true)
    expect(parseSettings({}, f).backgroundStatusLine).toBeUndefined()
    expect(() => parseSettings({ backgroundStatusLine: 'on' }, f)).toThrow('backgroundStatusLine')
  })

  it('autoRestartStaleSessions：布尔值通过，非布尔报错', () => {
    expect(parseSettings({ autoRestartStaleSessions: false }, f).autoRestartStaleSessions).toBe(false)
    expect(parseSettings({}, f).autoRestartStaleSessions).toBeUndefined()
    expect(() => parseSettings({ autoRestartStaleSessions: 'yes' }, f)).toThrow('autoRestartStaleSessions')
  })
  it('非法值带字段名报错', () => {
    expect(() => parseSettings({ mcpPort: 70000 }, f)).toThrow('mcpPort')
    expect(() => parseSettings({ defaultModel: '-x' }, f)).toThrow('defaultModel')
    expect(() => parseSettings({ terminal: { fontSize: 3 } }, f)).toThrow('terminal.fontSize')
    expect(() => parseSettings({ terminal: { lineHeight: 9 } }, f)).toThrow('terminal.lineHeight')
    expect(() => parseSettings({ terminal: { nope: 1 } }, f)).toThrow('不支持字段 nope')
    expect(() => parseSettings({ autoUpdate: 'yes' }, f)).toThrow('autoUpdate')
    expect(() => parseSettings([], f)).toThrow('JSON 对象')
  })
  it('自定义 profile：合法通过；token 类变量写进 set、重名、内置名、变量重复被拒绝', () => {
    const ok = { 'my-proxy': { set: { ANTHROPIC_BASE_URL: 'https://x.example', ANTHROPIC_MODEL: 'm' }, clear: ['CLAUDE_CODE_USE_BEDROCK'], secretKeys: ['ANTHROPIC_AUTH_TOKEN'] } }
    expect(parseSettings({ modelProviders: ok }, f).modelProviders).toEqual(ok)
    expect(() => parseSettings({ modelProviders: { p1: { set: { ANTHROPIC_AUTH_TOKEN: 'sk-xxx' }, clear: [], secretKeys: [] } } }, f)).toThrow('密钥')
    expect(() => parseSettings({ modelProviders: { p1: { set: { MY_API_KEY: 'x' }, clear: [], secretKeys: [] } } }, f)).toThrow('密钥')
    expect(() => parseSettings({ modelProviders: { 'claude-official': { set: {}, clear: [], secretKeys: [] } } }, f)).toThrow('内置')
    expect(() => parseSettings({ modelProviders: { P1: { set: {}, clear: [], secretKeys: [] } } }, f)).toThrow('profile 名')
    expect(() => parseSettings({ modelProviders: { p1: { set: { A: '1' }, clear: ['A'], secretKeys: [] } } }, f)).toThrow('多个列表')
    expect(() => parseSettings({ modelProviders: { p1: { set: { '1bad': '1' }, clear: [], secretKeys: [] } } }, f)).toThrow('不合法')
    expect(() => parseSettings({ modelProviders: { p1: { set: 3, clear: [], secretKeys: [] } } }, f)).toThrow('set')
  })
})

describe('saveSettings', () => {
  it('合并补丁并原子写入；null 恢复默认；未涉及的项与未知项原样保留', async () => {
    await write(JSON.stringify({ notifications: false, selfProject: 'x', somethingElse: { a: 1 } }))
    const s1 = await saveSettings(dir, { defaultModel: 'haiku', notifications: null })
    expect(s1).toEqual({ selfProject: 'x', defaultModel: 'haiku' })
    expect(await read()).toEqual({ selfProject: 'x', somethingElse: { a: 1 }, defaultModel: 'haiku' })
    expect(loadSettings(dir)).toEqual({ selfProject: 'x', defaultModel: 'haiku' })
  })
  it('文件不存在时创建', async () => {
    await mkdir(dir, { recursive: true })
    await saveSettings(dir, { terminal: { fontSize: 16 } })
    expect(await read()).toEqual({ terminal: { fontSize: 16 } })
  })
  it('非法补丁整体拒绝，文件不变', async () => {
    await write(JSON.stringify({ defaultModel: 'opus' }))
    await expect(saveSettings(dir, { defaultModel: 'sonnet', mcpPort: 0 })).rejects.toThrow('mcpPort')
    expect(await read()).toEqual({ defaultModel: 'opus' })
  })
  it('文件损坏时拒绝写入（不覆盖用户内容）', async () => {
    await write('{not json')
    await expect(saveSettings(dir, { defaultModel: 'opus' })).rejects.toThrow('JSON 损坏')
    expect(await readFile(join(dir, 'settings.json'), 'utf8')).toBe('{not json')
  })
})

describe('profile 变量名里误填的 token（TK-206）', () => {
  const TOKEN = 'sk-abc123SECRETtoken'
  const bad = { set: {}, clear: [`X=${TOKEN}`], secretKeys: [`ANTHROPIC_AUTH_TOKEN=${TOKEN}`, TOKEN, 'OK'] }

  it('校验报错不含值：parseSettings / saveSettings 的错误都只提变量名', async () => {
    let msg = ''
    try {
      parseSettings({ modelProviders: { p1: bad } }, 'settings.json')
    } catch (e) {
      msg = (e as Error).message
    }
    expect(msg).toContain('不合法')
    expect(msg).not.toContain(TOKEN)
    await expect(saveSettings(dir, { modelProviders: { p1: bad } })).rejects.toThrow(/不合法/)
    await expect(saveSettings(dir, { modelProviders: { p1: bad } }).catch((e: Error) => e.message)).resolves.not.toContain(TOKEN)
  })

  it('sanitizeRawModelProviders：剔除不合法项、取出 KEY=value 的值，结果里没有值', () => {
    const { raw, migration } = sanitizeRawModelProviders({ modelProviders: { p1: bad, p2: { set: {}, clear: [], secretKeys: ['A'] } }, defaultModel: 'opus' })
    expect(migration).toEqual({ profiles: ['p1'], secrets: { ANTHROPIC_AUTH_TOKEN: TOKEN }, dropped: 3 })
    expect(JSON.stringify(raw)).not.toContain(TOKEN)
    expect(raw['modelProviders']).toEqual({ p1: { set: {}, clear: ['X'], secretKeys: ['ANTHROPIC_AUTH_TOKEN', 'OK'] }, p2: { set: {}, clear: [], secretKeys: ['A'] } })
    expect(raw['defaultModel']).toBe('opus')
    // 干净的数据原样返回（同一对象），不报迁移
    const clean = { modelProviders: { p: { set: {}, clear: [], secretKeys: ['A'] } } }
    expect(sanitizeRawModelProviders(clean)).toEqual({ raw: clean, migration: undefined })
  })

  it('清理后与 secretKeys / set 重名的 clear 项被去掉（避免校验“同一变量出现在多个列表”）', () => {
    const { raw } = sanitizeRawModelProviders({ modelProviders: { p1: { set: {}, clear: ['K', 'Z'], secretKeys: [`K=${TOKEN}`] } } })
    expect(raw['modelProviders']).toEqual({ p1: { set: {}, clear: ['Z'], secretKeys: ['K'] } })
  })

  it('loadSettings：历史遗留的坏数据不再导致启动失败，内存里已清理并通过回调交出密钥值', async () => {
    await write(JSON.stringify({ modelProviders: { p1: bad } }))
    let got: ModelProviderMigration | undefined
    const s = loadSettings(dir, (m) => {
      got = m
    })
    expect(s.modelProviders?.['p1']).toEqual({ set: {}, clear: ['X'], secretKeys: ['ANTHROPIC_AUTH_TOKEN', 'OK'] })
    expect(got?.secrets).toEqual({ ANTHROPIC_AUTH_TOKEN: TOKEN })
    expect(JSON.stringify(s)).not.toContain(TOKEN)
  })

  it('saveSettings：磁盘上的坏数据不阻塞保存，保存后 settings.json 里不再有值', async () => {
    await write(JSON.stringify({ modelProviders: { p1: bad }, defaultModel: 'sonnet' }))
    await saveSettings(dir, { defaultModel: 'opus' })
    const onDisk = JSON.stringify(await read())
    expect(onDisk).not.toContain(TOKEN)
    expect((await read())['defaultModel']).toBe('opus')
  })
})
