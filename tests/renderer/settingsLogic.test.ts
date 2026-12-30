import { describe, expect, it } from 'vitest'
import type { SettingsView } from '../../src/shared/ipc'
import {
  buildPatch,
  foreignKeys,
  limitOwner,
  mergeScoped,
  providerModels,
  scopedEntries,
  connectionResultText,
  contextModelsToText,
  parseContextModels,
  parsePrices,
  pricesToText,
  defaultModelOf,
  isSecretOverwriteError,
  formOf,
  parseProfileText,
  profileToText,
  secretStatus,
  secretWrites,
  splitPastedSecrets,
  terminalFontOf
} from '../../src/renderer/settingsLogic'

const view = (settings: SettingsView['settings'] = {}): SettingsView => ({
  settings,
  defaults: {
    mcpPort: 47821,
    selfProject: 'flagship',
    releaseBranch: 'main',
    taskReviewIntervalMin: 30,
    gitAutoFetchMin: 0,
    watchdog: { enabled: true, intervalSec: 60, stuckBusyMin: 20, stuckSilentMin: 10, offlineMin: 2, dirtyMin: 10, dedupeMin: 30, mcpFailures: 2, taskOwnerOfflineMin: 10, taskMultiInProgress: 2, taskReviewStaleMin: 30, taskReviewMergedMin: 15, discussionAnsweredMin: 30, discussionNeedsUserMin: 10080, mergeStaleMin: 30, longRunMin: 15, overloadFactor: 2, overloadMin: 10 },
    terminal: { fontSize: 14, lineHeight: 1.35 },
    defaultModel: 'sonnet'
  },
  limits: { terminal: { fontSize: { min: 8, max: 32 }, lineHeight: { min: 1, max: 2.5 } } },
  effects: {},
  dataDir: '/d',
  secretKeys: ['ANTHROPIC_AUTH_TOKEN'],
  secretStorageAvailable: true,
  builtinProfiles: ['claude-official'],
  profileUsage: {},
  modelProfileUsage: {}
})

describe('buildPatch', () => {
  it('没改动：补丁为空', () => {
    const v = view({ notifications: false, mcpPort: 50000, terminal: { fontSize: 16 } })
    expect(buildPatch(v, formOf(v))).toEqual({ patch: {}, errors: {} })
  })

  it('热更新开关：默认开启；关闭写 false，改回默认为 null', () => {
    const v = view()
    expect(formOf(v).hotUpdate).toBe(true)
    expect(buildPatch(v, { ...formOf(v), hotUpdate: false }).patch).toEqual({ hotUpdate: false })
    const off = view({ hotUpdate: false })
    expect(formOf(off).hotUpdate).toBe(false)
    expect(buildPatch(off, { ...formOf(off), hotUpdate: true }).patch).toEqual({ hotUpdate: null })
  })

  it('只提交变化的项；空串恢复默认（null）；开关回到默认值时为 null', () => {
    const v = view({ notifications: false, defaultModel: 'opus', taskReviewIntervalMin: 5 })
    const f = { ...formOf(v), notifications: true, defaultModel: '', taskReviewIntervalMin: '10', releaseBranch: ' develop ' } // 全局发布分支已迁移到项目设置，不再可改
    expect(buildPatch(v, f).patch).toEqual({ notifications: null, defaultModel: null, taskReviewIntervalMin: 10 })
  })

  it('关闭自动更新写 false；终端字号 / 行高合并成一个 terminal 对象；清空为 null', () => {
    const v = view()
    const f = { ...formOf(v), autoUpdate: false, fontSize: '15', lineHeight: '1.5' }
    expect(buildPatch(v, f).patch).toEqual({ autoUpdate: false, terminal: { fontSize: 15, lineHeight: 1.5 } })
    const v2 = view({ terminal: { fontSize: 15 } })
    expect(buildPatch(v2, { ...formOf(v2), fontSize: '' }).patch).toEqual({ terminal: null })
  })

  it('watchdog：阈值与开关合并；全部回到默认为 null', () => {
    const v = view()
    const f = { ...formOf(v), watchdogEnabled: false, watchdog: { ...formOf(v).watchdog, stuckBusyMin: '45' } }
    expect(buildPatch(v, f).patch).toEqual({ watchdog: { stuckBusyMin: 45, enabled: false } })
    const v2 = view({ watchdog: { stuckBusyMin: 45 } })
    expect(buildPatch(v2, { ...formOf(v2), watchdog: { ...formOf(v2).watchdog, stuckBusyMin: '' } }).patch).toEqual({ watchdog: null })
  })

  it('非法值给出明确提示且不生成补丁', () => {
    const v = view()
    const f = { ...formOf(v), mcpPort: '70000', taskReviewIntervalMin: '-1', fontSize: '3', lineHeight: 'abc', defaultModel: '-x', watchdog: { ...formOf(v).watchdog, intervalSec: '0' } }
    const r = buildPatch(v, f)
    expect(r.patch).toEqual({})
    expect(Object.keys(r.errors).sort()).toEqual(['defaultModel', 'fontSize', 'lineHeight', 'mcpPort', 'taskReviewIntervalMin', 'watchdog.intervalSec'])
    expect(r.errors['mcpPort']).toContain('1-65535')
    expect(r.errors['fontSize']).toContain('8-32')
  })
})

