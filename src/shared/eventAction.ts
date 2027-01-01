/**
 * 时间线事件「发生了什么」（TK-730，docs/requirements/domain-models.md「时间线事件」）。
 *
 * 写事件的地方填 `FlagshipEvent.action`，读取方一律经 {@link eventAction} 读字段；`text` 只用于显示，改文案不影响识别。
 * 没有 `action` 的旧记录由 {@link legacyAction} 按当时的文字转换成同样的字段（不改写已有数据）。
 * **按事件文字识别只允许写在本文件**（tests/main/eventTextGuard.test.ts）。下面的字面量是历史记录里实际写过的文字，
 * 不要换成现在的文案常量：改文案时这里不用动。
 */
import type { RoleSwitchKey } from './roleSwitches'
import type { FlagshipEvent } from './types'

/** 失败的类别：时间线摘要与系统通知按它区分。 */
export type FailureKind =
  | 'session_start'
  /** 会话的 worktree 初始化失败 */
  | 'session_setup'
  /** 主工作目录的 worktree 初始化失败 */
  | 'integration_setup'
  | 'session_stop'
  | 'inject'
  | 'reconcile'
  | 'poll'
  | 'sessions_file'
  /** 只用于识别旧记录：现在没有代码写安装失败的事件 */
  | 'install'
  /** 停止一个本来就不存在的后台会话：无害，不告警。只用于识别旧记录，现在这种情况不记事件 */
  | 'harmless'

export type EventAction =
  /** app 派单（未确认） */
  | { type: 'task_dispatch' }
  /** 确认接受派单。shows 只有旧的「认领任务」记录有：摘要里显示的状态 */
  | { type: 'task_claim'; shows?: 'claimed' | 'in_progress' }
  /** 收回未确认的派单 */
  | { type: 'task_reclaim' }
  /** 任务状态迁移 */
  | { type: 'task_status'; from: string; to: string }
  | { type: 'merge'; result: 'merged' | 'rejected'; intoParent?: boolean }
  | { type: 'discussion_create'; title: string; review?: boolean }
  /** 在话题里回复一条（更新正文、类别升级等说明不算） */
  | { type: 'discussion_reply' }
  | { type: 'discussion_status'; to: string }
  | { type: 'discussion_pin'; pinned: boolean }
  | { type: 'task_comment'; no: number; replyTo?: number }
  /** 把消息转发 / 直接送达给某个会话；busy = 送达时收件人正忙 */
  | { type: 'route'; target: string; busy?: boolean }
  /** agent 操控请求在等用户确认 */
  | { type: 'agent_confirm' }
  | { type: 'session_state'; to: string }
  /** 系统休眠过 */
  | { type: 'sleep'; minutes: number }
  | { type: 'role_switch'; key: RoleSwitchKey; on: boolean }
  | { type: 'failure'; what: FailureKind }
  /** 巡检告警；label 用于显示，stuckUser = 用户长时间卡住（通知标题不带会话名） */
  | { type: 'watchdog'; label: string; stuckUser?: boolean }
  /** 之前报告的问题已恢复 */
  | { type: 'recovered' }

/** 读取时只需要这几个字段。 */
export type ActionSource = Pick<FlagshipEvent, 'kind' | 'text' | 'action'>

/** 事件的结构化动作；没有可识别的动作返回 undefined。 */
export function eventAction(e: ActionSource): EventAction | undefined {
  return e.action ?? legacyAction(e)
}

// ---------- 以下只为没有 action 的旧记录（以及没有结构化列的送达说明） ----------

/** 送达记录（deliveries 表）只有说明文字，没有结构化的「正忙」列；写入方是 routing.ts 的 directSummary。 */
export const isBusyNote = (note: string): boolean => note.startsWith('已送达（收件人正忙）')

/** 旧的 session_status 例行变化文案，只用 `*` 通配（同时用作 SQLite GLOB 条件，见 routineEvent.ts）。 */
export const ROUTINE_STATUS_GLOBS: readonly string[] = [
  ...['starting', 'busy', 'idle', 'dormant'].map((s) => `会话 * 状态：* → ${s}`),
  '会话 * 休眠：*',
  '会话 * 有工作要处理，自动唤醒（休眠 → 恢复）',
  '会话 * 因内存不足被守护进程回收（*），有活时自动唤醒',
  '项目空闲 * 分钟，已休眠 * 个会话*',
  '用户开始输入，预唤醒 *',
  '已自动压缩 *'
]

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const routinePatterns = ROUTINE_STATUS_GLOBS.map((g) => new RegExp(`^${g.split('*').map(escaped).join('[\\s\\S]*')}$`))
export const isLegacyRoutineText = (text: string): boolean => routinePatterns.some((p) => p.test(text))

/** 事件没有 ref 的旧记录：从文字里取任务 / 话题号。 */
export function eventRef(e: Pick<FlagshipEvent, 'ref' | 'text'>, pattern: RegExp): string | undefined {
  if (e.ref && pattern.test(e.ref)) return e.ref
  return pattern.exec(e.text)?.[0]
}

