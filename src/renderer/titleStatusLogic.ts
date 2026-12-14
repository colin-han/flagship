import type { ReleaseState, UpdateState } from '@shared/ipc'
import type { ResourceSnapshot } from '@shared/resources'
import { LOCAL_COMPUTE } from '@shared/resources'
import { shouldWarnSigning, type SigningInfo } from '@shared/signing'
import type { AppLocationInfo, SystemLoadInfo } from '@shared/types'
import { describeRelease } from './releaseLogic'
import type { StatusBarView } from './resourceLogic'
import { describeUpdate, shortSha } from './updateLogic'

/**
 * 标题栏状态徽标（TK-498）：原来占整行的 6 类顶部横幅（资源 / 更新 / 发布 / 负载 / 签名 / 位置）合并成标题栏右侧的紧凑徽标。
 * 本文件只做纯逻辑：状态 → 徽标列表、徽标放不下时的合并；渲染与浮层见 components/TitleBarStatus.tsx。
 */

export type BadgeId = 'resource' | 'update' | 'release' | 'overload' | 'location' | 'signing'
/** info：进行中 / 信息类（中性色）；warn：需要留意（警示色）；error：失败（红色） */
export type BadgeTone = 'info' | 'warn' | 'error'

export interface StatusBadge {
  id: BadgeId
  tone: BadgeTone
  /** 徽标上的简短文字 */
  text: string
}

/** 徽标所在窗口的范围：项目主窗口显示全部；成本 / 总览窗口只显示 app 级提示（不含项目发布状态）。 */
export type StatusScope = 'app' | 'project'

export interface StatusInputs {
  scope: StatusScope
  update: UpdateState
  release: ReleaseState
  /** 资源状态条视图（statusBarView 的结果）与快照（用于算剩余时间）；共享状态为 null */
  resource: StatusBarView | null
  resourceSnapshot: ResourceSnapshot | null
  load: SystemLoadInfo | null
  signing: SigningInfo | null
  location: AppLocationInfo | null
  now: number
}

const MIN = 60_000

/** 「剩 25 分」「剩 2 时 5 分」 */
export function leftText(ms: number): string {
  const min = Math.max(0, Math.ceil(ms / MIN))
  if (min < 60) return `${min} 分`
  const h = Math.floor(min / 60)
  const m = min % 60
  return m === 0 ? `${h} 时` : `${h} 时 ${m} 分`
}

/** 资源徽标文字：让出中 / 独占中 · 剩 N / 即将到期 · 剩 N。 */
export function resourceBadgeText(view: StatusBarView, snap: ResourceSnapshot | null, now: number): string {
  const state = snap?.states.find((s) => s.resource === LOCAL_COMPUTE)
  const end = state?.windowEnd ? Date.parse(state.windowEnd) : null
  const left = end !== null && Number.isFinite(end) ? ` · 剩 ${leftText(end - now)}` : ''
  if (view.kind === 'yielding') return `资源让出中${left}`
  if (view.kind === 'expiring') return `独占即将到期${left}`
  return `独占中${left}`
}

/** 更新状态 → 徽标文字；idle 无徽标。 */
function updateBadgeText(state: UpdateState): string {
  switch (state.phase) {
    case 'idle':
      return ''
    case 'available':
      return '有新版本'
    case 'building':
      return state.hot ? `界面构建中 ${shortSha(state.head)}` : `${shortSha(state.head)} 构建中`
    case 'hotUpdated':
      return `界面已更新 v${state.version}`
    case 'installed':
      if (state.hot) return state.autoRestart ? '界面即将刷新' : '待刷新'
      return state.autoRestart ? '即将重启' : '待重启'
    case 'retrying':
      return '构建重试中'
    case 'failed':
      return '构建失败'
    case 'rolledBack':
      return '已回滚'
  }
}

function releaseBadgeText(state: ReleaseState): string {
  switch (state.phase) {
    case 'idle':
      return ''
    case 'available':
      return `待发布 ${state.ahead}`
    case 'releasing':
      return `发布中 ${state.level}`
    case 'done':
      return `已发布 v${state.version}`
    case 'failed':
      return '发布失败'
  }
}

const TONE_RANK: Record<BadgeTone, number> = { error: 0, warn: 1, info: 2 }

/** 全部徽标：严重的在前（同严重度保持固定顺序：资源、更新、发布、负载、位置、签名）。 */
export function buildBadges(i: StatusInputs): StatusBadge[] {
  const out: StatusBadge[] = []
  if (i.resource) out.push({ id: 'resource', tone: i.resource.kind === 'expiring' ? 'warn' : 'info', text: resourceBadgeText(i.resource, i.resourceSnapshot, i.now) })
  // blocked 只影响面板文案，不影响有没有徽标
  const upd = describeUpdate(i.update, false)
  if (upd) out.push({ id: 'update', tone: upd.tone === 'error' ? 'error' : 'info', text: updateBadgeText(i.update) })
  if (i.scope === 'project') {
    const rel = describeRelease(i.release)
    if (rel) out.push({ id: 'release', tone: rel.tone === 'error' ? 'error' : 'info', text: releaseBadgeText(i.release) })
  }
  if (i.load) out.push({ id: 'overload', tone: 'warn', text: `负载高 ${i.load.load}` })
  if (i.location && !i.location.official && i.location.message) out.push({ id: 'location', tone: 'warn', text: '非正式位置' })
  if (i.signing && shouldWarnSigning(i.signing)) out.push({ id: 'signing', tone: 'warn', text: '未稳定签名' })
  return out
    .map((b, idx) => ({ b, idx }))
    .sort((a, b) => TONE_RANK[a.b.tone] - TONE_RANK[b.b.tone] || a.idx - b.idx)
    .map((x) => x.b)
}

/** 单个徽标的最大宽度（与样式 `.titlebar-badge` 的 max-width 一致）与「⋯ N」按钮的宽度，用于估算放得下几个。 */
export const BADGE_WIDTH = 160
export const MORE_WIDTH = 56
const GAP = 6

export interface FittedBadges {
  visible: StatusBadge[]
  /** 放不下、合并进「⋯ N」的徽标 */
  overflow: StatusBadge[]
}

/** 按可用宽度（px）决定直接显示几个徽标，其余合并；width 未知（null）时全部显示。 */
export function fitBadges(badges: StatusBadge[], width: number | null): FittedBadges {
  if (width === null || badges.length * (BADGE_WIDTH + GAP) - GAP <= width) return { visible: badges, overflow: [] }
  const room = Math.max(0, Math.floor((width - MORE_WIDTH) / (BADGE_WIDTH + GAP)))
  return { visible: badges.slice(0, room), overflow: badges.slice(room) }
}
