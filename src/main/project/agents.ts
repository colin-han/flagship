import { TIER_LABEL, workerTier } from '../../shared/dispatchRules'
import { customProfiles } from '../session/modelProvider'
import { groupOf, isMonitor, isWorker, type SessionGroup } from '../../shared/roles'
import type { ProjectConfig, SessionRuntime, SessionStatus, Task, WorkerDisabled } from '../../shared/types'
import { activeSessionConfigs, type RoleSwitchKey } from '../../shared/roleSwitches'
import { disabledText, idleWorkers } from './dispatch'
import { quotaWaitText } from '../../shared/quota'
import { sessionLabel } from '../../shared/workerIdentity'

/** 内置角色的职责一句话；worker 写"通用（<档位>档）"。 */
const ROLE_DUTY: Record<string, string> = {
  triage: '分诊用户输入和 app 事件，转发给合适的会话',
  architect: '需求讨论、docs/requirements/、架构决策、任务拆解',
  reviewer: '把任务分支合并进主工作分支；有冲突就打回',
  'task-manager': 'Task-board queries (TK/D/S/P objects), priority/title/cancel/notes, restart sessions, clear scheduled tasks, trivial no-judgment tweaks (copy, color, single value). NOT git push/merge/release, restarting services, env/proxy/config changes, .gitignore or what gets committed, changes that may conflict with CLAUDE.md or prior decisions, or anything needing user authorization: those go to the architect'
}

export interface AgentEntry {
  role: string
  /** 对外标签（D-56）：architect / worker 为 `W-n（显示名）`，其余为角色名 */
  label: string
  name: string
  group: SessionGroup
  duty: string
  status: SessionStatus
  /** 需要重新登录（authRequired） */
  authRequired: boolean
  /** 巡检异常原因（疑似卡住 / 意外离线 …） */
  alert?: string
  /** 任务一致性提示（不是会话异常：不影响状态与闲置判定） */
  taskAlert?: string
  /** 版本落后、等待重启（worker 在任务边界重启，期间不派新任务；TK-107） */
  pendingRestart: boolean
  /** 会话 idle 且名下没有占用中的任务；被临时禁用的 worker 恒为否 */
  idle: boolean
  /** worker 被临时禁用（TK-215） */
  disabled?: WorkerDisabled
  /** 所属账号处于 token 限额（TK-224）：「限额中，HH:MM 重置」 */
  quota?: string
}

/** 由项目配置与实时运行状态构造全部会话的条目（agent_list 与 project_info 同源）。 */
export function buildAgentEntries(
  cfg: Pick<ProjectConfig, 'sessions' | RoleSwitchKey>,
  sessionNames: Readonly<Record<string, string>>,
  runtimes: readonly SessionRuntime[],
  tasks: readonly Task[],
  /** 自动重启是否开启：开启时待重启的 worker 不算闲置（TK-107） */
  autoRestartStale = true
): AgentEntry[] {
  const all = activeSessionConfigs(cfg).map((s) => {
    const name = sessionNames[s.role] ?? s.role
    return { s, name, rt: runtimes.find((r) => r.name === name) }
  })
  const idle = new Set(idleWorkers(all.map((a) => ({ name: a.name })), runtimes, tasks, autoRestartStale).map((w) => w.name))
  return all.map(({ s, name, rt }) => ({
    role: s.role,
    label: sessionLabel(s),
    name,
    group: groupOf(s),
    duty: isMonitor(s) ? '监视：只处理 watch 脚本输出的批次，不取任务' : isWorker(s) ? `通用（${TIER_LABEL[workerTier(s, customProfiles()[s.modelProvider]?.set)]} 档）` : (ROLE_DUTY[s.role] ?? '—'),
    status: rt?.status ?? 'offline',
    authRequired: rt?.authRequired === true,
    ...(rt?.alert ? { alert: rt.alert } : {}),
    ...(rt?.taskAlert ? { taskAlert: rt.taskAlert } : {}),
    pendingRestart: rt?.promptStale === true,
    idle: idle.has(name) && !s.disabled && !rt?.quota,
    ...(s.disabled ? { disabled: s.disabled } : {}),
    ...(rt?.quota ? { quota: quotaWaitText(rt.quota, Date.now()) } : {})
  }))
}

/** 状态展示：基础状态 + 需要登录 / 疑似异常标记。 */
function statusText(e: AgentEntry): string {
  const marks = [...(e.disabled ? [disabledText(e.disabled)] : []), ...(e.quota ? [`${e.quota}，期间不接单、不唤醒`] : []), ...(e.authRequired ? ['需要登录'] : []), ...(e.pendingRestart ? [e.group === 'worker' ? '待重启：任务完成后自动重启，期间不派新任务' : '待重启'] : []), ...(e.alert ? [`异常：${e.alert}`] : []), ...(e.taskAlert ? [`提示：${e.taskAlert}`] : [])]
  const base = e.status === 'dormant' ? 'dormant（休眠：给它发消息前先 session_wake）' : e.status
  return marks.length > 0 ? `${base}（${marks.join('；')}）` : base
}

/** agent_list 的输出：分组（infra / worker）列出，每个会话一行：`W-n（显示名）` 或角色名 + SendMessage 用的会话名。 */
export function agentListText(entries: readonly AgentEntry[]): string {
  if (entries.length === 0) return '（项目中没有会话）'
  const section = (title: string, group: SessionGroup): string[] => {
    const rows = entries.filter((e) => e.group === group)
    if (rows.length === 0) return []
    return [`## ${title}`, ...rows.map((e) => `- ${e.label}：\`${e.name}\`｜职责：${e.duty}｜状态：${statusText(e)}｜闲置：${e.idle ? '是' : '否'}`)]
  }
  return [...section('infra', 'infra'), ...section('worker', 'worker'), ...section('monitor', 'monitor')].join('\n')
}
