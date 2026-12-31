import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildAttributor } from '../../src/main/cost/attribution'
import { classifyEvent } from '../../src/main/notifier'
import { isMergedTransition, recordMerged } from '../../src/main/project/mergeRecord'
import { finishKindOfEvent } from '../../src/main/project/taskDiscussionSync'
import { flowDurations, sleepIntervals } from '../../src/main/runStats/aggregate'
import { extractMessages } from '../../src/main/runStats/messages'
import { BoardStore } from '../../src/main/store/boardStore'
import { EventLog } from '../../src/main/store/eventLog'
import { settledTimes } from '../../src/renderer/discussionArchive'
import { classifyEvents, errorLabel, mergeNoticeRepeats, summarizeGroup } from '../../src/renderer/timelineGroups'
import { eventAction, type EventAction } from '../../src/shared/eventAction'
import { buildRouting } from '../../src/shared/routing'
import type { FlagshipEvent } from '../../src/shared/types'

/**
 * 事件的结构化动作（TK-730）：同一组事件，新写法（带 action）、旧记录（只有文字）、改过显示文字（只认 action）
 * 三份，通知、统计、费用与时间线摘要的结果必须一致。
 */

let dir: string
let log: EventLog
let board: BoardStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'event-action-'))
  log = new EventLog(dir)
  board = new BoardStore(dir, log)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** 用真实的写入函数走一遍任务与话题的流转，返回记下的事件。 */
async function boardEvents(): Promise<FlagshipEvent[]> {
  const events: FlagshipEvent[] = []
  log.on('event', (e) => void events.push(e))
  await board.createTask({ title: 'A', body: 'b', priority: 'P1', createdBy: 'arch' })
  await board.dispatchTask('TK-1', 'w1')
  await board.revokeDispatch('TK-1', '超时')
  await board.dispatchTask('TK-1', 'w1')
  await board.claimTask('TK-1', 'w1', 'task/TK-1-a')
  await board.addComment('TK-1', 'user', '看一下')
  await board.addComment('TK-1', 'w1', '好的', { replyTo: 1 })
  await board.updateTask('TK-1', 'w1', { status: 'review' })
  await log.append({ actor: 'w1', kind: 'merge_requested', ref: 'TK-1', text: '请求合并 TK-1' })
  await recordMerged({ board, events: log }, 'rev', { taskId: 'TK-1' })
  await board.createTask({ title: 'B', body: 'b', priority: 'P1', createdBy: 'arch' })
  await board.dispatchTask('TK-2', 'w1')
  await board.claimTask('TK-2', 'w1', 'task/TK-2-b')
  await board.updateTask('TK-2', 'w1', { status: 'done' })
  const d = await board.createDiscussion({ title: '选方案', body: '正文', createdBy: 'arch', needsUser: false })
  await board.replyDiscussion(d.id, 'user', '意见')
  await board.replyDiscussion(d.id, 'arch', '请确认', 'needs-user')
  await board.replyDiscussion(d.id, 'arch', '## 结论\n\n定了', 'discussing')
  await board.setDiscussionStatus(d.id, 'arch', 'settled')
  await board.setDiscussionPinned(d.id, 'user', true)
  return events
}

/** app 其他地方写的事件（文字与各写入处一致；action 与写入处填的一致）。 */
function appEvents(from: number): FlagshipEvent[] {
  const list: Array<[FlagshipEvent['kind'], string, EventAction, Partial<FlagshipEvent>?]> = [
    ['merge_result', '合并 TK-3 被驳回，冲突文件：a.ts', { type: 'merge', result: 'rejected' }, { ref: 'TK-3' }],
    ['merge_result', '已合并 TK-4（合入父任务 TK-9 的分支）', { type: 'merge', result: 'merged', intoParent: true }, { ref: 'TK-4' }],
    ['agent_request', '请求确认 flagship_secret_set（写入）：改密钥', { type: 'agent_confirm' }, { ref: 'C-1' }],
    ['session_status', '会话 demo-worker-1 状态：busy → failed', { type: 'session_state', to: 'failed' }, { ref: 'demo-worker-1' }],
    ['session_status', '系统曾休眠约 30 分钟，期间 agent 暂停', { type: 'sleep', minutes: 30 }],
    ['session_status', '已打开「消息直达 Architect」', { type: 'role_switch', key: 'directToArchitect', on: true }],
    ['error', '会话 demo-worker-1 启动失败：boom', { type: 'failure', what: 'session_start' }, { ref: 'demo-worker-1' }],
    ['error', 'worktree 初始化失败（主工作目录）：boom，日志：x', { type: 'failure', what: 'integration_setup' }],
    ['error', '停止会话 demo-worker-1 失败：x', { type: 'failure', what: 'session_stop' }],
    ['error', '对账失败，无法读取会话列表：x', { type: 'failure', what: 'reconcile' }],
    ['error', '读取 sessions.json 失败：x', { type: 'failure', what: 'sessions_file' }],
    ['error', '轮询会话状态失败：x', { type: 'failure', what: 'poll' }],
    ['error', '巡检：长时间卡住：worker 卡住，请查看', { type: 'watchdog', label: '长时间卡住', stuckUser: true }, { ref: 'demo-worker-1', issueKey: 'k1' }],
    ['notice', '巡检：任务停滞：TK-3 没有进展', { type: 'watchdog', label: '任务停滞' }, { ref: 'demo-worker-1', level: 'warn', issueKey: 'k2' }],
    ['notice', '巡检恢复（已恢复）', { type: 'recovered' }, { level: 'info', issueKey: 'k1' }],
    ['routed', '→ demo-architect: 已送达（收件人正忙）', { type: 'route', target: 'demo-architect', busy: true }, { inputSeq: from }]
  ]
  const input: FlagshipEvent = { seq: from, ts: new Date().toISOString(), actor: 'user', kind: 'user_input', text: '帮我看看' }
  return [input, ...list.map(([kind, text, action, more], i) => ({ seq: from + i + 1, ts: new Date().toISOString(), actor: 'flagship', kind, text, action, ...more }))]
}

