import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { copyableBody } from '@flagship/board-core'
import { entryBody, type TimelineQuery } from '@shared/timeline'
import { useStore } from '../../store'
import { Timeline, type TimelineHandle } from './Timeline'

interface Props {
  scope: string
  query: TimelineQuery
  scrollerRef: React.RefObject<HTMLElement | null>
  start?: 'bottom' | 'stay' | { no: number }
  /** 把一条消息引用进下面的输入框 */
  onReply(text: string): void
  onRevision?(before: number): void
  empty?: React.ReactNode
}

/** 详情面板里的时间线：处理后退时恢复位置、从标签点进来时定位。 */
export const DetailTimeline = forwardRef<TimelineHandle, Props>(function DetailTimeline({ scope, start = 'bottom', onReply, ...rest }, ref) {
  const slug = useStore((s) => s.currentSlug) ?? ''
  const inner = useRef<TimelineHandle>(null)
  const jump = useStore((s) => (s.detailJump?.object === scope ? s.detailJump.seq : null))
  // 后退 / 前进时位置由 useDetailScrollMemory 恢复；要定位到某条时由下面跳过去
  const [from] = useState(() => (useStore.getState().detailNav.restore || jump !== null ? 'stay' : start))
  useImperativeHandle(ref, () => ({
    jumpTo: (seq, o) => inner.current?.jumpTo(seq, o),
    jumpToNo: (no, o) => inner.current?.jumpToNo(no, o),
    toBottom: () => inner.current?.toBottom()
  }), [])
  useEffect(() => {
    if (jump === null) return
    useStore.getState().clearDetailJump()
    inner.current?.jumpTo(jump, { smooth: false })
  }, [jump])
  return (
    <Timeline
      ref={inner}
      slug={slug}
      scope={scope}
      start={from}
      onReply={(e) => {
        const no = scope.startsWith('TK-') ? e.objects?.find((o) => o.object === scope)?.no : undefined
        onReply(`${no === undefined ? '' : `#${no} `}${copyableBody(entryBody(e))}`)
      }}
      {...rest}
    />
  )
})
