import { createContext, useCallback, useEffect, useState } from 'react'
import { diagramPng } from '../diagramImage'
import { useStore } from '../store'

/** 外层已经有自己的右键菜单（时间线消息）：图不另弹菜单，由外层把「复制图片」放进它的菜单（TK-738）。 */
export const HostedDiagramMenu = createContext(false)

/** 右键的目标在图上时返回那张图。 */
export const diagramAt = (target: EventTarget): SVGSVGElement | null => (target as Element).closest('.mermaid-svg')?.querySelector('svg') ?? (target as Element).closest('.lightbox-svg')?.querySelector('svg') ?? null

/** 复制图片；成功后在右键处短暂显示「已复制图片」，失败经 reportError 提示。 */
export function useCopyDiagram(): { copy(svg: SVGSVGElement, at: { x: number; y: number }): void; hint: React.JSX.Element | null } {
  const reportError = useStore((s) => s.reportError)
  const [done, setDone] = useState<{ x: number; y: number } | null>(null)
  useEffect(() => {
    if (!done) return
    const t = setTimeout(() => setDone(null), 1500)
    return () => clearTimeout(t)
  }, [done])
  const copy = useCallback(
    (svg: SVGSVGElement, at: { x: number; y: number }): void => {
      diagramPng(svg)
        .then((png) => window.flagship.copyImage(png))
        .then(() => setDone({ ...at }))
        .catch((e: unknown) => reportError(`复制图片失败：${e instanceof Error ? e.message : String(e)}`))
    },
    [reportError]
  )
  return { copy, hint: done ? <span className="diagram-copied" role="status" style={{ left: done.x, top: done.y }}>已复制图片</span> : null }
}
