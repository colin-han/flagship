import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { createFollowGate } from '../../timelineFollow'

/** 离底部这么近就算在底部 */
const NEAR_BOTTOM = 40
/** 平滑滚动最长多久；期间不做任何位置修正，免得打断它 */
const GLIDE_MS = 1000

export interface TimelineScroll {
  /** 停在底部、跟着新消息走 */
  following(): boolean
  /** 焦点在时间线里的表单上 */
  editing(): boolean
  toBottom(): void
  /** 接下来由用户或跳转决定位置，不跟着底部走 */
  release(): void
  /** 滚到某一行 */
  reveal(el: HTMLElement, o: { smooth: boolean; block: ScrollLogicalPosition }): void
  menuOpened(): void
  menuClosed(): void
}

/**
 * 时间线的滚动（docs/requirements/unified-timeline.md §12）：在底部时跟着新消息走；
 * 否则内容怎么增减，看得到的第一行都留在原处。list 是时间线本身，scrollerRef 是包着它的滚动区（详情里上面还有正文等内容）。
 */
export function useTimelineScroll(scrollerRef: React.RefObject<HTMLElement | null>, listRef: React.RefObject<HTMLElement | null>, o: { startAtBottom: boolean; onMove(up: boolean): void }): TimelineScroll {
  const st = useRef({ stick: o.startAtBottom, rows: [] as { key: string; top: number }[], top: 0, up: false, glide: undefined as ReturnType<typeof setTimeout> | undefined })
  const gate = useRef(createFollowGate())
  const onMove = useRef(o.onMove)
  useLayoutEffect(() => {
    onMove.current = o.onMove
  })

  const editing = useCallback((): boolean => {
    const a = document.activeElement
    return a instanceof HTMLElement && listRef.current?.contains(a) === true && a.closest('[data-testid="discussion-form"]') !== null
  }, [listRef])

  const capture = useCallback((): void => {
    const el = scrollerRef.current
    if (!el || !listRef.current) return
    const box = el.getBoundingClientRect()
    const rows: { key: string; top: number }[] = []
    for (const r of listRef.current.querySelectorAll<HTMLElement>('[data-row]')) {
      const b = r.getBoundingClientRect()
      if (b.top > box.bottom) break
      if (b.bottom > box.top) rows.push({ key: r.dataset.row as string, top: b.top - box.top })
    }
    st.current.rows = rows
    st.current.top = el.scrollTop
  }, [scrollerRef, listRef])

  const settle = useCallback((): void => {
    const el = scrollerRef.current
    const s = st.current
    if (!el || s.glide !== undefined) return
    // 刚滚过、滚动事件还没送达时，这一段是用户要滚的，不能拉回去
    const scrolled = el.scrollTop - s.top
    if (scrolled <= -1) s.up = true
    if (scrolled <= -1 && el.scrollHeight - el.scrollTop - el.clientHeight >= NEAR_BOTTOM) s.stick = gate.current.stickAfterScroll(s.stick, false)
    if (s.stick && !editing() && gate.current.allowsScroll()) el.scrollTop = el.scrollHeight
    else {
      for (const r of s.rows) {
        const now = listRef.current?.querySelector<HTMLElement>(`[data-row="${r.key}"]`)
        if (!now) continue
        const moved = now.getBoundingClientRect().top - el.getBoundingClientRect().top - (r.top - scrolled)
        if (Math.abs(moved) >= 1) el.scrollTop += moved
        break
      }
    }
    capture()
  }, [scrollerRef, listRef, editing, capture])

  const measure = useCallback((): void => {
    const el = scrollerRef.current
    if (!el) return
    const up = st.current.up || el.scrollTop < st.current.top
    st.current.up = false
    st.current.stick = gate.current.stickAfterScroll(st.current.stick, el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM)
    capture()
    onMove.current(up)
  }, [scrollerRef, capture])

  // 每次重新排版之后；图片、图表加载或展开折叠改变高度时由 ResizeObserver 触发
  useLayoutEffect(settle)
  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    const onScroll = (): void => {
      if (st.current.glide === undefined) measure()
    }
    const onEnd = (): void => {
      if (st.current.glide === undefined) return
      clearTimeout(st.current.glide)
      st.current.glide = undefined
      measure()
    }
    el.addEventListener('scroll', onScroll)
    el.addEventListener('scrollend', onEnd)
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(settle)
    ro?.observe(el)
    for (const c of el.children) ro?.observe(c)
    if (listRef.current) ro?.observe(listRef.current)
    const state = st.current
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('scrollend', onEnd)
      ro?.disconnect()
      clearTimeout(state.glide)
      state.glide = undefined
    }
  }, [scrollerRef, listRef, settle, measure])

  return useMemo(() => {
    const toBottom = (): void => {
      const el = scrollerRef.current
      if (!el) return
      st.current.stick = true
      el.scrollTop = el.scrollHeight
      measure()
    }
    return {
      following: () => st.current.stick && !editing(),
      editing,
      toBottom,
      release: () => {
        st.current.stick = false
        // 变化排版完后再看实际停在哪里
        requestAnimationFrame(() => requestAnimationFrame(() => st.current.glide === undefined && measure()))
      },
      reveal: (el, { smooth, block }) => {
        st.current.stick = false
        if (smooth) {
          clearTimeout(st.current.glide)
          st.current.glide = setTimeout(() => {
            st.current.glide = undefined
            measure()
          }, GLIDE_MS)
        }
        el.scrollIntoView({ block, behavior: smooth ? 'smooth' : 'auto' })
        if (!smooth) measure()
      },
      menuOpened: () => gate.current.pause(),
      menuClosed: () => {
        if (gate.current.resume(st.current.stick)) toBottom()
      }
    }
  }, [scrollerRef, editing, measure])
}
