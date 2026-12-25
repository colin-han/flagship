import { useNow } from '../../useNow'
import { useStore } from '../../store'
import { quotaQueuedText } from '@shared/quota'
import type { InputStatus } from '@shared/inputStatus'
import type { ConfigTarget } from '@shared/types'
import { adjustSuffix, routeBadges, shortTarget, type Route } from '../../routing'
import { useTimelineView } from './context'

/** 输入下方的处理状态行（D-96 M3）：已转交 / 处理中 / 已回复（点击滚动到回应）/ 已转成 D-n（点击打开详情）。 */
export function InputStatusLine({ status }: { status: InputStatus }): React.JSX.Element {
  const slug = useStore((s) => s.currentSlug)
  const openDetail = useStore((s) => s.openDetail)
  const { jumpTo } = useTimelineView()
  const who = shortTarget(status.target, slug)
  const common = { 'data-testid': 'input-status', 'data-status': status.kind, title: `${who}：${STATUS_TITLE[status.kind]}` } as const
  const jump = (s: { seq: number; ref?: string }): void => (s.ref === undefined ? jumpTo(s.seq) : openDetail(s.ref))
  if (status.kind === 'replied') {
    return (
      <button type="button" className="input-status state-replied" {...common} onClick={() => jump(status)}>
        ✓ {who} 已回复 ↓
      </button>
    )
  }
  if (status.kind === 'processing') {
    return (
      <button type="button" className="input-status state-working" {...common} onClick={() => jump(status)}>
        ⏳ {who} 处理中 ↓
      </button>
    )
  }
  if (status.kind === 'created') {
    const ref = status.ref
    return (
      <button type="button" className="input-status state-created" {...common} onClick={() => openDetail(ref)}>
        ✓ 已转成 {ref}
      </button>
    )
  }
  return (
    <div className={`input-status state-${status.kind}`} {...common}>
      {status.kind === 'busy' ? `✓ 已送达，${who} 正在忙` : status.kind === 'working' ? `⏳ ${who} 处理中…` : `→ ${who} · 已转交`}
    </div>
  )
}

const STATUS_TITLE: Record<InputStatus['kind'], string> = { routed: '已转交，等待处理', working: '收件人正忙，还没有给出回应', busy: '消息已写进会话，收件人做完当前这一步就会读到', processing: '只先回了一句，还没给结果，点击跳到那句话', replied: '已回复，点击跳到回应', created: '已转成讨论 / 任务，点击打开' }

/** 当前项目是否打开了「消息直达 Architect」（TK-555）。 */
export const useDirectMode = (): boolean => useStore((s) => s.projects.find((p) => p.slug === s.currentSlug)?.directToArchitect === true)

export function RouteBadges({
  seq,
  mentions,
  configTargets,
  routes,
  pending,
  undelivered
}: {
  seq: number
  mentions?: string[]
  configTargets?: ConfigTarget[]
  routes: Route[]
  pending: boolean
  undelivered: boolean
}): React.JSX.Element | null {
  const slug = useStore((s) => s.currentSlug)
  const resend = useStore((s) => s.resendInput)
  const direct = useDirectMode()
  const notSent = direct ? '超过 2 分钟没有送达，会话可能还没准备好' : '超过 2 分钟没有被转发，triage 可能没有处理'
  const badges = routeBadges(mentions, routes, undelivered)
  const architect = useStore((s) => s.sessions.find((x) => x.role === 'architect')?.name)
  // triage 所属账号限额中、这条输入还没转发：它在待投递队列里排队，额度恢复后按序补送（TK-296）
  const triageQuota = useStore((s) => s.sessions.find((x) => x.role === 'triage')?.quota)
  const now = useNow()
  const queuedBadge =
    pending && routes.length === 0 && triageQuota ? (
      <span className="route-badge queued" data-testid="route-queued" title="triage 所属账号限额中，消息已进入队列，额度恢复后按顺序补送">
        {quotaQueuedText(triageQuota, now)}
      </span>
    ) : null
  // 没有 @ 指名也没有转发：沿用原来的"分诊中…"/"未送达"；超时未转发的输入（含 @ 指名的）都可重新发送。
  if (badges.length === 0) {
    if (queuedBadge) return <span className="route-badges">{queuedBadge}</span>
    if (undelivered) {
      return (
        <span className="route-badges">
          <span className="route-badge undelivered" title={notSent}>
            未送达
          </span>
          <button type="button" className="btn small" onClick={() => void resend(seq)}>
            重新发送
          </button>
        </span>
      )
    }
    return pending ? <span className="route-badge pending">{direct ? '送达中…' : '分诊中…'}</span> : null
  }
  const stuck = routes.length === 0 && undelivered && !queuedBadge
  return (
    <span className="route-badges">
      {queuedBadge}
      {badges.map((b) => (
        <span
          key={`${b.state}:${b.target}`}
          className={`route-badge state-${b.state}`}
          title={b.state === 'pending' ? (direct ? '正在送达' : '已 @ 指名，等 triage 转发后确认') : b.state === 'undelivered' ? notSent : b.summary}
        >
          → {shortTarget(b.target, slug)}
          {b.target === architect ? adjustSuffix(configTargets) : ''}
          {b.state === 'pending' ? (direct ? '（送达中）' : '（待确认）') : b.state === 'undelivered' ? '（未送达）' : ''}
        </span>
      ))}
      {stuck ? (
        <button type="button" className="btn small" onClick={() => void resend(seq)}>
          重新发送
        </button>
      ) : null}
    </span>
  )
}

/** 消息角落里的所属对象，点击打开详情并定位到这条消息。 */
export function ObjectTags({ objects, seq }: { objects: readonly string[]; seq: number }): React.JSX.Element | null {
  const openObject = useStore((s) => s.openObject)
  if (objects.length === 0) return null
  return (
    <span className="object-tags">
      {objects.map((o) => (
        <button key={o} type="button" className="object-tag" data-testid="object-tag" title={`打开 ${o} 并定位到这条消息`} onClick={() => openObject(o, seq)}>
          {o}
        </button>
      ))}
    </span>
  )
}
