import { describe, expect, it } from 'vitest'
import type { EventKind, FlagshipEvent } from '@shared/types'
import { groupTimeline } from '../helpers/groupTimeline'
import { classifyEvents, errorLabel, foldedNotices, isRecoveredNotice, mergeNoticeRepeats, repeatLabel, summarizeGroup } from '../../src/renderer/timelineGroups'

let seq = 0
const ev = (
  kind: EventKind,
  text: string = kind,
  ref?: string,
  ts = `2026-02-01T12:${String(seq).padStart(2, '0')}:00Z`,
  extra: Partial<FlagshipEvent> = {}
): FlagshipEvent => ({
  seq: ++seq,
  ts,
  actor: 'a',
  kind,
  ref,
  text,
  ...extra
})
const reset = (): void => {
  seq = 0
}

describe('groupTimeline', () => {
  it('user_input 与 post_to_user 独立成项，其间的其他事件合成一组', () => {
    reset()
    const events = [ev('user_input'), ev('routed'), ev('task_created'), ev('post_to_user'), ev('session_status')]
    const items = groupTimeline(events)
    expect(items.map((i) => i.type)).toEqual(['event', 'group', 'event', 'group'])
    const g = items[1]
    expect(g.type === 'group' && g.events.map((e) => e.kind)).toEqual(['routed', 'task_created'])
    expect(g.type === 'group' && g.key).toBe(2)
  })

  it('message_to_user 与旧的 post_to_user 一样默认展开；question_to_user 也默认展开', () => {
    reset()
    const items = groupTimeline([
      ev('user_input'),
      ev('task_created'),
      ev('message_to_user'),
      ev('discussion_created'),
      ev('question_to_user'),
      ev('post_to_user'),
      ev('merge_result')
    ])
    expect(items.map((i) => (i.type === 'event' ? i.event.kind : 'group'))).toEqual([
      'user_input',
      'group',
      'message_to_user',
      'group',
      'question_to_user',
      'post_to_user',
      'group'
    ])
  })

  it('开头与结尾的非展开事件各自成组', () => {
    reset()
    const items = groupTimeline([ev('session_started'), ev('error'), ev('user_input'), ev('merge_result')])
    expect(items.map((i) => i.type)).toEqual(['group', 'event', 'group'])
  })

  it('连续两条展开消息之间没有分组；只有展开消息时全是独立项', () => {
    reset()
    const items = groupTimeline([ev('user_input'), ev('post_to_user'), ev('post_to_user')])
    expect(items.map((i) => i.type)).toEqual(['event', 'event', 'event'])
  })

  it('空输入返回空；新事件追加进末尾分组时组键（首个 seq）不变', () => {
    reset()
    expect(groupTimeline([])).toEqual([])
    const base = [ev('user_input'), ev('task_created')]
    const before = groupTimeline(base)
    const after = groupTimeline([...base, ev('task_updated')])
    const key = (items: ReturnType<typeof groupTimeline>): number | undefined => items.find((i) => i.type === 'group')?.key
    expect(key(before)).toBe(key(after))
  })
})

