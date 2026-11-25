import type { OverviewProject } from '../../shared/overview'
import type { Discussion, FlagshipEvent } from '../../shared/types'
import { answeredForms, entryFormKey, parseForm, QUESTION_FORM_KEY, stripForm, type FormQuestion } from '../../shared/discussionForm'
import type { RemoteQuota } from '../../shared/quotaUsage'
import { parseDiscussionBody } from '../../shared/discussionLog'
import {
  REMOTE_ACKS_MAX,
  REMOTE_BODY_LIMIT,
  truncateChars,
  truncateUtf8,
  MONITOR_ALERT_CHARS,
  MONITOR_ALERT_MAX,
  MONITOR_ALERT_WINDOW_MS,
  type RemoteAck,
  type RemoteNeedsUser,
  type RemoteProject,
  type RemoteSession,
  type RemoteSnapshot
} from '../../shared/remote'

/**
 * 手机远程快照（mobile.md 第 7 节）：以总览窗口的汇总（OverviewService，TK-211 / TK-258）为底，补上讨论正文与表单、
 * 全部会话（档位 / 禁用）、任务级别、Monitor 告警。只取白名单字段，**不含**代码、diff、终端输出、文件内容、事件全文、token、环境变量。
 */

export interface SnapshotSessionInput {
  name: string
  role: string
  status: string
  tier?: 'H' | 'M' | 'L'
  disabled?: boolean
}

export interface SnapshotProjectInput {
  overview: OverviewProject
  /** 该项目的讨论（取 needs-user 的正文与表单）；项目未打开时可只给 needs-user 的那些 */
  discussions?: readonly Discussion[]
  /** 运行中项目的全部会话；省略时只列总览里有问题的会话 */
  sessions?: readonly SnapshotSessionInput[]
  /** 任务号 → 级别（1–5） */
  taskLevels?: ReadonlyMap<string, number>
  /** 该项目近期事件（用于 Monitor 告警）；只读 actor / kind / ref / ts / text 首段 */
  events?: readonly FlagshipEvent[]
  /** Monitor 会话名（告警来源） */
  monitorSessions?: readonly string[]
}

/** 讨论里最后一个尚未作答的表单（问题陈述或某条记录里的），没有返回 undefined。 */
export function pendingForm(body: string): { formKey: string; questions: FormQuestion[]; text: string } | undefined {
  const parsed = parseDiscussionBody(body)
  const question = parsed ? parsed.question : body
  const entries = parsed?.entries ?? []
  const answered = answeredForms(entries)
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.author === 'user') continue
    const qs = parseForm(e.body)
    if (qs && !answered.has(entryFormKey(i))) return { formKey: entryFormKey(i), questions: qs, text: e.body }
  }
  const qs = parseForm(question)
  if (qs && !answered.has(QUESTION_FORM_KEY)) return { formKey: QUESTION_FORM_KEY, questions: qs, text: question }
  return undefined
}

function needsUserOf(d: Discussion, since: string): RemoteNeedsUser {
  const form = pendingForm(d.body)
  const parsed = parseDiscussionBody(d.body)
  // 正文：有待答表单时取表单所在段（问题陈述或追问），否则取问题陈述；去掉表单的机器可读部分
  const text = stripForm(form ? form.text : parsed ? parsed.question : d.body).trim()
  return {
    id: d.id,
    title: d.title,
    body: truncateUtf8(text, REMOTE_BODY_LIMIT),
    ...(form ? { formKey: form.formKey, questions: form.questions.map((q) => ({ ...q })) } : {}),
    since
  }
}

const ALERT_KINDS: ReadonlySet<FlagshipEvent['kind']> = new Set(['message_to_user', 'post_to_user', 'question_to_user', 'error'])