describe('Model Provider 文本', () => {
  it('文本 ⇄ profile 往返；忽略空行与注释', () => {
    const p = { set: { A: '1', B: 'x=y' }, clear: ['C'], secretKeys: ['T'] }
    expect(parseProfileText(profileToText(p))).toEqual({ profile: p })
    expect(parseProfileText({ set: '# c\n\nA=1\n', clear: '\n', secrets: '' })).toEqual({ profile: { set: { A: '1' }, clear: [], secretKeys: [] } })
  })
  it('格式错误与重复键被拒绝', () => {
    expect(parseProfileText({ set: 'novalue', clear: '', secrets: '' })).toEqual({ error: '设置值第 1 行格式应为 KEY=value' })
    expect(parseProfileText({ set: '=x', clear: '', secrets: '' })).toHaveProperty('error')
    expect(parseProfileText({ set: 'A=1\nA=2', clear: '', secrets: '' })).toEqual({ error: '变量 A 重复' })
  })
  it('secretStatus：按密钥库已配置的键名标注', () => {
    expect(secretStatus({ set: {}, clear: [], secretKeys: ['ANTHROPIC_AUTH_TOKEN', 'X'] }, ['ANTHROPIC_AUTH_TOKEN'])).toEqual([
      { key: 'ANTHROPIC_AUTH_TOKEN', present: true },
      { key: 'X', present: false }
    ])
  })
})

describe('终端字体与默认模型取值', () => {
  const fb = { fontSize: 12, lineHeight: 1.2 }
  it('终端：用户设置 > 视图缺省 > 内置回退（逐项）', () => {
    expect(terminalFontOf(null, fb)).toEqual(fb)
    expect(terminalFontOf(view(), fb)).toEqual({ fontSize: 14, lineHeight: 1.35 })
    expect(terminalFontOf(view({ terminal: { fontSize: 18 } }), fb)).toEqual({ fontSize: 18, lineHeight: 1.35 })
  })
  it('默认模型：用户设置 > 视图缺省 > sonnet', () => {
    expect(defaultModelOf(null)).toBe('sonnet')
    expect(defaultModelOf(view())).toBe('sonnet')
    expect(defaultModelOf(view({ defaultModel: 'opus' }))).toBe('opus')
  })
})

describe('阻止空闲休眠（TK-98）', () => {
  it('默认开；关闭写 false，恢复默认写 null；阈值为非负数', () => {
    const v = view({})
    expect(formOf(v)).toMatchObject({ preventIdleSleep: true, sleepGuardNotBeforeHours: '' })
    expect(buildPatch(v, { ...formOf(v), preventIdleSleep: false }).patch).toEqual({ preventIdleSleep: false })
    expect(formOf(v).hangGuard).toBe(true)
    expect(buildPatch(v, { ...formOf(v), hangGuard: false }).patch).toEqual({ hangGuard: false })
    expect(buildPatch(view({ hangGuard: false }), { ...formOf(view({ hangGuard: false })), hangGuard: true }).patch).toEqual({ hangGuard: null })
    expect(buildPatch(v, { ...formOf(v), sleepGuardNotBeforeHours: '3' }).patch).toEqual({ sleepGuardNotBeforeHours: 3 })
    expect(buildPatch(v, { ...formOf(v), sleepGuardNotBeforeHours: '-1' }).errors['sleepGuardNotBeforeHours']).toBeTruthy()
    const off = view({ preventIdleSleep: false, sleepGuardNotBeforeHours: 3 })
    expect(buildPatch(off, { ...formOf(off), preventIdleSleep: true, sleepGuardNotBeforeHours: '' }).patch).toEqual({ preventIdleSleep: null, sleepGuardNotBeforeHours: null })
  })
})

