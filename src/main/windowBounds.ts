import type { WindowBounds, WindowRecord } from './store/appState'

export interface DisplayInfo {
  id: number
  /** 可用区域（去掉菜单栏 / Dock） */
  workArea: WindowBounds
}

const MIN_VISIBLE = 80

function overlap(a: WindowBounds, b: WindowBounds): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? w * h : 0
}

/** 窗口标题栏附近至少有一块可见区域落在某个显示器内，用户才抓得到它。 */
function reachable(b: WindowBounds, d: DisplayInfo): boolean {
  const strip: WindowBounds = { x: b.x, y: b.y, width: b.width, height: Math.min(b.height, 40) }
  const w = Math.min(strip.x + strip.width, d.workArea.x + d.workArea.width) - Math.max(strip.x, d.workArea.x)
  const h = Math.min(strip.y + strip.height, d.workArea.y + d.workArea.height) - Math.max(strip.y, d.workArea.y)
  return w >= MIN_VISIBLE && h >= Math.min(MIN_VISIBLE, 20)
}

/** 在 workArea 中居中，尺寸不超过 workArea。 */
function centered(size: { width: number; height: number }, d: DisplayInfo): WindowBounds {
  const width = Math.min(size.width, d.workArea.width)
  const height = Math.min(size.height, d.workArea.height)
  return {
    width,
    height,
    x: Math.round(d.workArea.x + (d.workArea.width - width) / 2),
    y: Math.round(d.workArea.y + (d.workArea.height - height) / 2)
  }
}

/**
 * 恢复窗口位置：保存的位置仍在现有显示器内（标题栏可抓取）就沿用；
 * 显示器已不存在或位置在屏幕外时，回落到主屏居中（尺寸不超过主屏可用区域）。
 * 保存时所在的显示器还在、但整体换了位置（如分辨率变化）时按交集最大的显示器判断。
 */
export function fitBounds(saved: Pick<WindowRecord, 'bounds' | 'displayId'>, displays: readonly DisplayInfo[], primary: DisplayInfo): WindowBounds {
  const b = saved.bounds
  const best = [...displays].sort((x, y) => overlap(b, y.workArea) - overlap(b, x.workArea))[0]
  if (best && overlap(b, best.workArea) > 0 && reachable(b, best)) {
    // 太大的窗口收进该显示器（保持位置不变，只截尺寸）。
    return {
      x: b.x,
      y: b.y,
      width: Math.min(b.width, best.workArea.width),
      height: Math.min(b.height, best.workArea.height)
    }
  }
  return centered(b, primary)
}
