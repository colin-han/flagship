import { useLayoutEffect, type RefObject } from 'react'

/**
 * 根分组标题常驻（TK-698）：滚动容器里的根分组标题（带 selector 的元素）在任何滚动位置都可见。
 * 滚过去的依次叠在顶部，还没滚到的依次叠在底部，顺序不变；偏移按实际显示的标题数量与高度算，不写死。
 * 不监听滚动事件：只在 DOM 结构、显示状态、标题尺寸变化时重算。
 */
export function layoutStickyHeads(container: HTMLElement, selector: string, pinnedSelector?: string): void {
  const heads = [...container.querySelectorAll<HTMLElement>(selector)]
  const pinned = pinnedSelector === undefined ? null : container.querySelector<HTMLElement>(pinnedSelector)
  const pad = getComputedStyle(container)
  // 用带小数的实际高度（不用 offsetHeight 取整）：取整后偏移会差出零点几像素，固定标题之间露出缝（TK-719）
  const topBase = parseFloat(pad.paddingTop) + (pinned?.getBoundingClientRect().height ?? 0)
  const bottomBase = parseFloat(pad.paddingBottom)
  const heights = heads.map((h) => h.getBoundingClientRect().height)
  let top = topBase
  heads.forEach((h, i) => {
    h.style.top = `${top}px`
    top += heights[i]
  })
  let bottom = bottomBase
  for (let i = heads.length - 1; i >= 0; i--) {
    heads[i].style.bottom = `${bottom}px`
    bottom += heights[i]
  }
  // 键盘聚焦 / scrollIntoView 时，目标行不能被固定的标题盖住
  container.style.scrollPaddingTop = `${top}px`
  container.style.scrollPaddingBottom = `${bottom}px`
}

/** 挂到滚动容器上：DOM 或显示状态变了、标题尺寸变了就重算。 */
export function useStickyRootHeads(ref: RefObject<HTMLElement | null>, selector: string, pinnedSelector?: string): void {
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return
    const observed = new Set<Element>()
    const ro = new ResizeObserver(() => run())
    const watchHeads = (): void => {
      for (const h of el.querySelectorAll(selector)) {
        if (observed.has(h)) continue
        observed.add(h)
        ro.observe(h)
      }
    }
    const run = (): void => {
      layoutStickyHeads(el, selector, pinnedSelector)
      watchHeads()
      // 顶部固定的元素（右栏页签栏）高度变了也要重算（TK-719）
      const pinned = pinnedSelector === undefined ? null : el.querySelector(pinnedSelector)
      // border-box：内边距变化不改变 content-box 尺寸，默认的 content-box 观察不到页签栏变高
      if (pinned !== null) ro.observe(pinned, { box: 'border-box' })
    }
    const mo = new MutationObserver(run)
    mo.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class'] })
    ro.observe(el)
    run()
    return () => {
      mo.disconnect()
      ro.disconnect()
    }
  }, [ref, selector, pinnedSelector])
}

/** 分组内容露出至少这么高才算「在可视区」；内容本身不足一行的按全部露出算（TK-698）。 */
const ROW_PX = 20

/** 可视区（滚动容器里，顶部与底部固定标题之间）与分组内容的位置（视口坐标）。 */
export interface HeadGeometry {
  visTop: number
  visBottom: number
  contentTop: number
  contentBottom: number
}

export type RootHeadAction = { kind: 'expand' } | { kind: 'collapse' } | { kind: 'scroll'; delta: number }

/** 分组内容在可视区里露出至少一行（或全部露出）。只露一条边不算。 */
export function contentVisible(g: HeadGeometry): boolean {
  const need = Math.min(ROW_PX, g.contentBottom - g.contentTop)
  const shown = Math.min(g.contentBottom, g.visBottom) - Math.max(g.contentTop, g.visTop)
  return shown >= need - 0.5
}

/**
 * 点击根分组标题的动作（纯函数）：已折叠 → 展开；已展开且内容不在可视区 → 只滚动，
 * 让第一行贴在顶部固定标题下方（滚不到的滚到能到的最远处，由浏览器夹住）；已展开且在可视区 → 折叠。
 * 没有内容（几何未知）按在可视区处理。
 */
