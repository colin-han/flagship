import { useLayoutEffect, useRef, useState } from 'react'
import { useTimelineView } from './context'

/** 长内容先显示开头几行，点一下在原地展开（高度见 42-timeline.css 的 .clamp）。 */
export function Clamp({ children }: { children: React.ReactNode }): React.JSX.Element {
  const { hold } = useTimelineView()
  const ref = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [long, setLong] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = (): void => {
      const limit = parseFloat(getComputedStyle(el).getPropertyValue('--clamp-lines')) * parseFloat(getComputedStyle(el).lineHeight)
      // 只多出一两行时不值得折叠
      setLong(el.scrollHeight > limit * 1.3)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure) // 图片、图表加载后变高
    for (const c of el.children) ro.observe(c)
    ro.observe(el)
    return () => ro.disconnect()
  }, [children])
  const toggle = (): void => {
    hold()
    setOpen(!open)
  }
  const folded = long && !open
  return (
    <>
      <div
        ref={ref}
        className={`clamp${folded ? ' clamped' : ''}`}
        onClick={(e) => {
          // 折叠着的点正文任意处都展开；链接、按钮照常，正在选文字时不展开
          if (folded && !(e.target as HTMLElement).closest('a, button, input, textarea') && (window.getSelection()?.toString() ?? '') === '') toggle()
        }}
      >
        {children}
      </div>
      {long ? (
        <button type="button" className="link-btn clamp-toggle" data-testid="clamp-toggle" aria-expanded={open} onClick={toggle}>
          {open ? '收起' : '展开全文'}
        </button>
      ) : null}
    </>
  )
}
