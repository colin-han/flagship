import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const MARGIN = 8

/**
 * 贴着某个元素弹出的浮层（TK-570：改动弹框、对比基准下拉）：固定定位、不超出窗口；
 * Esc 只关浮层（捕获阶段拦下，详情面板不跟着关），点浮层和锚点以外的地方关闭。
 */
export function FloatingPanel({ anchor, onClose, className, label, testid, children, onPointerEnter, onPointerLeave }: {
  anchor: HTMLElement
  onClose(): void
  className: string
  label: string
  testid: string
  children: ReactNode
  onPointerEnter?(): void
  onPointerLeave?(): void
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    const place = (): void => {
      const a = anchor.getBoundingClientRect()
      const el = ref.current
      if (!el) return
      const { offsetWidth: w, offsetHeight: h } = el
      const below = a.bottom + 4
      const top = below + h + MARGIN <= window.innerHeight ? below : Math.max(MARGIN, a.top - h - 4)
      setPos({ left: Math.max(MARGIN, Math.min(a.left, window.innerWidth - w - MARGIN)), top })
    }
    place()
    // 锚点所在区域滚动或窗口缩放时跟着走（TK-617）
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [anchor, children])
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      e.preventDefault()
      onClose()
    }
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node
      if (!ref.current?.contains(t) && !anchor.contains(t)) onClose()
    }
    window.addEventListener('keydown', onKey, true)
    document.addEventListener('mousedown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      document.removeEventListener('mousedown', onDown, true)
    }
  }, [anchor, onClose])
  return createPortal(
    <div ref={ref} className={`topic-float ${className}`} role="dialog" aria-label={label} data-testid={testid} style={pos ?? { left: 0, top: 0, visibility: 'hidden' }} onPointerEnter={onPointerEnter} onPointerLeave={onPointerLeave}>
      {children}
    </div>,
    anchor.closest(':fullscreen') ?? document.body
  )
}