/** 恢复提示去掉文字里自带的「已恢复」标记（界面会另外加前缀）。 */
export const stripRecovered = (line: string): string => line.replace(/（已恢复）$/, '').replace(/^已恢复[:：]?\s*/, '')

const ROLE_SWITCH_ON: ReadonlyArray<readonly [prefix: string, key: RoleSwitchKey]> = [
  ['已打开「消息直达 Architect」', 'directToArchitect'],
  ['已打开「app 自动合并」', 'appMerge'],
  ['已打开「调研交给只读临时 agent」', 'research']
]

function legacyTaskUpdate(text: string): EventAction | undefined {
  if (/^确认接受派单 TK-\d+/.test(text)) return { type: 'task_claim' }
  if (text.startsWith('认领任务')) return { type: 'task_claim', shows: text.includes('并开始执行') ? 'in_progress' : 'claimed' }
  if (/^派单 TK-\d+ →/.test(text)) return { type: 'task_dispatch' }
  if (/^收回派单 TK-\d+/.test(text)) return { type: 'task_reclaim' }
  const m = /状态 (\S+) → ([a-z_]+)/.exec(text)
  return m ? { type: 'task_status', from: m[1] as string, to: m[2] as string } : undefined
}

function legacyFailure(text: string): FailureKind | undefined {
  if (/No job matching/i.test(text)) return 'harmless'
  if (text.startsWith('worktree 初始化失败（主工作目录）') || text.startsWith('worktree 初始化失败（集成目录）')) return 'integration_setup'
  if (text.includes('启动失败')) return 'session_start'
  if (text.startsWith('停止会话')) return 'session_stop'
  if (text.includes('注入消息失败')) return 'inject'
  if (text.includes('对账失败')) return 'reconcile'
  if (text.includes('轮询')) return 'poll'
  if (text.includes('sessions.json')) return 'sessions_file'
  // 启动 / 初始化失败要排在「安装」之前：报错两个词都有时（如初始化时装依赖失败）仍要发系统通知
  if (text.includes('初始化失败')) return 'session_setup'
  if (text.includes('安装')) return 'install'
  return undefined
}

function legacyAlert(text: string): EventAction | undefined {
  if (text.startsWith('巡检：')) {
    const label = text.slice('巡检：'.length).split('：')[0] || '巡检异常'
    return { type: 'watchdog', label, ...(label === '长时间卡住' ? { stuckUser: true } : {}) }
  }
  const what = legacyFailure(text)
  return what ? { type: 'failure', what } : undefined
}

function legacyAction(e: Pick<FlagshipEvent, 'kind' | 'text'>): EventAction | undefined {
  const text = e.text
  switch (e.kind) {
    case 'task_updated':
      return legacyTaskUpdate(text)
    case 'merge_result':
      if (text.startsWith('已合并')) return { type: 'merge', result: 'merged', ...(text.includes('合入父任务') || text.includes('合入主任务') ? { intoParent: true } : {}) }
      return text.includes('驳回') ? { type: 'merge', result: 'rejected' } : undefined
    case 'discussion_created': {
      const m = /^创建(审查|讨论)：([\s\S]*)$/.exec(text)
      return m ? { type: 'discussion_create', title: m[2] as string, ...(m[1] === '审查' ? { review: true } : {}) } : undefined
    }
    case 'discussion_replied':
      return /^回复讨论 D-\d+$/.test(text) ? { type: 'discussion_reply' } : undefined
    case 'discussion_status': {
      const to = /状态变为 (\S+)/.exec(text)?.[1]
      return to ? { type: 'discussion_status', to } : undefined
    }
    case 'discussion_pin':
      return { type: 'discussion_pin', pinned: !text.endsWith('已取消 Pin') }
    case 'task_commented': {
      const no = /留言 #(\d+)/.exec(text)?.[1]
      const replyTo = /回复 #(\d+)/.exec(text)?.[1]
      return no ? { type: 'task_comment', no: Number(no), ...(replyTo ? { replyTo: Number(replyTo) } : {}) } : undefined
    }
    case 'routed': {
      const m = /^→\s*(\S+?):\s*([\s\S]*)$/.exec(text)
      return m ? { type: 'route', target: m[1] as string, ...(isBusyNote(m[2] as string) ? { busy: true } : {}) } : undefined
    }
    case 'agent_request':
      return text.startsWith('请求确认 ') ? { type: 'agent_confirm' } : undefined
    case 'session_status': {
      const sleep = /系统曾休眠约 (\d+) 分钟/.exec(text)
      if (sleep) return { type: 'sleep', minutes: Number(sleep[1]) }
      const on = ROLE_SWITCH_ON.find(([prefix]) => text.startsWith(prefix))
      if (on) return { type: 'role_switch', key: on[1], on: true }
      const to = /→ (\w+)$/.exec(text.trim())?.[1]
      return to ? { type: 'session_state', to } : undefined
    }
    case 'notice':
      if (text.startsWith('已恢复') || text.endsWith('（已恢复）')) return { type: 'recovered' }
      return legacyAlert(text)
    case 'error':
      return legacyAlert(text)
    default:
      return undefined
  }
}
