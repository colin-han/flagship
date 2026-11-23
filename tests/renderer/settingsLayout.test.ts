import { describe, expect, it } from 'vitest'
import type { SettingsView } from '../../src/shared/ipc'
import { ITEMS, SECTIONS, activeSectionIndex, dirtyFields, isLongHint, itemMatches, matchItemIds, visibleSections } from '../../src/renderer/settingsLayout'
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

  it('不在表单里的设置（Model Provider / 密钥 / coser / context 与价格 / 子进程统计 / 主题）也各有设置项', () => {
    const keys = new Set(ITEMS.flatMap((i) => i.keys))
    for (const k of ['modelProviders', 'secretKeys', 'coser', 'contextWindow', 'costPrices', 'execStats', 'theme']) expect(keys.has(k)).toBe(true)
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

  it('“字号”→ 终端字号；“端口”→ MCP 端口；“GLM”→ Model Provider 与 context 价格', () => {
    expect(labelsOf('字号')).toEqual(['终端字号'])
    expect(labelsOf('端口')).toEqual(['MCP 端口'])
    expect(labelsOf('GLM')).toEqual(['Model Provider', '模型 context 上限与价格'])
  })

  it('也能按设置键名搜索，忽略大小写，多个词需同时满足', () => {
    expect(labelsOf('mcpport')).toEqual(['MCP 端口'])
    expect(labelsOf('hotUpdate')).toEqual(['只改前端时热更新'])
    expect(labelsOf('热更新 前端')).toEqual(['只改前端时热更新'])
    expect(labelsOf('巡检 字号')).toEqual([])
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

describe('滚动联动与说明收起', () => {
  it('取顶部已越过阈值线的最后一个分区', () => {
    const tops = [0, 300, 700, 1200]
    expect(activeSectionIndex(tops, 0)).toBe(0)
    expect(activeSectionIndex(tops, 280)).toBe(1)
    expect(activeSectionIndex(tops, 1200)).toBe(3)
  })

  it('跳过被隐藏的分区（null）', () => {
    expect(activeSectionIndex([null, 0, null, 400], 0)).toBe(1)
    expect(activeSectionIndex([null, 0, null, 400], 500)).toBe(3)
    expect(activeSectionIndex([null, null], 10)).toBe(0)
  })

  it('长说明才收起', () => {
    expect(isLongHint('留空 = 自动查找')).toBe(false)
    expect(isLongHint(ITEMS.find((i) => i.id === 'autoRestartStaleSessions')?.hint ?? '')).toBe(true)
  })
})