describe('summarizeGroup', () => {
  it('任务取最后的状态，推断不到时只列任务号', () => {
    reset()
    const s = summarizeGroup([
      ev('task_created', '创建任务：A', 'TK-4'),
      ev('task_updated', '认领任务 TK-4（分支 task/x）', 'TK-4'),
      ev('task_updated', '更新任务 TK-4：状态 claimed → in_progress，追加进展', 'TK-4'),
      ev('merge_requested', '请求合并 TK-4（分支 x）', 'TK-4'),
      ev('merge_result', '已合并 TK-4', 'TK-4'),
      ev('task_updated', '更新任务 TK-5：追加进展', 'TK-5'),
      ev('merge_requested', '请求合并 TK-6', 'TK-6')
    ])
    expect(s.segments).toContain('任务 TK-4 → 已合并、TK-5、TK-6 → 待合并')
    expect(s.segments).toContain('合并 1 成功')
    expect(s.count).toBe(7)
    expect(s.alert).toBe(false)
  })

  it('讨论：新建、回复次数与状态变化', () => {
    reset()
    const s = summarizeGroup([
      ev('discussion_replied', '回复讨论 D-1', 'D-1'),
      ev('discussion_replied', '回复讨论 D-1', 'D-1'),
      ev('discussion_status', '讨论 D-1 状态变为 settled', 'D-1'),
      ev('discussion_created', '创建讨论：x', 'D-2')
    ])
    expect(s.segments).toEqual(['讨论 D-1 回复 ×2 → settled、D-2 新建'])
  })

  it('合并打回不再带警示（中性），错误才带；打回仍如实计数', () => {
    reset()
    const s = summarizeGroup([
      ev('merge_result', '已合并 TK-1', 'TK-1'),
      ev('merge_result', '合并 TK-2 被驳回，冲突文件：a.ts', 'TK-2'),
      ev('error'),
      ev('session_env_mismatch')
    ])
    expect(s.alert).toBe(true)
    expect(s.segments).toContain('合并 1 成功 / 1 打回')
    expect(s.segments).toContain('任务 TK-1 → 已合并、TK-2 → 已打回')
    expect(s.segments).toContain('✖ 错误 2（error、环境自检不一致）')
    expect(s.segments.some((x) => x.includes('⚠'))).toBe(false)
    expect(s.severity).toBe('error')
  })

  it('仅含普通打回（无 error）不算警示；连续打回 3 次才算；普通事件不算', () => {
    reset()
    expect(summarizeGroup([ev('merge_result', '合并 TK-2 被驳回，冲突文件：无', 'TK-2')]).alert).toBe(false)
    reset()
    const three = [1, 2, 3].map(() => ev('merge_result', '合并 TK-2 被驳回，冲突文件：无', 'TK-2'))
    expect(summarizeGroup(three).alert).toBe(true)
    expect(summarizeGroup([ev('routed'), ev('session_status')]).alert).toBe(false)
  })

  it('转发与会话计数；时间范围取首尾事件；任务过多时截断', () => {
    reset()
    const events = [ev('routed', 'r', undefined, '2026-02-01T10:00:00Z'), ev('session_started'), ev('session_status', 's', undefined, '2026-02-01T10:30:00Z')]
    const s = summarizeGroup(events)
    expect(s.segments).toEqual(['转发 ×1', '会话 ×2'])
    expect([s.from, s.to]).toEqual(['2026-02-01T10:00:00Z', '2026-02-01T10:30:00Z'])
    const many = Array.from({ length: 6 }, (_, i) => ev('task_created', 't', `TK-${i + 1}`))
    expect(summarizeGroup(many).segments[0]).toBe('任务 TK-1 → 待派单、TK-2 → 待派单、TK-3 → 待派单、TK-4 → 待派单 等 6 项')
  })
})

// ---- TK-45：用真实复现里的事件序列做夹具 ----
const real = (kind: EventKind, text: string, extra: Partial<FlagshipEvent> = {}): FlagshipEvent => ev(kind, text, extra.ref, undefined, extra)

