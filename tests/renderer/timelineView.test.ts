import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventLog } from '../../src/main/store/eventLog'
import { describe, expect, it } from 'vitest'
import type { EventKind, FlagshipEvent } from '../../src/shared/types'
import { groupTimeline } from '../helpers/groupTimeline'
import { categoryOf, criteriaOf, EMPTY_FILTER, filterEvents, highlightParts, isFilterActive, loadLastSeen, saveLastSeen, searchCriteria, stepHit } from '../../src/renderer/timelineView'

let seq = 0
function ev(kind: EventKind, text: string, actor = 'flagship-triage', extra: Partial<FlagshipEvent> = {}): FlagshipEvent {
  seq++
  return { seq, ts: new Date(Date.UTC(2026, 10, 20, 0, 0, seq)).toISOString(), kind, actor, text, ...extra }
}

function memStorage(): Storage {
  const m = new Map<string, string>()
  return {
    get length() {
      return m.size
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, v)
  }
}

/** 5000 条混合事件：用户消息、汇报、任务、讨论、合并、会话状态、告警交替出现。 */
function bigDataset(n = 5000): FlagshipEvent[] {
  seq = 0
  const kinds: Array<[EventKind, string]> = [
    ['user_input', 'user'],
    ['routed', 'flagship-triage'],
    ['task_created', 'flagship-architect'],
    ['task_updated', 'flagship-worker-1'],
    ['session_status', 'flagship'],
    ['message_to_user', 'flagship-worker-2'],
    ['merge_requested', 'flagship-worker-1'],
    ['merge_result', 'flagship-reviewer'],
    ['discussion_replied', 'flagship-architect'],
    ['error', 'flagship']
  ]
  const out: FlagshipEvent[] = []
  for (let i = 0; i < n; i++) {
    const [kind, actor] = kinds[i % kinds.length]
    out.push(ev(kind, `${kind} 第 ${i} 条 TK-${i % 300} 关于时间线搜索的说明${i === 4322 ? ' 独一无二的关键词' : ''}`, actor, { ref: `TK-${i % 300}` }))
  }
  return out
}

describe('timelineView 过滤（TK-212）', () => {
  it('事件类型分组', () => {
    expect(categoryOf('user_input')).toBe('user')
    expect(categoryOf('message_to_user')).toBe('report')
    expect(categoryOf('question_to_user')).toBe('report')
    expect(categoryOf('task_updated')).toBe('task')
    expect(categoryOf('discussion_status')).toBe('discussion')
    expect(categoryOf('merge_result')).toBe('merge')
    expect(categoryOf('session_status')).toBe('session')
    expect(categoryOf('error')).toBe('alert')
    expect(categoryOf('notice')).toBe('alert') // 本机看板 TK-28：降噪后的提示与告警同一过滤分组
    expect(categoryOf('release')).toBe('other')
  })

  it('按会话与类型过滤，可组合；未过滤时原样返回', () => {
    seq = 0
    const es = [ev('user_input', 'a', 'user'), ev('task_created', 'b', 'flagship-architect'), ev('task_updated', 'c', 'flagship-worker-1'), ev('message_to_user', 'd', 'flagship-worker-1')]
    expect(filterEvents(es, EMPTY_FILTER)).toBe(es)
    expect(isFilterActive(EMPTY_FILTER)).toBe(false)
    expect(filterEvents(es, { actors: new Set(['flagship-worker-1']), categories: new Set() }).map((e) => e.text)).toEqual(['c', 'd'])
    expect(filterEvents(es, { actors: new Set(), categories: new Set(['task']) }).map((e) => e.text)).toEqual(['b', 'c'])
    expect(filterEvents(es, { actors: new Set(['flagship-worker-1']), categories: new Set(['task']) }).map((e) => e.text)).toEqual(['c'])
  })

  it('只看某个对象：属于它的才留下', () => {
    seq = 0
    const es = [{ ...ev('user_input', 'a', 'user'), objects: [{ object: 'D-1', role: 'mention' }] }, ev('user_input', 'b', 'user')]
    const f = { ...EMPTY_FILTER, object: 'D-1' }
    expect(isFilterActive(f)).toBe(true)
    expect(filterEvents(es, f).map((e) => e.text)).toEqual(['a'])
  })

  it('读取条件：没归类的类型都算「其他」，要用排除法', () => {
    expect(criteriaOf(EMPTY_FILTER)).toEqual({})
    expect(criteriaOf({ actors: new Set(['b', 'a']), categories: new Set(['merge']), object: 'TK-1' })).toEqual({ actors: ['a', 'b'], kinds: ['merge_requested', 'merge_result', 'full_test', 'stress_check'], object: 'TK-1' })
    const other = criteriaOf({ actors: new Set(), categories: new Set(['other']) })
    expect(other.kinds).toEqual([])
    expect(other.exceptKinds).toContain('user_input')
    expect(other.exceptKinds).not.toContain('release')
  })

})