const notLabelled = (e: FlagshipEvent): boolean => {
  const a = eventAction(e)
  return a?.type === 'failure' && a.what === 'integration_setup'
}

/** 各读取方对一组事件得出的结论（不含任何显示文字）。 */
function conclusions(events: FlagshipEvent[]) {
  const now = Date.now() + 1000
  const notices = events.map((e) => classifyEvent(e, 'demo', new Set(['demo-worker-1']))).map((n) => (n ? { key: n.key, title: n.title, ref: n.ref } : undefined))
  // 没有类别名的失败在摘要里直接显示正文首行（这是显示，不是识别），比较摘要时去掉
  const shown = events.filter((e) => !notLabelled(e))
  const levels = classifyEvents(shown)
  const attribute = buildAttributor({ events, roleOf: (s) => ({ w1: 'worker-1', arch: 'architect' })[s], isInfra: () => false })
  const flow = flowDurations(events, 0, sleepIntervals(events))
  const messages = extractMessages({ project: 'demo', events, deliveries: [], threads: [], now }).map((m) => ({ ...m, preview: '' }))
  return {
    notices,
    levels: [...levels],
    labels: shown.filter((e) => e.kind === 'error').map(errorLabel),
    summary: summarizeGroup(shown, levels).segments,
    attribution: events.map((e) => attribute(e.actor, Date.parse(e.ts))),
    flow,
    sleep: sleepIntervals(events),
    messages,
    merged: events.map(isMergedTransition),
    finished: events.map(finishKindOfEvent),
    settled: [...settledTimes(events)],
    repeats: [...mergeNoticeRepeats(events).leadBy],
    routes: [...buildRouting(events).routes].map(([seq, list]) => [seq, list.map((r) => ({ target: r.target, busy: r.busy }))])
  }
}

/** 只有文字的记录是旧版本写的：当时「话题」叫「讨论」。 */
const oldWording = (text: string): string => text.replace(/^创建话题：/, '创建讨论：').replace(/^回复话题 /, '回复讨论 ')
const textOnly = (events: FlagshipEvent[]): FlagshipEvent[] => events.map((e) => ({ ...e, text: oldWording(e.text), action: undefined }))
/** 带 action 的事件把显示文字全换掉。 */
const reworded = (events: FlagshipEvent[]): FlagshipEvent[] => events.map((e) => (e.action ? { ...e, text: `改过的文案 ${e.seq}` } : e))

describe('事件的结构化动作', () => {
  async function sample(): Promise<FlagshipEvent[]> {
    const written = await boardEvents()
    return [...written, ...appEvents((written.at(-1)?.seq ?? 0) + 1)]
  }

  it('旧记录按文字认出的动作与写入时填的字段一致', async () => {
    const events = await sample()
    const withAction = events.filter((e) => e.action)
    expect(withAction.length).toBeGreaterThan(25)
    for (const e of withAction) {
      const legacy = eventAction({ kind: e.kind, text: oldWording(e.text) })
      expect({ text: e.text, action: legacy }).toEqual({ text: e.text, action: e.action })
    }
  })

  it('新事件与只有文字的旧事件得到相同的通知、统计、费用和摘要', async () => {
    const events = await sample()
    expect(conclusions(textOnly(events))).toEqual(conclusions(events))
  })

  it('旧记录里同时有「初始化失败」和「安装」时按初始化失败算，不漏通知', () => {
    const e = { kind: 'error' as const, text: '自动拉起 3 次仍失败（最后一次：worktree 初始化失败：安装依赖出错）' }
    expect(eventAction(e)).toEqual({ type: 'failure', what: 'session_setup' })
  })

  it('改掉显示文字不影响识别', async () => {
    const events = await sample()
    expect(conclusions(reworded(events))).toEqual(conclusions(events))
  })
})
