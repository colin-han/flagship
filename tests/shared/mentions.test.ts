import { describe, expect, it } from 'vitest'
import { parseMentions, parseMentionTargets } from '../../src/shared/mentions'

const names = { architect: 'p-architect', 'worker-1': 'p-worker-1', 'worker-2': 'p-worker-2' }

describe('parseMentions', () => {
  it('解析行首与空白后的 @，按出现顺序返回会话名', () => {
    expect(parseMentions('@worker-2 调一下按钮颜色，再让 @architect 看看', names)).toEqual(['p-worker-2', 'p-architect'])
  })
  it('不存在的角色忽略，重复去重', () => {
    expect(parseMentions('@nobody @worker-1 @worker-1 hi', names)).toEqual(['p-worker-1'])
  })
  it('邮箱样式不算指名', () => {
    expect(parseMentions('发给 a@architect.com', names)).toEqual([])
  })
  it('角色名后的标点不影响；原型属性名不会误中', () => {
    expect(parseMentions('@worker-1, 你好 @constructor @toString', names)).toEqual(['p-worker-1'])
  })
  it('没有 @ 时为空', () => {
    expect(parseMentions('普通消息', names)).toEqual([])
  })
})

describe('parseMentionTargets（TK-149）', () => {
  const sn = { ...names, 'health-monitor': 'p-health-monitor' }
  const ctx = { monitors: ['health-monitor'], schedulers: ['daily-merge'], architect: 'p-architect' }

  it('区分会话 / monitor / scheduler 三类：Monitor 的会话不收消息，architect 自动加入', () => {
    expect(parseMentionTargets('@health-monitor 把阈值调高', sn, ctx)).toEqual({
      recipients: ['p-architect'],
      configTargets: [{ kind: 'monitor', name: 'health-monitor' }]
    })
    expect(parseMentionTargets('@daily-merge 改成 10 点', sn, ctx)).toEqual({
      recipients: ['p-architect'],
      configTargets: [{ kind: 'scheduler', name: 'daily-merge' }]
    })
  })
  it('同时 @ 了别的会话：照常一起发，architect 不重复', () => {
    const r = parseMentionTargets('@worker-1 看下 @health-monitor 和 @architect', sn, ctx)
    expect(r.recipients).toEqual(['p-worker-1', 'p-architect'])
    expect(r.configTargets).toEqual([{ kind: 'monitor', name: 'health-monitor' }])
  })
  it('配置对象去重；没有 architect 时只返回配置对象；未知名字忽略', () => {
    const r = parseMentionTargets('@daily-merge @daily-merge @nobody', sn, { schedulers: ['daily-merge'] })
    expect(r).toEqual({ recipients: [], configTargets: [{ kind: 'scheduler', name: 'daily-merge' }] })
  })
  it('没有额外上下文时 Monitor 名仍当普通会话（兼容 parseMentions）', () => {
    expect(parseMentions('@health-monitor', sn)).toEqual(['p-health-monitor'])
  })
})

describe('大小写不敏感（TK-230）', () => {
  it('@Architect / @WORKER-1 也能解析到收件会话', () => {
    expect(parseMentions('请 @Architect 和 @WORKER-1 看看', names)).toEqual(['p-architect', 'p-worker-1'])
  })
  it('@ monitor / scheduler 名同样忽略大小写', () => {
    const r = parseMentionTargets('@Health-Monitor 调频率 @Nightly 也改', names, { monitors: ['health-monitor'], schedulers: ['nightly'], architect: 'p-architect' })
    expect(r.configTargets).toEqual([{ kind: 'monitor', name: 'health-monitor' }, { kind: 'scheduler', name: 'nightly' }])
    expect(r.recipients).toEqual(['p-architect'])
  })
})
