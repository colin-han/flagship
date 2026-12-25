import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventLog } from '../../src/main/store/eventLog'
import { describe, expect, it } from 'vitest'
import type { EventKind, FlagshipEvent } from '../../src/shared/types'
import { groupTimeline } from '../../src/renderer/timelineGroups'
import {
  actorsOf,
  categoryOf,
  EMPTY_FILTER,
  filterEvents,
  highlightParts,
  isFilterActive,
  itemIndexOfSeq,
  limitToInclude,
  loadLastSeen,
  PAGE_SIZE,
  saveLastSeen,
  searchEvents,
  stepHit,
  unreadSince,
  windowItems
} from '../../src/renderer/timelineView'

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

  it('会话列表按出现次数降序', () => {
    seq = 0
    const es = [ev('task_created', '', 'b'), ev('task_created', '', 'a'), ev('task_created', '', 'a'), ev('task_created', '', 'c')]
    expect(actorsOf(es)).toEqual(['a', 'b', 'c'])
  })
})

describe('timelineView 搜索（TK-212）', () => {
  it('不区分大小写、多词全部命中；只搜用户消息 / 汇报 / 任务 / 讨论 / 合并', () => {
    seq = 0
    const es = [
      ev('user_input', '请修复 Login 页面', 'user'),
      ev('message_to_user', '登录页面已修复，见 TK-12', 'flagship-worker-1'),
      ev('session_status', 'login 会话状态 busy', 'flagship'),
      ev('task_updated', '状态 todo → in_progress', 'flagship-worker-1', { ref: 'TK-12' }),
      ev('discussion_replied', '关于 login 的讨论', 'flagship-architect', { ref: 'D-3' })
    ]
    expect(searchEvents(es, 'login')).toEqual([1, 5])
    expect(searchEvents(es, '  LOGIN  页面 ')).toEqual([1])
    expect(searchEvents(es, 'tk-12')).toEqual([2, 4])
    expect(searchEvents(es, '')).toEqual([])
    expect(searchEvents(es, '不存在')).toEqual([])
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

describe('timelineView 分页窗口（TK-212）', () => {
  it('只渲染最后 limit 个条目', () => {
    seq = 0
    const items = groupTimeline(Array.from({ length: 10 }, (_, i) => ev('user_input', `m${i}`, 'user')))
    const w = windowItems(items, 4)
    expect(w.hiddenBefore).toBe(6)
    expect(w.visible.map((it) => (it.type === 'event' ? it.event.text : ''))).toEqual(['m6', 'm7', 'm8', 'm9'])
    expect(windowItems(items, 100).hiddenBefore).toBe(0)
  })

  it('定位事件所在条目（含折叠组）并算出需要的 limit', () => {
    seq = 0
    const es = [ev('user_input', 'u1', 'user'), ev('task_created', 't1'), ev('task_updated', 't2'), ev('user_input', 'u2', 'user')]
    const items = groupTimeline(es)
    expect(items.map((i) => i.type)).toEqual(['event', 'group', 'event'])
    expect(itemIndexOfSeq(items, 3)).toBe(1)
    expect(itemIndexOfSeq(items, 99)).toBe(-1)
    expect(limitToInclude(1000, 999, 200)).toBe(200)
    expect(limitToInclude(1000, 700, 200)).toBe(400)
    expect(limitToInclude(1000, 0, 200)).toBe(1000)
    expect(limitToInclude(1000, -1, 200)).toBe(200)
  })
})

describe('timelineView 未读（TK-212）', () => {
  it('上次看到之后别人发来的消息才算未读；首次打开不算', () => {
    seq = 0
    const es = [ev('user_input', 'a', 'user'), ev('message_to_user', 'b', 'w'), ev('user_input', 'c', 'user'), ev('task_updated', 'd', 'w')]
    expect(unreadSince(es, undefined)).toEqual({ count: 0 })
    expect(unreadSince(es, 1)).toEqual({ count: 2, firstSeq: 2 })
    expect(unreadSince(es, 2)).toEqual({ count: 1, firstSeq: 4 })
    expect(unreadSince(es, 4)).toEqual({ count: 0 })
  })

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
  it('搜索、过滤、分组与分页窗口都在 1 秒内完成，首屏条目数与总数无关', () => {
    const es = bigDataset(5000)
    const t0 = performance.now()
    const hits = searchEvents(es, '独一无二')
    const t1 = performance.now()
    const filtered = filterEvents(es, { actors: new Set(['flagship-worker-1']), categories: new Set(['task', 'merge']) })
    const items = groupTimeline([...es])
    const { visible } = windowItems(items, PAGE_SIZE)
    const idx = itemIndexOfSeq(items, hits[0])
    const limit = limitToInclude(items.length, idx, PAGE_SIZE)
    const t2 = performance.now()
    expect(hits).toEqual([4323])
    expect(filtered.length).toBe(1000)
    expect(visible.length).toBeLessThanOrEqual(PAGE_SIZE)
    expect(windowItems(items, limit).visible.some((it) => it.type === 'group' && it.events.some((e) => e.seq === 4323))).toBe(true)
    // 真实耗时约几毫秒到几十毫秒；上限给足余量，只防止退化成数量级更慢的实现
    expect(t1 - t0).toBeLessThan(1000)
    expect(t2 - t0).toBeLessThan(1000)
    // 首屏渲染量与事件总数无关：10000 条时可见条目同样不超过 PAGE_SIZE
    const big = groupTimeline(bigDataset(10000))
    expect(windowItems(big, PAGE_SIZE).visible.length).toBe(PAGE_SIZE)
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