describe('会话中禁用的插件（TK-143）', () => {
  it('缺省显示默认列表；改成别的写入数组，回到默认写 null，清空写 []', () => {
    const v = view({})
    expect(formOf(v).disabledPlugins).toBe('cc-plugin-you-should-know@builtin')
    expect(buildPatch(v, formOf(v)).patch).toEqual({})
    expect(buildPatch(v, { ...formOf(v), disabledPlugins: 'cc-plugin-you-should-know@builtin\nfoo@bar\n\n foo@bar ' }).patch).toEqual({ disabledSessionPlugins: ['cc-plugin-you-should-know@builtin', 'foo@bar'] })
    expect(buildPatch(v, { ...formOf(v), disabledPlugins: '' }).patch).toEqual({ disabledSessionPlugins: [] })
    const custom = view({ disabledSessionPlugins: ['foo@bar'] })
    expect(formOf(custom).disabledPlugins).toBe('foo@bar')
    expect(buildPatch(custom, { ...formOf(custom), disabledPlugins: 'cc-plugin-you-should-know@builtin' }).patch).toEqual({ disabledSessionPlugins: null })
    expect(buildPatch(v, { ...formOf(v), disabledPlugins: 'bad' }).errors['disabledPlugins']).toContain('name@marketplace')
  })
})

describe('主入口显示方式（D-99）', () => {
  it('默认对话分组；改成时间线写入补丁，改回对话分组写 null', () => {
    const v = view({})
    expect(formOf(v)).toMatchObject({ mainEntryView: 'grouped' })
    expect(buildPatch(v, { ...formOf(v), mainEntryView: 'timeline' }).patch).toEqual({ mainEntryView: 'timeline' })
    const t = view({ mainEntryView: 'timeline' })
    expect(formOf(t)).toMatchObject({ mainEntryView: 'timeline' })
    expect(buildPatch(t, { ...formOf(t), mainEntryView: 'grouped' }).patch).toEqual({ mainEntryView: null })
    expect(buildPatch(t, formOf(t)).patch).toEqual({})
  })
})

describe('triage 路由（TK-467）', () => {
  it('默认 haiku；改成 jev 写入补丁，改回 haiku 写 null；阈值留空 = 默认，填写后写入，越界报错', () => {
    const v = view({})
    expect(formOf(v)).toMatchObject({ triageRouter: 'haiku', jevConfidence: '' })
    expect(buildPatch(v, { ...formOf(v), triageRouter: 'jev' }).patch).toEqual({ triageRouter: 'jev' })
    expect(buildPatch(v, { ...formOf(v), jevConfidence: '0.9' }).patch).toEqual({ jevConfidence: 0.9 })
    expect(buildPatch(v, { ...formOf(v), jevConfidence: '0.2' }).errors['jevConfidence']).toContain('0.5')
    const jev = view({ triageRouter: 'jev', jevConfidence: 0.9 })
    expect(formOf(jev)).toMatchObject({ triageRouter: 'jev', jevConfidence: '0.9' })
    expect(buildPatch(jev, { ...formOf(jev), triageRouter: 'haiku', jevConfidence: '' }).patch).toEqual({ triageRouter: null, jevConfidence: null })
    expect(buildPatch(jev, formOf(jev)).patch).toEqual({})
  })
})

describe('运行模式（TK-365）', () => {
  it('默认 default；改成 poor 写入补丁，改回 default 写 null', () => {
    const v = view({})
    expect(formOf(v).runMode).toBe('default')
    expect(buildPatch(v, { ...formOf(v), runMode: 'poor' }).patch).toEqual({ runMode: 'poor' })
    const poor = view({ runMode: 'poor' })
    expect(formOf(poor).runMode).toBe('poor')
    expect(buildPatch(poor, { ...formOf(poor), runMode: 'default' }).patch).toEqual({ runMode: null })
    expect(buildPatch(poor, formOf(poor)).patch).toEqual({})
  })
})

