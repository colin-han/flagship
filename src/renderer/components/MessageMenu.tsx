import { useMemo, useState } from 'react'
import { entryBody, type TimelineEntry } from '@shared/timeline'
import { copyableBody } from '@flagship/board-core'
import { useStore } from '../store'
import { markdownToPlainText, messageMenuItems, type MessageMenuAction } from '../messageMenu'
import { useLabel } from '../useNames'
import { PopMenu, type PopMenuItem } from './PopMenu'
import { monitorRef } from './labels'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * 时间线消息的右键菜单（TK-301）：只汇集已有功能（拷贝、回复、移到其他项目、重新发送、打开详情 / 会话），
 * 点击后的行为与行内入口一致。"移到其他项目…"在菜单内展开成其他已打开项目的列表。
 */
export function MessageMenu({
  anchor,
  extra,
  event,
  moved,
  canMove,
  resendable,
  issueKey,
  quote,
  onAckIssue,
  onReply,
  onClose
}: {
  anchor: { x: number; y: number }
  /** 放在最前面的项（右键点在图上时的「复制图片」） */
  extra?: PopMenuItem[]
  event: TimelineEntry
  moved: boolean
  canMove: boolean
  resendable: boolean
  /** 告警的问题标识（本机看板 TK-28）：有它且是 error / notice 才有「知道了，以后不提醒」 */
  issueKey?: string
  /** 在详情面板里打开的 */
  quote: boolean
  /** 点了「知道了」后的界面即时反馈：该行立即改为非告警显示 */
  onAckIssue?(): void
  onReply(e: TimelineEntry): void
  onClose(): void
}): React.JSX.Element {
  const sessions = useStore((s) => s.sessions)
  const monitors = useStore((s) => s.monitors)
  const openDetail = useStore((s) => s.openDetail)
  const select = useStore((s) => s.select)
  const resend = useStore((s) => s.resendInput)
  const reportError = useStore((s) => s.reportError)
  const labelOf = useLabel()
  // null = 主菜单；数组 = 项目列表（移到其他项目）
  const [projects, setProjects] = useState<Array<{ slug: string; name: string }> | null>(null)

  const copy = (text: string): void => {
    navigator.clipboard.writeText(text).catch((e: unknown) => reportError(`拷贝失败：${errMsg(e)}`))
  }
  const run = (a: MessageMenuAction): void => {
    switch (a.type) {
      case 'copy-text':
        return copy(markdownToPlainText(copyableBody(entryBody(event))))
      case 'copy-markdown':
        return copy(copyableBody(entryBody(event)))
      case 'reply':
        return onReply(event)
      case 'resend':
        return void resend(event.seq)
      case 'open-ref':
        return openDetail(a.ref)
      case 'open-session':
        return monitors.some((m) => m.name === a.name) ? openDetail(monitorRef(a.name)) : select(a.name)
      case 'move':
        return
      case 'detach-follow-up':
        return void window.flagship.detachFollowUp(event.seq).catch((e: unknown) => reportError(`移出会话失败：${errMsg(e)}`))
      case 'ack-issue':
        // 「知道了，以后不提醒」（本机看板 TK-28）：主进程记下该 issueKey（之后的重复报告不再 error），本行立即改为非告警显示
        onAckIssue?.()
        if (issueKey !== undefined) window.flagship.acknowledgeIssue(issueKey).catch((e: unknown) => reportError(`标记已知晓失败：${errMsg(e)}`))
        return
    }
  }
  const startMove = (): void => {
    window.flagship
      .listOpenProjects()
      .then((r) => setProjects(r.others.map((o) => ({ slug: o.slug, name: o.name }))))
      .catch((e: unknown) => {
        onClose()
        reportError(`读取项目列表失败：${errMsg(e)}`)
      })
  }
  const move = (slug: string, name: string): void => {
    if (!window.confirm(`把这条消息移到「${name}」？这里会标记为已移走，已转发的收件人会收到作废通知。`)) return
    window.flagship.moveUserInput(event.seq, slug).catch((e: unknown) => reportError(`移动失败：${errMsg(e)}`))
  }

  const items = useMemo<PopMenuItem[]>(() => {
    if (projects !== null) {
      if (projects.length === 0) return [{ key: 'none', label: '没有其他已打开的项目', onClick: () => undefined }]
      return projects.map((p) => ({ key: `p:${p.slug}`, label: `→ ${p.name}`, onClick: () => move(p.slug, p.name), testId: 'message-menu-move-target' }))
    }
    const own: PopMenuItem[] = messageMenuItems({ event: { ...event, text: entryBody(event) }, moved, canMove, resendable, sessionNames: [...sessions.map((s) => s.name), ...monitors.map((m) => m.name)], labelOf: (n) => labelOf(n).text, issueKey, quote }).map((it) => ({
      key: it.key,
      label: it.label,
      separator: it.separator,
      testId: `message-menu-${it.key}`,
      keepOpen: it.action.type === 'move',
      onClick: () => (it.action.type === 'move' ? startMove() : run(it.action))
    }))
    return [...(extra ?? []), ...own]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, extra?.length, event, moved, canMove, resendable, sessions, monitors, issueKey, quote])

  return <PopMenu anchor={anchor} items={items} onClose={onClose} />
}
