import { describe, expect, it } from 'vitest'
import type { EventKind, FlagshipEvent } from '@shared/types'
import { adjustSuffix, buildRouting, parseRoute, shortTarget } from '../../src/renderer/routing'
import { groupTimeline } from '../../src/renderer/timelineGroups'

let seq = 0
const ev = (kind: EventKind, text: string, extra: Partial<FlagshipEvent> = {}): FlagshipEvent => ({
  seq: ++seq,
  ts: '2026-02-01T12:00:00Z',
  actor: 'a',
  kind,
  text,
  ...extra
})
const reset = (): void => {
  seq = 0
}

describe('parseRoute', () => {
  it('解析 → 目标: 摘要，格式不符时整段当摘要', () => {
    expect(parseRoute(ev('routed', '→ p-architect: 需求讨论'))).toMatchObject({ target: 'p-architect', summary: '需求讨论' })
    expect(parseRoute(ev('routed', '随便写的'))).toMatchObject({ target: '', summary: '随便写的' })
  })
})

describe('buildRouting', () => {
  it('带 inputSeq 的 routed 归属对应输入，多次转发保留多个，并从时间线隐藏', () => {
    reset()
    const events = [
      ev('user_input', 'a'),
      ev('user_input', 'b'),
      ev('routed', '→ p-architect: A', { inputSeq: 1 }),
      ev('routed', '→ p-reviewer: A2', { inputSeq: 1 }),
      ev('routed', '→ p-task-manager: B', { inputSeq: 2 })
    ]
    const r = buildRouting(events)
    expect(r.routes.get(1)?.map((x) => x.target)).toEqual(['p-architect', 'p-reviewer'])
    expect(r.routes.get(2)?.map((x) => x.target)).toEqual(['p-task-manager'])
    expect([...r.hidden].sort()).toEqual([3, 4, 5])
    expect(r.pending.size).toBe(0)
  })

  it('旧事件（无 inputSeq、无 ref）：之后第一条 routed 归属前一条 user_input，后续的保持可见', () => {
    reset()
    const events = [ev('user_input', 'old'), ev('routed', '→ p-architect: x'), ev('routed', '→ p-worker-1: y')]
    const r = buildRouting(events)
    expect(r.routes.get(1)?.map((x) => x.target)).toEqual(['p-architect'])
    expect(r.hidden.has(2)).toBe(true)
    expect(r.hidden.has(3)).toBe(false)
  })

  it('带 ref 的 routed（讨论回复转发）不关联输入，留在时间线里', () => {
    reset()
    const events = [ev('user_input', 'a'), ev('routed', '→ p-architect: D-2 回复', { ref: 'D-2' })]
    const r = buildRouting(events)
    expect(r.routes.size).toBe(0)
    expect(r.hidden.size).toBe(0)
  })

  it('inputSeq 指向不存在的输入时不隐藏（避免事件丢失）', () => {
    reset()
    const r = buildRouting([ev('routed', '→ p-a: x', { inputSeq: 99 })])
    expect(r.hidden.size).toBe(0)
  })

  it('分诊中：尚无转发记录、且之后没有任何 routed 事件的输入；历史遗留的未转发输入不算', () => {
    reset()
    const history = [ev('user_input', '很久以前没被转发'), ev('user_input', 'b'), ev('routed', '→ p-a: x', { inputSeq: 2 }), ev('user_input', '刚发的')]
    const r = buildRouting(history)
    expect([...r.pending]).toEqual([4])
    expect(r.routes.has(1)).toBe(false)
  })
})

describe('分组中排除已关联的 routed', () => {
  it('已关联的 routed 不进入折叠分组；未关联的仍在分组里', () => {
    reset()
    const events = [
      ev('user_input', 'a'),
      ev('routed', '→ p-architect: A', { inputSeq: 1 }),
      ev('task_created', '创建任务：x', { ref: 'TK-1' }),
      ev('routed', '→ p-architect: D-1', { ref: 'D-1' })
    ]
    const routing = buildRouting(events)
    const items = groupTimeline(events.filter((e) => !routing.hidden.has(e.seq)))
    const group = items.find((i) => i.type === 'group')
    expect(group?.type === 'group' && group.events.map((e) => e.kind)).toEqual(['task_created', 'routed'])
    // 若转发事件夹在两条展开消息之间且全部被隐藏，则不会产生空分组
    reset()
    const only = [ev('user_input', 'a'), ev('routed', '→ p-a: x', { inputSeq: 1 }), ev('post_to_user', 'hi')]
    const r2 = buildRouting(only)
    expect(groupTimeline(only.filter((e) => !r2.hidden.has(e.seq))).map((i) => i.type)).toEqual(['event', 'event'])
  })
})

describe('shortTarget', () => {
  it('去掉项目前缀（含 dev 前缀）；无前缀或空 slug 原样返回', () => {
    expect(shortTarget('flagship-architect', 'flagship')).toBe('architect')
    expect(shortTarget('flagship-dev-task-manager', 'flagship')).toBe('task-manager')
    expect(shortTarget('other-architect', 'flagship')).toBe('other-architect')
    expect(shortTarget('flagship-architect', null)).toBe('flagship-architect')
    expect(shortTarget('flagship-', 'flagship')).toBe('flagship-')
  })
})

describe('adjustSuffix（TK-149）', () => {
  it('architect 角标后追加被调整的 watcher / scheduler 名；没有则为空', () => {
    expect(adjustSuffix([{ name: 'health-watcher' }, { name: 'daily' }])).toBe('（调整 health-watcher、daily）')
    expect(adjustSuffix([])).toBe('')
    expect(adjustSuffix(undefined)).toBe('')
  })
})
