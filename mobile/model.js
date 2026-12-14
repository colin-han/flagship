// 手机页的纯逻辑（无 DOM）：配对片段解析、在线判断、首页汇总、表单作答、指令组装。单元测试直接 import。

/** 电脑端超过这么久没上传快照就显示离线（第 7 节）。 */
export const OFFLINE_AFTER_MS = 180_000

/** 解析 `#c=<channelId>&k=<K>&t=<phoneToken>`；缺任何一项返回 null。 */
export function parsePairing(hash) {
  const p = new URLSearchParams(hash.replace(/^#/, ''))
  const c = p.get('c')
  const k = p.get('k')
  const t = p.get('t')
  return c && k && t ? { c, k, t } : null
}

/** 电脑是否在线：以中继的时钟为准（now - receivedAt），不受手机时钟影响。 */
export const isOnline = (meta) => meta.now - meta.receivedAt <= OFFLINE_AFTER_MS

export const hhmm = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

/** 离线提示：`电脑离线（自 hh:mm）`。 */
export const offlineText = (meta) => `电脑离线（自 ${hhmm(meta.receivedAt)}）`

/** 额度条：没有数据返回 undefined（隐藏）。 */
export function quotaBars(quota) {
  if (!quota) return undefined
  const bars = []
  if (quota.fiveHour) bars.push({ key: 'fiveHour', label: '5 小时', pct: clampPct(quota.fiveHour.usedPct), resetsAt: quota.fiveHour.resetsAt })
  if (quota.weekly) bars.push({ key: 'weekly', label: '本周', pct: clampPct(quota.weekly.usedPct), resetsAt: quota.weekly.resetsAt })
  return bars.length > 0 ? bars : undefined
}
const clampPct = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)))

/** 项目卡片汇总：待确认数、异常会话数、执行中任务数、roadmap 小进度（取进行中的阶段，没有取第一个）。 */
export function projectSummary(p) {
  const phase = p.roadmap.find((r) => r.status === 'active') ?? p.roadmap[0]
  return {
    pending: p.pendingCount ?? p.needsUser.length,
    problems: p.sessions.filter((s) => s.problem).length,
    active: p.active.length,
    roadmap: phase ? { title: phase.title, finished: phase.finished, total: phase.total, pct: phase.total > 0 ? Math.round((phase.finished / phase.total) * 100) : 0 } : undefined
  }
}

// ---- 表单作答（与 src/shared/discussionForm.ts 同语义，测试里互相校对）----

/** 初始作答：建议项预选。 */
export const initialAnswers = (questions) => Object.fromEntries(questions.map((q) => [q.id, { picked: [...(q.recommended ?? [])], text: '' }]))

export function isQuestionAnswered(q, a) {
  if (!a) return false
  if (q.type === 'text') return a.text.trim() !== ''
  return a.picked.length > 0 || (q.allowOther !== false && a.text.trim() !== '')
}

export const isFormComplete = (questions, answers) => questions.every((q) => q.optional === true || isQuestionAnswered(q, answers[q.id]))

/** 单选替换、多选增减。 */
export function togglePick(q, a, index) {
  if (q.type === 'single') return { ...a, picked: [index] }
  return { ...a, picked: a.picked.includes(index) ? a.picked.filter((n) => n !== index) : [...a.picked, index].sort((x, y) => x - y) }
}

// ---- 指令（第 10 节）----

const base = (project, id, ts) => ({ id, ts, project })

/** 回答带表单的问题：answers 与桌面端 FormAnswers 同构，电脑端走 assembleAnswer；formKey 取自快照，表单已作答 / 已变化时电脑端拒绝（不会答到新表单上）。 */
export const answerCommand = (project, discussionId, answers, id, ts, formKey) => ({ ...base(project, id, ts), type: 'answer', discussionId, ...(formKey ? { formKey } : {}), answers })
/** 回答没有表单的问题：纯文字。 */
export const answerTextCommand = (project, discussionId, text, id, ts) => ({ ...base(project, id, ts), type: 'answer', discussionId, text: text.trim() })
export const messageCommand = (project, text, id, ts) => ({ ...base(project, id, ts), type: 'message', text: text.trim() })
export const sessionCommand = (project, session, action, id, ts) => ({ ...base(project, id, ts), type: 'session', session, action })

export const ACTION_LABEL = { pause: '暂停', resume: '恢复', restart: '重启' }

/** 会话能做的操作：worker（有档位，或角色名含 worker）可暂停 / 恢复（按是否已禁用）与重启；其他会话只支持重启（第 10 节）。 */
export function sessionActions(s) {
  const worker = s.tier !== undefined || /worker/.test(s.role)
  if (!worker) return ['restart']
  return [s.disabled ? 'resume' : 'pause', 'restart']
}

/** 某条指令的状态：等待电脑执行 / 已执行 / 失败。 */
export function commandState(acks, cmdId) {
  const a = acks.find((x) => x.cmdId === cmdId)
  if (!a) return { kind: 'waiting', text: '已发送，等待电脑执行' }
  return a.ok ? { kind: 'ok', text: `已执行${a.message ? `：${a.message}` : ''}` } : { kind: 'fail', text: `执行失败：${a.message}` }
}
