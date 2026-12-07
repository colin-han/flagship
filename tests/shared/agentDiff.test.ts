import { describe, expect, it } from 'vitest'
import type { AgentOp } from '../../src/shared/agentControl'
import { agentChangeView, agentValueText } from '../../src/shared/agentDiff'

const op = (over: Partial<AgentOp>): AgentOp => ({ target: 'project', targetLabel: 'demo', field: 'goal', fieldLabel: '目标', before: '', after: '', ...over })

describe('agentValueText', () => {
  it('字符串按原文保留换行，不做 JSON 转义', () => {
    expect(agentValueText('第一行\n第二行', 'after')).toBe('第一行\n第二行')
  })
  it('改前为空 / null / 未定义显示（未设置）；改后空串显示（空）', () => {
    expect(agentValueText('', 'before')).toBe('（未设置）')
    expect(agentValueText(null, 'before')).toBe('（未设置）')
    expect(agentValueText(undefined, 'before')).toBe('（未设置）')
    expect(agentValueText('', 'after')).toBe('（空）')
  })
  it('密钥只显示是否设置，绝不显示值', () => {
    expect(agentValueText('sk-demo-value', 'after', true)).toBe('（已设置）')
    expect(agentValueText('', 'before', true)).toBe('（未设置）')
  })
  it('对象缩进展开，数字与布尔转文本', () => {
    expect(agentValueText({ a: 1 }, 'after')).toBe('{\n  "a": 1\n}')
    expect(agentValueText(3, 'after')).toBe('3')
    expect(agentValueText(false, 'after')).toBe('false')
  })
})

describe('agentChangeView', () => {
  it('字符串改动：标题「对象 · 字段」，左右栏按行拆分并做行级差异高亮', () => {
    const v = agentChangeView([op({ before: '甲\n乙', after: '甲\n丙' })])
    expect(v.changes).toHaveLength(1)
    expect(v.changes[0]?.title).toBe('demo · 目标')
    expect(v.changes[0]?.before).toEqual([{ text: '甲' }, { text: '乙', mark: 'del' }])
    expect(v.changes[0]?.after).toEqual([{ text: '甲' }, { text: '丙', mark: 'add' }])
  })
  it('改前为空：左栏显示（未设置）且不做高亮', () => {
    const v = agentChangeView([op({ before: null, after: '新目标' })])
    expect(v.changes[0]?.before).toEqual([{ text: '（未设置）' }])
    expect(v.changes[0]?.after).toEqual([{ text: '新目标' }])
  })
  it('对象值按 key 拆开，只列有变化的 key，没变的折叠进 unchanged', () => {
    const v = agentChangeView([
      op({ field: 'extraPrompts', fieldLabel: '附加提示词', before: { common: 'a\nb', worker: 'w', reviewer: 'r' }, after: { common: 'a\nc', worker: 'w', reviewer: 'r' } })
    ])
    expect(v.changes.map((c) => c.title)).toEqual(['demo · 附加提示词 · common'])
    expect(v.unchanged).toEqual([{ title: 'demo · 附加提示词', keys: ['worker', 'reviewer'] }])
  })
  it('对象从无到有 / 新增或删除 key：缺失一侧显示（未设置）', () => {
    const v = agentChangeView([op({ field: 'extraPrompts', fieldLabel: '附加提示词', before: null, after: { common: 'x' } })])
    expect(v.changes).toHaveLength(1)
    expect(v.changes[0]?.before).toEqual([{ text: '（未设置）' }])
    expect(v.changes[0]?.after).toEqual([{ text: 'x' }])
    expect(v.unchanged).toEqual([])
  })
  it('密钥类字段不拆分、不高亮，只显示是否设置', () => {
    const v = agentChangeView([op({ field: 'token', fieldLabel: '密钥', before: '', after: 'sk-demo-value', secret: true })])
    expect(JSON.stringify(v)).not.toContain('sk-demo-value')
    expect(v.changes[0]?.after).toEqual([{ text: '（已设置）' }])
  })
  it('warn 的对象改动整体显示、不拆分，保留 warn 标记', () => {
    const v = agentChangeView([op({ before: { a: '1', b: '2' }, after: { a: 'x', b: 'y' }, warn: true })])
    expect(v.changes).toHaveLength(1)
    expect(v.changes[0]?.warn).toBe(true)
    expect(v.unchanged).toEqual([])
  })
})