describe('TK-45 告警分级与口径一致', () => {
  const groupsOf = (events: FlagshipEvent[]) => groupTimeline(events).flatMap((i) => (i.type === 'group' ? [i] : []))

  it('停止一个已不存在的会话（No job matching）是无害的，不再让分组变色', () => {
    reset()
    const events = [
      ev('user_input'),
      ...[294, 295, 296, 297, 298, 299, 300].map((n) => real('error', `停止会话 flagship-worker-${n} 失败：停止会话 flagship-worker-${n} 失败（退出码 1）：No job matching 'x'`, { ref: `flagship-worker-${n}` })),
      ev('user_input')
    ]
    const [g] = groupsOf(events)
    expect(g.summary.alert).toBe(false)
    expect(g.summary.severity).toBeUndefined()
    expect(g.summary.segments.join(' ')).not.toContain('错误')
    expect(classifyEvents(events).size).toBe(0)
  })

  it('合并打回：普通打回不告警；之后（哪怕在别的分组里）已合并 → 不告警；同一任务连续打回 3 次且未合并 → 橙色 warn 并写明任务号', () => {
    reset()
    const resolved = [
      ev('user_input'),
      real('merge_result', '合并 TK-40 被驳回，冲突文件：src/a.ts', { ref: 'TK-40' }),
      ev('message_to_user'), // 分组被切开：已合并发生在后面的另一个组
      real('merge_result', '已合并 TK-40', { ref: 'TK-40' })
    ]
    const g1 = groupsOf(resolved)[0]
    expect(g1.summary.alert).toBe(false)
    expect(g1.summary.segments).toContain('合并 1 打回') // 计数仍如实显示，只是不再当作告警

    reset()
    const once = [ev('user_input'), real('merge_result', '合并 TK-37 被驳回，冲突文件：styles.css', { ref: 'TK-37' }), ev('message_to_user')]
    expect(groupsOf(once)[0].summary.severity).toBeUndefined()
    expect(groupsOf(once)[0].summary.alert).toBe(false)

    reset()
    const reject = (): FlagshipEvent => real('merge_result', '合并 TK-37 被驳回，冲突文件：styles.css', { ref: 'TK-37' })
    const thrice = [ev('user_input'), reject(), reject(), reject(), ev('message_to_user')]
    const [g] = groupsOf(thrice)
    expect(g.summary.severity).toBe('warn')
    expect(g.summary.segments).toContain('⚠ 连续打回 1（TK-37）')

    // 第 3 次打回之后又合并成功：问题已解决，不告警；合并后再被打回重新计数
    reset()
    const healed = [ev('user_input'), reject(), reject(), reject(), real('merge_result', '已合并 TK-37', { ref: 'TK-37' }), reject(), ev('message_to_user')]
    expect(groupsOf(healed)[0].summary.alert).toBe(false)
  })

  it('用户输入未送达：之后有 routed（重发成功）→ 不告警；仍未转发 → warn 并写明输入编号', () => {
    reset()
    const lost = [
      ev('user_input'), // seq 1
      ev('message_to_user'),
      real('error', '用户输入 #1 超过 2 分钟没有被转发', { inputSeq: 1 }),
      ev('user_input')
    ]
    const g = groupsOf(lost)[0] // [user_input, message_to_user, error, user_input]：分组只有中间那条 error
    expect(g.summary.severity).toBe('warn')
    expect(g.summary.segments).toContain('⚠ 未送达 1（#1）')

    reset()
    const fixed = [...lost.slice(0, 3), real('input_resent', '重新发送', { inputSeq: 1 }), real('routed', '→ p-architect: x', { inputSeq: 1 })]
    expect(groupsOf(fixed).every((x) => !x.summary.alert)).toBe(true)
  })

  it('真正的错误：红色 error，摘要写明来源类别；与 warn 同组时以 error 为准', () => {
    reset()
    const events = [
      ev('user_input'),
      real('error', '会话 p-worker-1 启动失败：boom', { ref: 'p-worker-1' }),
      real('error', '会话 p-worker-2 启动失败：boom', { ref: 'p-worker-2' }),
      real('session_env_mismatch', 'ANTHROPIC_API_KEY 应为空', { ref: 'p-worker-1' }),
      real('merge_result', '合并 TK-9 被驳回，冲突文件：无', { ref: 'TK-9' }),
      ev('message_to_user')
    ]
    const [g] = groupsOf(events)
    expect(g.summary.severity).toBe('error')
    expect(g.summary.segments).toContain('✖ 错误 3（会话启动失败、环境自检不一致）')
    expect(g.summary.segments.some((x) => x.includes('⚠'))).toBe(false) // 普通打回不再带警示
  })

  it('一致性：每个变色的分组，展开后都有同级别的行；没变色的分组里没有任何带级别的行', () => {
    reset()
    const events = [
      ev('user_input'),
      real('error', '停止会话 x 失败：No job matching', { ref: 'x' }),
      ev('message_to_user'),
      real('merge_result', '合并 TK-1 被驳回，冲突文件：a', { ref: 'TK-1' }),
      real('merge_result', '已合并 TK-1', { ref: 'TK-1' }),
      real('merge_result', '合并 TK-2 被驳回，冲突文件：a', { ref: 'TK-2' }),
      ev('message_to_user'),
      real('merge_result', '合并 TK-5 被驳回，冲突文件：a', { ref: 'TK-5' }),
      real('merge_result', '合并 TK-5 被驳回，冲突文件：a', { ref: 'TK-5' }),
      real('merge_result', '合并 TK-5 被驳回，冲突文件：a', { ref: 'TK-5' }),
      ev('message_to_user'),
      real('error', '安装失败：脚本退出码 2'),
      ev('user_input')
    ]
    for (const g of groupsOf(events)) {
      const levels = g.events.flatMap((e) => (g.levels.get(e.seq) ? [g.levels.get(e.seq)?.level] : []))
      if (g.summary.severity) {
        expect(levels.length).toBeGreaterThan(0)
        expect(levels.includes('error') ? 'error' : 'warn').toBe(g.summary.severity)
      } else {
        expect(levels).toEqual([])
      }
    }
  })

  it('errorLabel：常见错误的来源分类', () => {
    const l = (text: string, kind: EventKind = 'error'): string => errorLabel(ev(kind, text))
    expect(l('会话 x 启动失败：boom')).toBe('会话启动失败')
    expect(l('停止会话 x 失败：boom')).toBe('停止会话失败')
    expect(l('向 x 注入消息失败（已保留在队列中，稍后重试）：e')).toBe('消息注入失败')
    expect(l('对账失败，无法读取会话列表：e')).toBe('会话对账失败')
    expect(l('轮询会话状态失败：e')).toBe('轮询会话状态失败')
    expect(l('巡检：意外离线：会话已离线')).toBe('意外离线')
    expect(l('x', 'session_env_mismatch')).toBe('环境自检不一致')
    expect(l('一个很长很长很长很长很长很长的未知错误文本')).toBe('一个很长很长很长很长很长很长的未…')
  })
})

