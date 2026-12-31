import { occupiesWorker } from '@flagship/board-core'
import type { Task } from '@shared/types'

/** 打回卡片 / 右栏打回标签只在任务仍处于"被打回待处理"阶段显示（rejected，或负责人正在 in_progress 处理）。 */
export function showsRejection(t: Task): boolean {
  return t.lastRejection !== undefined && occupiesWorker(t)
}
