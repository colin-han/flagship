import { useLayoutEffect, type RefObject } from 'react'
import { pickFitFontSize } from './projectNameFit'

/**
 * 按可用宽度为项目名选字号（TK-416）。
 * 在布局阶段同步测量并写入 `text.style.fontSize`，不会先闪一下旧字号；
 * 容器宽度变化（拖宽左栏、收放、窗口缩放）时通过 ResizeObserver 重算。
 * `deps` 变化（切换项目、休眠徽标出现 / 消失）时同样重算。
 */
export function useFitProjectName(
  containerRef: RefObject<HTMLElement | null>,
  textRef: RefObject<HTMLElement | null>,
  deps: readonly unknown[],
): void {
  useLayoutEffect(() => {
    const container = containerRef.current
    const text = textRef.current
    if (!container || !text) return
    let lastWidth = -1
    const apply = (): void => {
      lastWidth = container.clientWidth
      const px = pickFitFontSize((candidate) => {
        text.style.fontSize = `${candidate}px`
        return text.scrollWidth <= text.clientWidth
      })
      text.style.fontSize = `${px}px`
    }
    apply()
    const observer = new ResizeObserver(() => {
      if (container.clientWidth !== lastWidth) apply()
    })
    observer.observe(container)
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deps 由调用方列出（切换项目 / 徽标变化时重算）
  }, deps)
}