/** Monitor 告警：近 24 小时、Monitor 会话对用户的汇报 / 提问，及与 Monitor 相关的错误；最新的在前，最多 20 条，每条 ≤300 字。 */
export function monitorAlertsOf(events: readonly FlagshipEvent[], monitorSessions: readonly string[], now: number): RemoteProject['monitorAlerts'] {
  if (monitorSessions.length === 0) return []
  const names = new Set(monitorSessions)
  const out: RemoteProject['monitorAlerts'] = []
  for (let i = events.length - 1; i >= 0 && out.length < MONITOR_ALERT_MAX; i--) {
    const e = events[i]
    const t = Date.parse(e.ts)
    if (Number.isNaN(t)) continue
    if (now - t > MONITOR_ALERT_WINDOW_MS) break
    if (!ALERT_KINDS.has(e.kind)) continue
    const monitor = names.has(e.actor) ? e.actor : e.ref !== undefined && names.has(e.ref) ? e.ref : undefined
    if (!monitor) continue
    out.push({ monitor, ts: e.ts, text: truncateChars(e.text.trim(), MONITOR_ALERT_CHARS) })
  }
  return out
}

function projectOf(p: SnapshotProjectInput, now: number): RemoteProject {
  const o = p.overview
  const discussions = new Map((p.discussions ?? []).map((d) => [d.id, d]))
  const needsUser = o.needsUser.map((n) => {
    const d = discussions.get(n.id)
    return d ? needsUserOf(d, n.since) : { id: n.id, title: n.title, body: '', since: n.since }
  })
  const labels = o.labels ?? {}
  const problems = new Map(o.sessions.map((s) => [s.name, s.problem]))
  const taskOf = new Map<string, string>()
  for (const t of o.active) if (t.assignee && !taskOf.has(t.assignee)) taskOf.set(t.assignee, t.id)
  const sessions: RemoteSession[] = p.sessions
    ? p.sessions.map((s) => {
        const problem = problems.get(s.name)
        const task = taskOf.get(s.name)
        return {
          name: s.name,
          ...(labels[s.name] ? { label: labels[s.name] } : {}),
          role: s.role,
          status: s.status,
          ...(s.tier ? { tier: s.tier } : {}),
          ...(task ? { task } : {}),
          ...(s.disabled ? { disabled: true } : {}),
          ...(problem ? { problem } : {})
        }
      })
    : o.sessions.map((s) => ({ name: s.name, ...(labels[s.name] ? { label: labels[s.name] } : {}), role: s.role, status: s.status, ...(s.problem ? { problem: s.problem } : {}) }))
  return {
    slug: o.slug,
    name: o.name,
    // 手机协议（D-48）没有“后台运行”：后台项目照常运行，按 running 上报
    state: o.state === 'background' ? 'running' : o.state,
    needsUser,
    sessions,
    active: o.active.map((t) => {
      const level = p.taskLevels?.get(t.id)
      return { id: t.id, title: t.title, status: t.status, ...(t.assignee ? { assignee: t.assignee, ...(labels[t.assignee] ? { assigneeLabel: labels[t.assignee] } : {}) } : {}), ...(level !== undefined ? { level } : {}) }
    }),
    pendingCount: o.pending.length,
    roadmap: o.roadmap.map((r) => ({ id: r.id, title: r.title, status: r.status, finished: r.finished, total: r.total })),
    monitorAlerts: monitorAlertsOf(p.events ?? [], p.monitorSessions ?? [], now)
  }
}

export function buildRemoteSnapshot(input: { projects: readonly SnapshotProjectInput[]; acks: readonly RemoteAck[]; appVersion: string; now: number; quota?: RemoteQuota }): RemoteSnapshot {
  const q = input.quota
  return {
    v: 1,
    generatedAt: new Date(input.now).toISOString(),
    appVersion: input.appVersion,
    // 额度（TK-266）：只取两个窗口的百分比 / 重置时间与来源、更新时间，逐字段拷贝，不带任何凭据或账号信息
    ...(q
      ? {
          quota: {
            ...(q.fiveHour ? { fiveHour: { usedPct: q.fiveHour.usedPct, ...(q.fiveHour.resetsAt ? { resetsAt: q.fiveHour.resetsAt } : {}) } } : {}),
            ...(q.weekly ? { weekly: { usedPct: q.weekly.usedPct, ...(q.weekly.resetsAt ? { resetsAt: q.weekly.resetsAt } : {}) } } : {}),
            updatedAt: q.updatedAt,
            source: q.source
          }
        }
      : {}),
    projects: input.projects.map((p) => projectOf(p, input.now)),
    acks: input.acks.slice(-REMOTE_ACKS_MAX).map((a) => ({ ...a }))
  }
}

