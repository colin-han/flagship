import type { SleepGuardInfo } from '@shared/types'

export interface SleepGuardView {
  /** 左栏底部的小图标 */
  icon: string
  title: string
}

/** 阻止休眠生效时的 ☕ 提示；没有生效返回 undefined。使用电池时补充合盖休眠的限制。 */
export function sleepGuardView(info: SleepGuardInfo | null): SleepGuardView | undefined {
  if (!info || !info.active) return undefined
  const lines = [`有 ${info.count} 个未完成任务，已阻止系统空闲休眠`]
  if (info.onBattery) lines.push('当前使用电池：合盖仍会休眠，请接电源并外接显示器，或保持开盖')
  return { icon: '☕', title: lines.join('\n') }
}
