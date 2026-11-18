import { describe, expect, it } from 'vitest'
import type { Scheduler, SessionRuntime } from '@shared/types'
import type { WatcherView } from '@shared/watcher'
import { applyMention, filterCandidates, mentionTrigger, toCandidates, type MentionCandidate } from '../../src/renderer/mentionLogic'

const c = (role: string): MentionCandidate => ({ kind: 'session', role, name: `p-${role}`, status: 'idle' })

describe('mentionTrigger', () => {
  it('行首与空白后的 @ 触发，并带出查询串', () => {
    expect(mentionTrigger('@', 1)).toEqual({ start: 0, query: '' })
    expect(mentionTrigger('请 @wor', 6)).toEqual({ start: 2, query: 'wor' })
    expect(mentionTrigger('a\n@arch', 8)).toEqual({ start: 2, query: 'arch' })
  })
  it('邮箱样式 a@b 不触发', () => {
    expect(mentionTrigger('a@b', 3)).toBeNull()
  })
  it('光标不在 @查询 内、或已输入空格后不触发', () => {
    expect(mentionTrigger('@worker-1 hi', 12)).toBeNull()
    expect(mentionTrigger('hello', 5)).toBeNull()
  })
  it('只看光标之前的文本', () => {
    expect(mentionTrigger('@wor ker', 4)).toEqual({ start: 0, query: 'wor' })
  })
})

describe('filterCandidates', () => {
  const all = [c('triage'), c('architect'), c('worker-1'), c('reviewer'), c('worker-2')]
  it('空查询：worker 组在前、infra 组在后，组内保持原顺序', () => {
    expect(filterCandidates(all, '').map((x) => x.role)).toEqual(['architect', 'worker-1', 'worker-2', 'triage', 'reviewer'])
  })
  it('同组内前缀匹配先于子串匹配；infra 始终在 worker 之后', () => {
    expect(filterCandidates([c('my-w'), c('wx'), c('reviewer')], 'w').map((x) => x.role)).toEqual(['wx', 'my-w', 'reviewer'])
    expect(filterCandidates(all, 'r').map((x) => x.role)).toEqual(['architect', 'worker-1', 'worker-2', 'reviewer', 'triage'])
  })
  it('无匹配返回空', () => {
    expect(filterCandidates(all, 'zzz')).toEqual([])
  })
})

describe('applyMention', () => {
  it('替换 @查询 为 @角色名 加空格，光标落在其后', () => {
    const t = mentionTrigger('请 @wor 帮忙', 6)
    if (!t) throw new Error('应触发')
    expect(applyMention('请 @wor 帮忙', 6, t, 'worker-2')).toEqual({ text: '请 @worker-2  帮忙', caret: 12 })
  })
})

describe('toCandidates 三组（TK-149）', () => {
  const sess = (role: string): SessionRuntime => ({ role, name: `p-${role}`, status: 'idle' }) as SessionRuntime
  const watcher = (name: string, archived = false): WatcherView => ({ name, sessionName: `p-${name}`, config: { archived } }) as unknown as WatcherView
  const sched = (id: string, name: string, archived = false): Scheduler => ({ id, name, archived }) as Scheduler

  it('会话组不含 watcher 的会话；Watcher / Scheduler 组列名字，已归档的不列', () => {
    const list = toCandidates([sess('architect'), sess('hw'), sess('worker-1')], {}, [watcher('hw'), watcher('old', true)], [sched('S-1', 'daily'), sched('S-2', 'gone', true)])
    expect(list.map((x) => `${x.kind}:${x.role}`)).toEqual(['session:architect', 'session:worker-1', 'watcher:hw', 'scheduler:daily'])
  })
  it('过滤后仍按 会话 → Watcher → Scheduler 排序', () => {
    const list = toCandidates([sess('daily-x'), sess('hw')], {}, [watcher('hw')], [sched('S-1', 'daily')])
    expect(filterCandidates(list, 'd').map((x) => `${x.kind}:${x.role}`)).toEqual(['session:daily-x', 'scheduler:daily'])
  })
})