describe('coordinator', () => {
  it('默认关闭；打开写 true，关掉写 null，不影响模型设置', () => {
    const v = view({})
    expect(formOf(v).coordinator).toBe(false)
    expect(buildPatch(v, { ...formOf(v), coordinator: true }).patch).toEqual({ coordinator: true })
    const on = view({ coordinator: true, coordinatorSlot: 'plan' })
    expect(buildPatch(on, { ...formOf(on), coordinator: false }).patch).toEqual({ coordinator: null })
    expect(formOf(v).coordinatorResources).toBe(false)
    expect(buildPatch(on, { ...formOf(on), coordinatorResources: true }).patch).toEqual({ coordinatorResources: true })
  })
})

describe('backgroundStatusLine（TK-83）', () => {
  it('默认关闭；打开写入 true，关回默认写 null', () => {
    const v = view({})
    expect(formOf(v).backgroundStatusLine).toBe(false)
    expect(buildPatch(v, { ...formOf(v), backgroundStatusLine: true }).patch).toEqual({ backgroundStatusLine: true })
    const on = view({ backgroundStatusLine: true })
    expect(formOf(on).backgroundStatusLine).toBe(true)
    expect(buildPatch(on, { ...formOf(on), backgroundStatusLine: false }).patch).toEqual({ backgroundStatusLine: null })
  })
})

describe('autoRestartStaleSessions（TK-65）', () => {
  it('默认开；关闭写 false；回到默认写 null', () => {
    const v = view()
    expect(formOf(v).autoRestartStaleSessions).toBe(true)
    expect(buildPatch(v, { ...formOf(v), autoRestartStaleSessions: false }).patch).toEqual({ autoRestartStaleSessions: false })
    const off = view({ autoRestartStaleSessions: false })
    expect(formOf(off).autoRestartStaleSessions).toBe(false)
    expect(buildPatch(off, { ...formOf(off), autoRestartStaleSessions: true }).patch).toEqual({ autoRestartStaleSessions: null })
    expect(buildPatch(off, formOf(off)).patch).toEqual({})
  })
})

describe('第三方 profile 界面文案（TK-189）', () => {
  it('测试连接结果：成功带型号与延迟，失败带原因', () => {
    expect(connectionResultText({ ok: true, status: 200, latencyMs: 321, model: 'glm-4.7' })).toBe('连接成功：glm-4.7，HTTP 200，321 ms')
    expect(connectionResultText({ ok: false, status: 401, latencyMs: 80, model: 'glm-4.7', error: 'HTTP 401：invalid key' })).toBe('连接失败：HTTP 401：invalid key（80 ms）')
    expect(connectionResultText({ ok: false, latencyMs: 0, model: '', error: 'profile 没有可用的密钥' })).toBe('连接失败：profile 没有可用的密钥')
  })

  it('识别"需确认覆盖密钥"的导入错误', () => {
    expect(isSecretOverwriteError('密钥库里已有不同的 ANTHROPIC_AUTH_TOKEN（别的 profile 在用）；确认覆盖后再导入')).toBe(true)
    expect(isSecretOverwriteError('profile glm 已存在')).toBe(false)
  })
})

describe('模型 context 上限与价格文本（D-31）', () => {
  it('context 上限：往返、k / m 写法、空 = 恢复默认、错误提示', () => {
    expect(contextModelsToText({ 'glm-4.7': 200_000 })).toBe('glm-4.7 = 200000')
    expect(parseContextModels('glm-4.7 = 200k\n# 注释\nglm-5.3 = 1m')).toEqual({ models: { 'glm-4.7': 200_000, 'glm-5.3': 1_000_000 } })
    expect(parseContextModels('  \n')).toEqual({})
    expect(parseContextModels('glm-4.7')).toHaveProperty('error')
    expect(parseContextModels('a = x')).toHaveProperty('error')
    expect(parseContextModels('a = 0')).toHaveProperty('error')
    expect(parseContextModels('a = 1\na = 2')).toHaveProperty('error')
  })

  it('价格：往返、缺省缓存价为 0、CNY 币种、沿用原分档价、错误提示', () => {
    const existing = { 'glm-4.7': { input: 2, output: 8, cacheWrite: 0, cacheRead: 0.4, currency: 'CNY' as const, tiers: [{ inputLt: 32_000, input: 1, output: 4, cacheWrite: 0, cacheRead: 0.2 }] } }
    expect(pricesToText({ 'glm-5.3': { input: 8, output: 28, cacheWrite: 0, cacheRead: 2, currency: 'CNY' }, x: { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 } })).toBe('glm-5.3 = 8 28 0 2 CNY\nx = 1 2 3 4')
    expect(parsePrices('x = 1 2')).toEqual({ prices: { x: { input: 1, output: 2, cacheWrite: 0, cacheRead: 0 } } })
    expect(parsePrices('glm-5.3 = 8 28 0 2 cny')).toEqual({ prices: { 'glm-5.3': { input: 8, output: 28, cacheWrite: 0, cacheRead: 2, currency: 'CNY' } } })
    expect(parsePrices('glm-4.7 = 2 8 0 0.4 CNY', existing)).toEqual({ prices: { 'glm-4.7': existing['glm-4.7'] } })
    expect(parsePrices('')).toEqual({})
    expect(parsePrices('x = 1')).toHaveProperty('error')
    expect(parsePrices('x = 1 -2')).toHaveProperty('error')
    expect(parsePrices('x = 1 2 EUR')).toHaveProperty('error')
    expect(parsePrices('x = a b')).toHaveProperty('error')
  })
})

