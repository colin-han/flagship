import type { ProjectConfig, SessionStatus, Task } from '@shared/types'
import type { MonitorBatch, MonitorView } from '@shared/monitor'
import { isMonitor } from '@shared/roles'
import { relativeToNow } from './schedulerLogic'

/** 项目里的 Monitor 会话角色（配置里 kind=monitor）：左栏 / 右栏 Workers 据此把它们从 worker 组里分出去。 */
export function monitorRolesOf(project: Pick<ProjectConfig, 'sessions'> | undefined): ReadonlySet<string> {
  return new Set((project?.sessions ?? []).filter(isMonitor).map((s) => s.role))
}

export type MonitorStateKey = 'pending' | 'starting' | 'listening' | 'processing' | 'disabled' | 'faulty' | 'stopped' | 'archived'

/**
 * 左栏 / 详情的状态（TK-316）：待批准 / 启动中 / 监听中（脚本在跑、会话没在处理：空闲或休眠）/ 处理中（会话正忙）/ 未运行 / 已停用 / 脚本故障 / 已归档。
 * hint 是悬停提示的补充说明。
 */
export function monitorState(v: Pick<MonitorView, 'config' | 'status'>, sessionStatus?: SessionStatus): { key: MonitorStateKey; text: string; hint?: string } {
  if (v.config.archived) return { key: 'archived', text: '已归档' }
  if (!v.config.approved) return { key: 'pending', text: '待批准' }
  if (!v.config.enabled) return { key: 'disabled', text: '已停用' }
  const st = v.status.state
  if (st === 'failed' || st === 'backoff') return { key: 'faulty', text: '脚本故障' }
  if (st === 'starting') return { key: 'starting', text: '启动中' }
  if (st === 'stopped') return { key: 'stopped', text: '未运行' }
  if (sessionStatus === 'busy') return { key: 'processing', text: '处理中' }
  // 会话休眠时下一批到来会自动唤醒，对用户来说仍是在监听，只在悬停提示里说明
  return sessionStatus === 'dormant' ? { key: 'listening', text: '监听中', hint: '会话休眠，下一批到来时自动唤醒' } : { key: 'listening', text: '监听中' }
}

/** 左栏列出的 Monitor：不含已归档，按名字排序。 */
export function visibleMonitors(list: readonly MonitorView[]): MonitorView[] {
  return list.filter((w) => !w.config.archived).sort((a, b) => a.name.localeCompare(b.name))
}

/** 最近一批的相对时间；没有批次返回"暂无批次"。 */
export function lastBatchText(v: Pick<MonitorView, 'status'>, now: Date): string {
  const at = v.status.lastBatchAt
  return at === undefined ? '暂无批次' : `最近一批 ${relativeToNow(new Date(at).toISOString(), now)}`
}

/** 历史版本号 `20261117T163012123Z`（旧版本被替换的 UTC 时间）→ 本地 `YYYY-MM-DD HH:mm:ss`；解析不了原样返回。 */
export function formatVersion(version: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(version)
  if (!m) return version
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])))
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export interface DiffLine {
  type: '+' | '-' | ' '
  text: string
}

const DIFF_MAX_LINES = 1500

/** 行级 diff（LCS）：返回全部行的 +/-/空格 标记；任一边超过 1500 行时只给出整体替换，避免卡界面。 */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) return [...a.map((text) => ({ type: '-' as const, text })), ...b.map((text) => ({ type: '+' as const, text }))]
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ type: ' ', text: a[i] as string })
      i++
      j++
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ type: '-', text: a[i++] as string })
    else out.push({ type: '+', text: b[j++] as string })
  }
  while (i < a.length) out.push({ type: '-', text: a[i++] as string })
  while (j < b.length) out.push({ type: '+', text: b[j++] as string })
  return out
}

/** diff 预览：只保留变化行及其前后各 context 行，其间用 `…` 行省略；无变化返回空数组。 */
export function diffPreview(before: string, after: string, context = 2): Array<DiffLine | { type: '…'; text: string }> {
  const all = diffLines(before, after)
  const keep = new Array<boolean>(all.length).fill(false)
  all.forEach((l, i) => {
    if (l.type === ' ') return
    for (let k = Math.max(0, i - context); k <= Math.min(all.length - 1, i + context); k++) keep[k] = true
  })
  const out: Array<DiffLine | { type: '…'; text: string }> = []
  let skipped = 0
  all.forEach((l, i) => {
    if (keep[i]) {
      if (skipped > 0) out.push({ type: '…', text: `… ${skipped} 行未变 …` })
      skipped = 0
      out.push(l)
    } else skipped++
  })
  if (skipped > 0 && out.length > 0) out.push({ type: '…', text: `… ${skipped} 行未变 …` })
  return out
}

export interface ThrottleInput {
  debounceSec: string
  minIntervalSec: string
  maxBatchLines: string
}