describe('重复通知折叠（TK-139）', () => {
  const notice = (min: number, text: string, actor = 'tm'): FlagshipEvent => ev('message_to_user', text, undefined, `2026-02-01T12:${String(min).padStart(2, '0')}:00Z`, { actor })

  it('同一 actor、10 分钟内标题相同：只展开最新一条，前面的并入折叠组', () => {
    reset()
    const events = [notice(0, '## 调度结果\n本次不派单'), notice(3, '## 调度结果\n仍不派单'), notice(6, '## 调度结果\n派给 w1')]
    expect([...foldedNotices(events)]).toEqual([1, 2])
    const items = groupTimeline(events)
    expect(items.map((i) => i.type)).toEqual(['group', 'event'])
    const g = items[0]
    if (g.type !== 'group') throw new Error('应为 group')
    expect(g.events).toHaveLength(2)
    expect(g.summary.segments).toContain('重复通知 ×2（已折叠）')
    expect(items[1]).toMatchObject({ type: 'event', event: { seq: 3 } })
  })

  it('超过 10 分钟、标题不同、没有 markdown 标题或 actor 不同的都不折叠', () => {
    reset()
    expect(foldedNotices([notice(0, '## 调度结果\na'), notice(11, '## 调度结果\nb')]).size).toBe(0)
    reset()
    expect(foldedNotices([notice(0, '## 调度结果\na'), notice(2, '## 走查结果\nb')]).size).toBe(0)
    reset()
    expect(foldedNotices([notice(0, '普通消息'), notice(2, '普通消息')]).size).toBe(0)
    reset()
    expect(foldedNotices([notice(0, '## 调度结果\na', 'tm'), notice(2, '## 调度结果\nb', 'other')]).size).toBe(0)
  })
})

