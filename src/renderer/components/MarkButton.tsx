import { useCallback, useEffect, useRef, useState } from 'react'
import type { DiffRow } from '@flagship/board-core'
import { DiffRowView } from './DiffRowView'
import { FloatingPanel } from './FloatingPanel'

export type MarkKind = 'added' | 'modified' | 'deleted'

const MARK_LABEL: Record<MarkKind, string> = { added: '新增的内容', modified: '修改过的内容', deleted: '这里删除了内容' }
/** 指针从标记移进弹框的宽限时间 */
const LEAVE_MS = 200

/**
 * 主题左侧的一个改动标记（TK-570）：新增 / 修改是色条，删除是小三角。
 * 悬停弹出修改前后对比、移开消失；点击（或键盘激活）固定，Esc 或点别处关闭。
 */
export function MarkButton({ kind, rows, style, className, focusable = true }: { kind: MarkKind; rows(): DiffRow[]; style?: React.CSSProperties; className?: string; focusable?: boolean }): React.JSX.Element {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [pinned, setPinned] = useState(false)
  const leave = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(leave.current), [])
  const close = useCallback((): void => {
    clearTimeout(leave.current)
    setAnchor(null)
    setPinned(false)
  }, [])
  const enter = (): void => clearTimeout(leave.current)
  const out = (): void => {
    if (pinned) return
    clearTimeout(leave.current)
    leave.current = setTimeout(close, LEAVE_MS)
  }
  return (
    <>
      <button
        type="button"
        className={`topic-mark topic-mark-${kind}${className ? ` ${className}` : ''}`}
        data-testid="topic-mark"
        data-kind={kind}
        style={style}
        tabIndex={focusable ? 0 : -1}
        aria-label={`${MARK_LABEL[kind]}，点击查看改动`}
        aria-expanded={anchor !== null}
        title={MARK_LABEL[kind]}
        onPointerEnter={(e) => {
          enter()
          setAnchor(e.currentTarget)
        }}
        onPointerLeave={out}
        onClick={(e) => {
          e.stopPropagation()
          if (pinned) return close()
          setAnchor(e.currentTarget)
          setPinned(true)
        }}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && e.stopPropagation()}
      />
      {anchor ? (
        <FloatingPanel anchor={anchor} onClose={close} className="topic-pop" label={MARK_LABEL[kind]} testid="topic-pop" onPointerEnter={enter} onPointerLeave={out}>
          <div className="qdiff-legend">{MARK_LABEL[kind]}</div>
          <div className="qdiff" data-testid="question-diff">
            {rows().map((row, k) => (
              <DiffRowView key={k} row={row} />
            ))}
          </div>
        </FloatingPanel>
      ) : null}
    </>
  )
}
