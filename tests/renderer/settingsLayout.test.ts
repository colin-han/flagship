import { describe, expect, it } from 'vitest'
import type { SettingsView } from '../../src/shared/ipc'
import { SECTION_GROUP, groupOfSection, ITEMS, MODELS_TABS, SECTIONS, dirtyFields, dirtySections, pageHasForm, pageLabel, restartNeeded, restorePage, isLongHint, itemMatches, matchItemIds, visibleSections } from '../../src/renderer/settingsLayout'
import { WATCHDOG_FIELDS, formOf } from '../../src/renderer/settingsLogic'

const emptyView = { settings: {} } as unknown as SettingsView
const labelsOf = (q: string): string[] => ITEMS.filter((i) => matchItemIds(q).has(i.id)).map((i) => i.label)

describe('设置项分区清单', () => {
  it('每个设置表单字段（含 watchdog 各阈值）都归属某个设置项，漏项会失败', () => {
    const covered = new Set(ITEMS.flatMap((i) => i.fields))
    const required = Object.keys(formOf(emptyView)).filter((k) => k !== 'watchdog')
    required.push('watchdog', ...WATCHDOG_FIELDS.map((w) => `watchdog.${w.key}`))
    expect(required.filter((k) => !covered.has(k))).toEqual([])
  })

  it('不在表单里的设置（Model Provider / 密钥 / coser / context 与价格 / 子进程统计）也各有设置项', () => {
    const keys = new Set(ITEMS.flatMap((i) => i.keys))
    for (const k of ['modelProviders', 'secretKeys', 'coser', 'contextWindow', 'costPrices', 'execStats']) expect(keys.has(k)).toBe(true)
  })

  it('设置项 id 唯一，且都属于已定义的分区；每个分区至少一项', () => {
    expect(new Set(ITEMS.map((i) => i.id)).size).toBe(ITEMS.length)
    const sections = new Set(SECTIONS.map((s) => s.id))
    expect(ITEMS.every((i) => sections.has(i.section))).toBe(true)
    for (const s of SECTIONS) expect(ITEMS.some((i) => i.section === s.id)).toBe(true)
  })

  it('巡检阈值归入「阈值」子组，开关本身不在子组里', () => {
    expect(ITEMS.filter((i) => i.group === 'thresholds')).toHaveLength(WATCHDOG_FIELDS.length)
    expect(ITEMS.find((i) => i.id === 'watchdogEnabled')?.group).toBeUndefined()
  })
})

describe('搜索过滤', () => {
  it('空查询 = 全部', () => {
    expect(matchItemIds('  ').size).toBe(ITEMS.length)
  })

  it('“巡检”只命中巡检相关项（开关、阈值、走查间隔）', () => {
    const ids = matchItemIds('巡检')
    expect(ids.has('watchdogEnabled')).toBe(true)
    expect(ids.has('watchdog.stuckBusyMin')).toBe(true)
    expect(ids.has('fontSize')).toBe(false)
    expect(ids.has('mcpPort')).toBe(false)
    expect(visibleSections(ids)).toEqual(['tasks'])
  })

  it('“字号”→ 终端字号；“端口”→ MCP 端口；“GLM”→ Model Provider 与 context 价格；“模型窗口”→ 同一条', () => {
    expect(labelsOf('字号')).toEqual(['终端字号'])
    expect(labelsOf('端口')).toEqual(['MCP 端口'])
    expect(labelsOf('GLM')).toEqual(['Model Provider', '模型窗口、context 上限与价格'])
    expect(labelsOf('模型窗口')).toContain('模型窗口、context 上限与价格') // D-9：改名后两个说法都能搜到
  })

  it('也能按设置键名搜索，忽略大小写，多个词需同时满足', () => {
    expect(labelsOf('mcpport')).toEqual(['MCP 端口'])
    expect(labelsOf('巡检 字号')).toEqual([])
  })

  it('已删除的热更新、主题、发布分支（D-151）搜不到', () => {
    const ids = ITEMS.map((i) => i.id)
    for (const id of ['hotUpdate', 'theme', 'releaseBranch']) {
      expect(ids).not.toContain(id)
      expect(labelsOf(id)).toEqual([])
    }
    for (const q of ['热更新', '主题']) expect(labelsOf(q)).toEqual([])
  })

  it('没有匹配时没有可见分区', () => {
    expect(visibleSections(matchItemIds('zzzz不存在'))).toEqual([])
  })

  it('分区按原顺序返回', () => {
    expect(visibleSections(matchItemIds('')).join()).toBe(SECTIONS.map((s) => s.id).join())
  })

  it('itemMatches 只看标签 / 说明 / 键名 / 搜索词', () => {
    const item = ITEMS.find((i) => i.id === 'mcpPort')
    expect(item && itemMatches(item, '重启')).toBe(true)
    expect(item && itemMatches(item, '通用')).toBe(false)
  })
})