describe('profile 密钥变量不回显、不入设置（TK-206）', () => {
  const TOKEN = 'sk-abc123SECRETtoken'
  const text = (secrets: string, clear = ''): Parameters<typeof parseProfileText>[0] => ({ set: '', clear, secrets })

  it('密钥变量框误填 KEY=value：报错只提变量名，错误里没有值', () => {
    const r = parseProfileText(text(`ANTHROPIC_AUTH_TOKEN=${TOKEN}`))
    expect(r).toEqual({ error: '密钥变量只写变量名 ANTHROPIC_AUTH_TOKEN，值请填在下方密钥框' })
    expect(JSON.stringify(r)).not.toContain(TOKEN)
  })

  it('不是合法变量名的行（含整行就是 token）：只报行号，不带内容', () => {
    for (const bad of [TOKEN.replace('sk-', 'sk-'), 'a b', '1ABC', `=${TOKEN}`, `bad-name=${TOKEN}`]) {
      const r = parseProfileText(text(`OK\n${bad}`))
      expect(r).toHaveProperty('error')
      expect(JSON.stringify(r)).not.toContain(TOKEN)
      expect(JSON.stringify(r)).not.toContain(bad)
    }
    expect(parseProfileText(text(TOKEN))).toEqual({ error: '密钥变量第 1 行不是合法的变量名（字母、数字、下划线，不以数字开头）' })
  })

  it('置空变量同样校验；设置值的报错不回显这一行', () => {
    const c = parseProfileText(text('', `X=${TOKEN}`))
    expect(c).toEqual({ error: '置空变量只写变量名 X，这里不需要值' })
    expect(JSON.stringify(c)).not.toContain(TOKEN)
    const s = parseProfileText({ set: TOKEN, clear: '', secrets: '' })
    expect(s).toEqual({ error: '设置值第 1 行格式应为 KEY=value' })
    expect(JSON.stringify(parseProfileText({ set: `bad key=${TOKEN}`, clear: '', secrets: '' }))).not.toContain(TOKEN)
  })

  it('合法变量名正常解析', () => {
    expect(parseProfileText(text('ANTHROPIC_AUTH_TOKEN\nB_2', 'ANTHROPIC_API_KEY'))).toEqual({ profile: { set: {}, clear: ['ANTHROPIC_API_KEY'], secretKeys: ['ANTHROPIC_AUTH_TOKEN', 'B_2'] } })
  })

  it('secretStatus 展示：不合法的行不原样显示，KEY=value 只显示 KEY=***，且视为未配置', () => {
    const st = secretStatus({ set: {}, clear: [], secretKeys: [`ANTHROPIC_AUTH_TOKEN=${TOKEN}`, TOKEN, 'OK'] }, ['ANTHROPIC_AUTH_TOKEN', 'OK'])
    expect(st).toEqual([
      { key: 'ANTHROPIC_AUTH_TOKEN=***', present: false },
      { key: '（不合法的变量名，内容已隐藏）', present: false },
      { key: 'OK', present: true }
    ])
    expect(JSON.stringify(st)).not.toContain(TOKEN)
  })

  it('粘贴 KEY=value 自动拆分：KEY 留在框里，value 取出；其余行原样保留', () => {
    const r = splitPastedSecrets(`ANTHROPIC_AUTH_TOKEN=${TOKEN}\nB\nC=\nbad line`)
    expect(r.text).toBe('ANTHROPIC_AUTH_TOKEN\nB\nC\nbad line')
    expect(r.values).toEqual({ ANTHROPIC_AUTH_TOKEN: TOKEN })
    expect(r.moved).toBe(1)
    expect(r.text).not.toContain(TOKEN)
    expect(splitPastedSecrets('A\nB')).toEqual({ text: 'A\nB', values: {}, moved: 0 })
  })

  it('secretWrites：只写仍在列表里且非空的值（去首尾空白）', () => {
    expect(secretWrites(['A', 'B', 'C'], { A: ' v1 ', B: '  ', D: 'gone' })).toEqual([['A', 'v1']])
  })
})