export function rootHeadAction(expanded: boolean, g: HeadGeometry | undefined): RootHeadAction {
  if (!expanded) return { kind: 'expand' }
  if (g === undefined || contentVisible(g)) return { kind: 'collapse' }
  return { kind: 'scroll', delta: g.contentTop - g.visTop }
}

/** 最近的可滚动祖先（滚动容器）。 */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY
    if (o === 'auto' || o === 'scroll') return p
  }
  return null
}

/** 可视区：容器内容边（去掉内边距）与顶部、底部的固定元素之内。只在点击时读一次。 */
function bandOf(container: HTMLElement, heads: HTMLElement[]): { visTop: number; visBottom: number } {
  const cr = container.getBoundingClientRect()
  const pad = getComputedStyle(container)
  let visTop = cr.top + parseFloat(pad.paddingTop)
  let visBottom = cr.bottom - parseFloat(pad.paddingBottom)
  for (const el of container.children) {
    if (el instanceof HTMLElement && !el.classList.contains('root-head') && getComputedStyle(el).position === 'sticky') {
      visTop = Math.max(visTop, el.getBoundingClientRect().bottom)
    }
  }
  // 固定标题按 DOM 顺序叠在顶部、倒序叠在底部：被固定住的（位置在可视区边缘）才占用可视区
  for (const h of heads) {
    const r = h.getBoundingClientRect()
    if (r.top <= visTop + 0.5) visTop = Math.max(visTop, r.bottom)
  }
  for (const h of [...heads].reverse()) {
    const r = h.getBoundingClientRect()
    if (r.bottom >= visBottom - 0.5) visBottom = Math.min(visBottom, r.top)
  }
  return { visTop, visBottom }
}

/** 标题后面、下一个根标题之前的内容（不含标题本身与包着根标题的容器）的位置。 */
function contentOf(head: HTMLElement, container: HTMLElement): { top: number; bottom: number } | undefined {
  const all = [...container.querySelectorAll<HTMLElement>('*')]
  let top = Infinity
  let bottom = -Infinity
  for (let j = all.indexOf(head) + 1; j < all.length; j++) {
    const el = all[j]
    if (el.classList.contains('root-head')) break
    if (head.contains(el) || el.querySelector('.root-head') !== null) continue
    const r = el.getBoundingClientRect()
    if (r.height <= 0) continue
    top = Math.min(top, r.top)
    bottom = Math.max(bottom, r.bottom)
  }
  return top === Infinity ? undefined : { top, bottom }
}

function geometryOf(head: HTMLElement, container: HTMLElement): HeadGeometry | undefined {
  const heads = [...container.querySelectorAll<HTMLElement>('.root-head')].filter((h) => h.getBoundingClientRect().height > 0)
  const content = contentOf(head, container)
  if (content === undefined) return undefined
  return { ...bandOf(container, heads), contentTop: content.top, contentBottom: content.bottom }
}

/**
 * 点击（或键盘触发）根分组标题（TK-698）：按 rootHeadAction 决定展开、折叠或只滚动。
 * 滚动不改变折叠状态；展开后内容不在可视区时，顺带滚出来。
 */
export function activateRootHead(head: HTMLElement, expanded: boolean, toggle: () => void): void {
  const container = scrollerOf(head)
  const action = rootHeadAction(expanded, container === null ? undefined : geometryOf(head, container))
  if (action.kind === 'collapse') return toggle()
  if (action.kind === 'expand') {
    toggle()
    // 展开后等 React 提交，再按新的内容位置滚出来（只滚动，不再折叠）
    requestAnimationFrame(() => {
      const c = scrollerOf(head)
      const g = c === null ? undefined : geometryOf(head, c)
      if (c !== null && g !== undefined && !contentVisible(g)) c.scrollTop += g.contentTop - g.visTop
    })
    return
  }
  if (container !== null) container.scrollTop += action.delta
}

/** 从根分组标题里的按钮触发：找到外层的 `.root-head`（没有则用按钮本身）。 */
export function activateRootHeadFrom(button: HTMLElement, expanded: boolean, toggle: () => void): void {
  activateRootHead(button.closest<HTMLElement>('.root-head') ?? button, expanded, toggle)
}