describe('groupTimeline pinned（TK-144）', () => {
  it('pinned 命中的事件独立展开，不被折叠组吞掉', () => {
    const mk = (seq: number, kind: FlagshipEvent['kind']): FlagshipEvent => ({ seq, ts: '2026-01-01T00:00:00Z', actor: 'a', kind, text: 't' })
    const evs = [mk(1, 'task_created'), mk(2, 'monitor_created'), mk(3, 'task_created')]
    expect(groupTimeline(evs).map((i) => i.type)).toEqual(['group'])
    expect(groupTimeline(evs, (e) => e.seq === 2).map((i) => i.type)).toEqual(['group', 'event', 'group'])
  })
})

describe('派单事件按普通事件折叠显示（D-32 / TK-204）', () => {
  it('“TK-n → worker-2（标准档，刚好够格）”不展开、不高亮：与相邻普通事件合成一个折叠组，没有告警级别', () => {
    reset()
    const dispatch = ev('task_updated', '派单 TK-9 → worker-2（标准档，刚好够格）', 'TK-9')
    const events = [ev('user_input'), ev('task_created', '创建任务', 'TK-9'), dispatch, ev('post_to_user')]
    const items = groupTimeline(events)
    expect(items.map((i) => i.type)).toEqual(['event', 'group', 'event'])
    const group = items[1]
    expect(group.type === 'group' && group.events.map((e) => e.seq)).toContain(dispatch.seq)
    expect(group.type === 'group' && group.summary.alert).toBe(false)
    expect(classifyEvents(events).has(dispatch.seq)).toBe(false)
  })
})

describe('任务停摆告警（TK-308）', () => {
  it('task_stall_escalated 是 warn：摘要标出任务号；task_nudged 只是普通任务事件', () => {
    reset()
    const events = [ev('task_nudged', 'TK-1 已催办', 'TK-1'), ev('task_stall_escalated', 'TK-1 停摆', 'TK-1')]
    const levels = classifyEvents(events)
    expect(levels.get(1)).toBeUndefined()
    expect(levels.get(2)).toMatchObject({ level: 'warn', category: 'task_stalled', detail: 'TK-1' })
    const s = summarizeGroup(events, levels)
    expect(s.severity).toBe('warn')
    expect(s.segments.join(' ')).toContain('任务停摆 1（TK-1）')
  })
})