describe('未保存项计数', () => {
  it('没改动为空；改动的字段各计一项，watchdog 阈值按项展开', () => {
    const base = formOf(emptyView)
    expect(dirtyFields(base, base)).toEqual([])
    const cur = { ...base, mcpPort: '1', notifications: !base.notifications, watchdog: { ...base.watchdog, stuckBusyMin: '9', offlineMin: '3' } }
    expect(dirtyFields(base, cur).sort()).toEqual(['mcpPort', 'notifications', 'watchdog.offlineMin', 'watchdog.stuckBusyMin'])
  })
})

describe('分页（D-53）', () => {
  it('说明较长时才收起', () => {
    expect(isLongHint('留空 = 自动查找')).toBe(false)
    expect(isLongHint(ITEMS.find((i) => i.id === 'autoRestartStaleSessions')?.hint ?? '')).toBe(true)
  })

  it('模型页的设置项都标了所在标签；其余分区的项没有标签', () => {
    for (const i of ITEMS) expect(i.tab !== undefined).toBe(i.section === 'models')
    expect(ITEMS.find((i) => i.id === 'modelProfiles')?.tab).toBe('profile')
    // 默认模型与 Profile 无关，移到会话页（TK-327）
    expect(ITEMS.find((i) => i.id === 'defaultModel')?.section).toBe('sessions')
    expect(ITEMS.find((i) => i.id === 'modelProfiles')?.tab).toBe('profile')
    for (const id of ['modelProviders', 'secrets', 'coserImport', 'modelLimits']) expect(ITEMS.find((i) => i.id === id)?.tab).toBe('provider')
    expect(MODELS_TABS.map((t) => t.title)).toEqual(['Model Provider', 'Model Profile'])
  })

  it('搜索结果注明所属页（模型页带标签名）', () => {
    expect(pageLabel(ITEMS.find((i) => i.id === 'mcpPort') as (typeof ITEMS)[number])).toBe('高级与诊断')
    expect(pageLabel(ITEMS.find((i) => i.id === 'modelProfiles') as (typeof ITEMS)[number])).toBe('模型 › Model Profile')
    expect(pageLabel(ITEMS.find((i) => i.id === 'defaultModel') as (typeof ITEMS)[number])).toBe('会话')
    expect(labelsOf('测试连接')).toEqual(['Model Provider'])
  })

  it('未保存的修改归属到对应分区（导航小圆点）', () => {
    expect([...dirtySections(['mcpPort', 'defaultModel', 'watchdog.stuckBusyMin'])].sort()).toEqual(['advanced', 'sessions', 'tasks'])
    expect(dirtySections([]).size).toBe(0)
  })

  it('记住的页：合法值恢复；缺失 / 不合法 / 存储抛错都回到第一页', () => {
    expect(restorePage(() => 'models:profile')).toEqual({ section: 'models', tab: 'profile' })
    expect(restorePage(() => 'release')).toEqual({ section: 'release', tab: 'provider' })
    expect(restorePage(() => null)).toEqual({ section: 'general', tab: 'provider' })
    expect(restorePage(() => 'nope:zzz')).toEqual({ section: 'general', tab: 'provider' })
    expect(restorePage(() => { throw new Error('denied') })).toEqual({ section: 'general', tab: 'provider' })
  })
})

describe('保存语义（TK-327）', () => {
  it('底部保存栏只管表单项：模型页没有表单项', () => {
    expect(pageHasForm('models')).toBe(false)
    expect(pageHasForm('general')).toBe(true)
    expect(pageHasForm('sessions')).toBe(true)
  })
  it('保存后列出需重启 app 才生效的项（按名称、去重）', () => {
    expect(restartNeeded(['mcpPort', 'notifications'], { mcpPort: 'restart-app', notifications: 'immediate' })).toEqual(['MCP 端口'])
    expect(restartNeeded(['notifications'], { notifications: 'immediate' })).toEqual([])
  })
  it('说明里不再重复「留空 = 默认值」（界面另行补上当前默认值）', () => {
    for (const id of ['sleepGuardNotBeforeHours', 'taskReviewIntervalMin', 'selfProject', 'defaultModel']) {
      expect(ITEMS.find((i) => i.id === id)?.hint ?? '').not.toContain('留空')
    }
  })

  it('设置分「常用 / 高级」两级（TK-456）：开发者向条目在高级页，常用页没有', () => {
    expect(SECTION_GROUP.general).toBe('common')
    expect(groupOfSection('advanced')).toBe('advanced')
    for (const id of ['signing', 'selfProject', 'claudePath', 'disabledPlugins']) {
      const it = ITEMS.find((i) => i.id === id)
      expect(it && groupOfSection(it.section), id).toBe('advanced')
    }
    for (const id of ['notifications', 'runMode', 'secrets']) {
      const it = ITEMS.find((i) => i.id === id)
      expect(it && groupOfSection(it.section), id).toBe('common')
    }
  })
})
