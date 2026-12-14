/** 自绘窗口标题栏（TK-494）：主进程的窗口选项与渲染层 header 共用的尺寸常量。 */

/** header 高度（px） */
export const TITLE_BAR_HEIGHT = 38
/** macOS 红黄绿按钮左上角位置：x 为到窗口左边的距离，y 让约 14px 高的按钮在 header 里垂直居中 */
export const MAC_TRAFFIC_LIGHTS = { x: 14, y: 12 } as const
/** macOS：header 左侧给系统按钮留的宽度（px），全屏时按钮隐藏，不再留 */
export const MAC_CONTROLS_INSET = 78
/** 非 macOS：系统窗口按钮（titleBarOverlay）在窗口右侧占的宽度（px），header 右侧留白 */
export const OVERLAY_CONTROLS_WIDTH = 140
/** titleBarOverlay 的底色与符号色，与 header 背景（--bg-panel）及正文色（--text）一致 */
export const OVERLAY_COLORS = { color: '#151820', symbolColor: '#d4d7dd' } as const

/** header 显示的内容：有标题（项目名 / 成本 / 总览）显示「- 标题」，没有只显示「Flagship」。 */
export function titleBarText(title: string | undefined, appName: string): string {
  const t = title?.trim()
  return t ? `- ${t}` : appName
}