describe('timelineView 搜索（TK-212）', () => {
  it('只搜用户消息 / 汇报 / 任务 / 讨论 / 合并，并沿用当前的过滤', () => {
    const all = searchCriteria(EMPTY_FILTER)
    expect(all?.kinds).toEqual(expect.arrayContaining(['user_input', 'message_to_user', 'task_updated', 'discussion_replied', 'merge_result']))
    expect(all?.kinds).not.toContain('session_status')
    expect(searchCriteria({ actors: new Set(['a']), categories: new Set(['task', 'session']), object: 'D-1' })).toMatchObject({ actors: ['a'], object: 'D-1', kinds: expect.not.arrayContaining(['user_input', 'agent_message']) as string[] })
    expect(searchCriteria({ actors: new Set(), categories: new Set(['session']) })).toBeUndefined()
  })

  it('命中跳转循环前进 / 后退', () => {
    expect(stepHit([], -1, 1)).toBe(-1)
    expect(stepHit([5, 8, 9], -1, 1)).toBe(0)
    expect(stepHit([5, 8, 9], -1, -1)).toBe(2)
    expect(stepHit([5, 8, 9], 2, 1)).toBe(0)
    expect(stepHit([5, 8, 9], 0, -1)).toBe(2)
  })

  it('高亮切分', () => {
    expect(highlightParts('Hello World hello', 'hello')).toEqual([
      { text: 'Hello', hit: true },
      { text: ' World ', hit: false },
      { text: 'hello', hit: true }
    ])
    expect(highlightParts('abc', '')).toEqual([{ text: 'abc', hit: false }])
    expect(highlightParts('修复登录页', '登录 页')).toEqual([
      { text: '修复', hit: false },
      { text: '登录页', hit: true }
    ])
  })
})

describe('timelineView 未读（TK-212）', () => {
  it('按项目记住位置，只前进不后退；存储不可用时不报错', () => {
    const st = memStorage()
    expect(loadLastSeen(st, 'p')).toBeUndefined()
    saveLastSeen(st, 'p', 10)
    saveLastSeen(st, 'p', 5)
    expect(loadLastSeen(st, 'p')).toBe(10)
    expect(loadLastSeen(st, 'q')).toBeUndefined()
    const broken = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      }
    }
    expect(loadLastSeen(broken, 'p')).toBeUndefined()
    expect(() => saveLastSeen(broken, 'p', 1)).not.toThrow()
  })
})

describe('timelineView 5000 条事件的性能（TK-212 验收）', () => {
  it('过滤与分组都在 1 秒内完成', () => {
    const es = bigDataset(5000)
    const t0 = performance.now()
    const filtered = filterEvents(es, { actors: new Set(['flagship-worker-1']), categories: new Set(['task', 'merge']) })
    const items = groupTimeline(es)
    expect(filtered.length).toBe(1000)
    expect(items.length).toBeGreaterThan(1000)
    // 真实耗时约几毫秒到几十毫秒；上限给足余量，只防止退化成数量级更慢的实现
    expect(performance.now() - t0).toBeLessThan(1000)
  })
})

describe('已移除功能留下的旧事件', () => {
  it('类型已删除的 remote_command 事件仍作为普通事件显示：归入「其他」，过滤与分页照常', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'legacy-event-'))
    try {
      await writeFile(join(dir, 'events.jsonl'), `${JSON.stringify({ seq: 1, ts: '2026-01-01T00:00:00.000Z', actor: 'user', kind: 'remote_command', text: '旧版本记录的指令' })}\n`)
      const events = await new EventLog(dir).list()
      expect(events.map((e) => e.text)).toEqual(['旧版本记录的指令'])
      expect(categoryOf(events[0]!.kind)).toBe('other')
      expect(filterEvents(events, { actors: new Set(), categories: new Set(['other']) })).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