/** 节流参数表单校验：合法返回数值，否则返回原因。 */
export function parseThrottle(v: ThrottleInput): { ok: true; value: { debounceSec: number; minIntervalSec: number; maxBatchLines: number } } | { ok: false; error: string } {
  const int = (s: string): number => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : NaN)
  const d = int(v.debounceSec)
  const m = int(v.minIntervalSec)
  const l = int(v.maxBatchLines)
  if (!(d >= 1 && d <= 86_400)) return { ok: false, error: '合批等待（debounce）需为 1-86400 的整数秒' }
  if (!(m >= 0 && m <= 86_400)) return { ok: false, error: '两批最小间隔需为 0-86400 的整数秒' }
  if (!(l >= 1 && l <= 100_000)) return { ok: false, error: '每批最多行数需为 1-100000 的整数' }
  return { ok: true, value: { debounceSec: d, minIntervalSec: m, maxBatchLines: l } }
}

export const MONITOR_SCRIPT_EXAMPLE = '# 每行输出会被攒成一批交给 Monitor 分析。例：盯着应用日志里的错误\ntail -F "$HOME/app/logs/app.log" | grep --line-buffered -i "error"'
export const MONITOR_INSTRUCTIONS_EXAMPLE = '# 收到一批日志后：\n- 判断是否是新的、需要处理的问题（忽略已知噪音）\n- 是：用 task_create 建一个任务，写清楚现象、日志片段和排查方向\n- 否：不用做任何事，也不用回复'

/** 每个批次之后 Monitor 建的任务：createdBy 是该 Monitor（名字或会话名），创建于本批注入时间到下一批注入之前。 */
export function tasksByBatch(batches: readonly Pick<MonitorBatch, 'n' | 'at'>[], tasks: readonly Pick<Task, 'id' | 'createdBy' | 'createdAt'>[], owners: readonly string[]): Map<number, string[]> {
  const sorted = [...batches].sort((a, b) => a.at - b.at)
  const out = new Map<number, string[]>()
  const mine = tasks.filter((t) => owners.includes(t.createdBy))
  sorted.forEach((b, i) => {
    const end = sorted[i + 1]?.at ?? Number.POSITIVE_INFINITY
    const ids = mine.filter((t) => {
      const at = Date.parse(t.createdAt)
      return at >= b.at && at < end
    })
    if (ids.length > 0) out.set(b.n, ids.map((t) => t.id))
  })
  return out
}

/** 左栏 Monitor 行的状态点（沿用会话行 dot-* 的配色）：待批准=橙，监听中=绿，处理中=蓝，故障=红，启动中=黄，其余（未运行 / 停用 / 归档）=灰。 */
export function monitorDotClass(key: MonitorStateKey): string {
  switch (key) {
    case 'pending':
      return 'busy'
    case 'listening':
      return 'idle'
    case 'processing':
      return 'waiting'
    case 'faulty':
      return 'failed'
    case 'starting':
      return 'starting'
    default:
      return 'offline'
  }
}

/** 点击左栏 Monitor 行：脚本没在运行（待批准 / 未运行 / 停用 / 故障）时直接开详情去批准或排障；运行中、处理中、启动中仍打开终端。 */
export function monitorClickTarget(key: MonitorStateKey): 'detail' | 'terminal' {
  return key === 'pending' || key === 'stopped' || key === 'disabled' || key === 'faulty' ? 'detail' : 'terminal'
}

/** 主入口信息流里 Monitor 事件的按钮：monitor_created 总有；monitor_updated 只在该 Monitor 当前待批准时有（脚本变更后需重新批准，TK-124）。 */
export function monitorEventAction(event: Pick<{ kind: string; ref?: string }, 'kind' | 'ref'>, monitors: readonly MonitorView[]): { name: string; label: string } | null {
  if ((event.kind !== 'monitor_created' && event.kind !== 'monitor_updated') || !event.ref) return null
  const w = monitors.find((x) => x.name === event.ref && !x.config.archived)
  if (!w) return null
  if (event.kind === 'monitor_updated' && w.config.approved) return null
  return { name: w.name, label: w.config.approved ? '查看详情' : '查看并批准' }
}

/** 需要在信息流里保持展开（不被折叠组吞掉）的事件 seq：每个"待批准"Monitor 最近一条 monitor_created / monitor_updated。 */
export function pendingApprovalSeqs(events: readonly { seq: number; kind: string; ref?: string }[], monitors: readonly MonitorView[]): Set<number> {
  const pending = new Set(monitors.filter((w) => !w.config.archived && !w.config.approved).map((w) => w.name))
  const latest = new Map<string, number>()
  for (const e of events) if ((e.kind === 'monitor_created' || e.kind === 'monitor_updated') && e.ref && pending.has(e.ref)) latest.set(e.ref, e.seq)
  return new Set(latest.values())
}