describe('TK-28 主时间线降噪（二）：notice 显示与合并', () => {
  it('notice（warn / info）不变色、不进告警计数，摘要只加「提示 ×N」', () => {
    reset()
    const events = [
      ev('notice', '巡检：命令长时间运行：demo 下的命令已运行 30 分钟', undefined, undefined, { level: 'warn', issueKey: 'p:longcmd', trackedBy: ['TK-5'] }),
      ev('notice', '自动拉起失败（第 1/3 次）：超时', undefined, undefined, { level: 'info', issueKey: 'auto-recover' })
    ]
    const levels = classifyEvents(events)
    expect(levels.size).toBe(0)
    const s = summarizeGroup(events, levels)
    expect(s.alert).toBe(false)
    expect(s.severity).toBeUndefined()
    expect(s.segments.join(' ')).toContain('提示 ×2')
    expect(s.segments.join(' ')).not.toContain('✖')
  })

  it('带 trackedBy 的 notice 也不变色（弱标记在行上显示，由组件处理）', () => {
    reset()
    const levels = classifyEvents([ev('notice', '问题 A（已由 TK-5 跟踪）', undefined, undefined, { level: 'warn', issueKey: 'a', trackedBy: ['TK-5'] })])
    expect(levels.size).toBe(0)
  })

  it('error（含带 issueKey 的新事件）仍是 error；旧的无分级 error 保持红色', () => {
    reset()
    const events = [
      ev('error', '旧错误：读取会话记录失败'),
      ev('error', '自检不一致', undefined, undefined, { issueKey: 'env-mismatch' })
    ]
    const levels = classifyEvents(events)
    expect(levels.get(1)?.level).toBe('error')
    expect(levels.get(2)?.level).toBe('error')
  })

  it('已恢复：同一 issueKey 之后出现恢复标记 → 之前的 error 不再告警；恢复后再出现仍告警', () => {
    reset()
    const events = [
      ev('error', 'MCP 服务异常', undefined, undefined, { issueKey: 'p:mcp' }),
      ev('notice', 'MCP 服务异常（已恢复）', undefined, undefined, { level: 'info', issueKey: 'p:mcp' }),
      ev('error', 'MCP 服务异常', undefined, undefined, { issueKey: 'p:mcp' })
    ]
    const levels = classifyEvents(events)
    expect(levels.has(1)).toBe(false)
    expect(levels.get(3)?.level).toBe('error')
  })

  it('isRecoveredNotice：识别「已恢复」开头与「…（已恢复）」结尾两种写法；其他事件不算', () => {
    const n = (text: string): FlagshipEvent => ev('notice', text, undefined, undefined, { level: 'info' })
    reset()
    expect(isRecoveredNotice(n('已恢复：一切正常'))).toBe(true)
    expect(isRecoveredNotice(n('MCP 服务异常（已恢复）'))).toBe(true)
    expect(isRecoveredNotice(n('MCP 服务异常'))).toBe(false)
    expect(isRecoveredNotice(ev('error', '已恢复的错误', undefined, undefined, { issueKey: 'x' }))).toBe(false)
  })

  it('mergeNoticeRepeats：同一 issueKey 的多条 notice 合并成一行（首条 lead），恢复后再次出现另起一行', () => {
    reset()
    const events = [
      ev('notice', '命令长时间运行', undefined, undefined, { level: 'warn', issueKey: 'p:longcmd' }),
      ev('notice', '命令长时间运行（第 2 次…）', undefined, undefined, { level: 'info', issueKey: 'p:longcmd', repeat: { count: 2, since: '2026-02-01T12:00:00Z' } }),
      ev('notice', '别的问题', undefined, undefined, { level: 'warn', issueKey: 'p:other' }),
      ev('notice', '命令长时间运行（已恢复）', undefined, undefined, { level: 'info', issueKey: 'p:longcmd' }),
      ev('notice', '命令长时间运行', undefined, undefined, { level: 'warn', issueKey: 'p:longcmd' })
    ]
    const { leadBy, repeatsOf } = mergeNoticeRepeats(events)
    expect([...leadBy.entries()]).toEqual([
      [2, 1],
      [4, 1]
    ])
    expect(repeatsOf.get(1)?.map((e) => e.seq)).toEqual([2, 4])
    expect(repeatsOf.has(3)).toBe(false)
    expect(leadBy.has(5)).toBe(false)
    expect(repeatsOf.has(5)).toBe(false)
  })

  it('repeatLabel：显示累计次数与持续时长；单次不给行', () => {
    reset()
    const lead = ev('notice', '命令长时间运行', undefined, '2026-02-01T12:00:00Z', { level: 'warn', issueKey: 'k', repeat: { count: 1, since: '2026-02-01T12:00:00Z' } })
    const r2 = ev('notice', '同上（第 2 次…）', undefined, '2026-02-01T12:35:00Z', { level: 'info', issueKey: 'k', repeat: { count: 2, since: '2026-02-01T12:00:00Z' } })
    const r5 = ev('notice', '同上（第 5 次…）', undefined, '2026-02-01T14:05:00Z', { level: 'info', issueKey: 'k', repeat: { count: 5, since: '2026-02-01T12:00:00Z' } })
    expect(repeatLabel(lead, [])).toBe('')
    expect(repeatLabel(lead, [r2])).toBe('持续 35 分钟 · 第 2 次')
    expect(repeatLabel(lead, [r2, r5])).toBe('持续 2 小时 · 第 5 次')
  })

  it('无 issueKey 的 notice 不参与合并', () => {
    reset()
    const events = [ev('notice', '提示一', undefined, undefined, { level: 'info' }), ev('notice', '提示二', undefined, undefined, { level: 'info' })]
    const { leadBy, repeatsOf } = mergeNoticeRepeats(events)
    expect(leadBy.size).toBe(0)
    expect(repeatsOf.size).toBe(0)
  })
})