describe('context 上限与价格按 Model Provider 归属（D-53）', () => {
  const glm = { set: { ANTHROPIC_BASE_URL: 'https://x', ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.7', ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3-flash', ANTHROPIC_MODEL: 'glm-4.7' }, clear: [], secretKeys: [] }
  const other = { set: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'kimi-k2' }, clear: [], secretKeys: [] }
  const providers = { glm, other }

  it('providerModels：取模型映射里的模型名，去重去空', () => {
    expect(providerModels(glm)).toEqual(['glm-4.7', 'glm-5.3-flash'])
    expect(providerModels({ set: {} })).toEqual([])
  })

  it('limitOwner：模型名与键互为前缀即归属；都不匹配归「其他」（null）', () => {
    expect(limitOwner('glm-4.7', providers)).toBe('glm')
    expect(limitOwner('glm-5', providers)).toBe('glm')
    expect(limitOwner('kimi-k2-0905', providers)).toBe('other')
    expect(limitOwner('claude-opus-4', providers)).toBeNull()
  })

  it('scopedEntries / mergeScoped：卡片只看自己的条目，保存时并回全量且不动别处', () => {
    const all = { 'glm-4.7': 200_000, 'kimi-k2': 128_000, 'claude-opus-4': 1_000_000 }
    expect(scopedEntries(all, 'glm', providers)).toEqual({ 'glm-4.7': 200_000 })
    expect(scopedEntries(all, null, providers)).toEqual({ 'claude-opus-4': 1_000_000 })
    expect(mergeScoped(all, { 'glm-4.7': 300_000, 'glm-5.3-flash': 1_000_000 }, 'glm', providers)).toEqual({ 'kimi-k2': 128_000, 'claude-opus-4': 1_000_000, 'glm-4.7': 300_000, 'glm-5.3-flash': 1_000_000 })
    expect(mergeScoped({ 'glm-4.7': 1 }, undefined, 'glm', providers)).toBeUndefined()
  })

  it('foreignKeys：编辑出不属于当前卡片的键会被指出', () => {
    expect(foreignKeys({ 'glm-4.7': 1, 'kimi-k2': 2 }, 'glm', providers)).toEqual(['kimi-k2'])
    expect(foreignKeys({ 'claude-x': 1 }, null, providers)).toEqual([])
    expect(foreignKeys({ 'glm-4.7': 1 }, null, providers)).toEqual(['glm-4.7'])
  })
})

describe('archiveDir（D-69，TK-372）', () => {
  it('表单读出 archiveDir；留空 = 默认', () => {
    expect(formOf(view({ archiveDir: '/Volumes/big/archives' })).archiveDir).toBe('/Volumes/big/archives')
    expect(formOf(view()).archiveDir).toBe('')
  })

  it('设置绝对路径生成补丁；清空 → null（恢复默认）；不变不出补丁', () => {
    const v = view({ archiveDir: '/a' })
    const f = formOf(v)
    expect(buildPatch(v, { ...f, archiveDir: '/b' }).patch).toEqual({ archiveDir: '/b' })
    expect(buildPatch(v, { ...f, archiveDir: '  ' }).patch).toEqual({ archiveDir: null })
    expect(buildPatch(v, f).patch).toEqual({})
  })

  it('相对路径报错，补丁为空', () => {
    const v = view()
    const r = buildPatch(v, { ...formOf(v), archiveDir: 'archives' })
    expect(r.errors['archiveDir']).toContain('绝对路径')
    expect(r.patch).toEqual({})
  })
})
