import { isTaskUnsubmitted } from '@flagship/board-core'
import type { Task } from '@shared/types'

/** 用户可以在详情里让它「先等着」的状态：待派单、执行中、被打回。 */
export const canBlock = (t: Pick<Task, 'status'>): boolean => isTaskUnsubmitted(t)

/** 解析输入框里的话题号（逗号 / 空格 / 顿号分隔，D-n，大小写不敏感，去重）。 */
export function parseDiscussionIds(raw: string): string[] {
  const ids = raw
    .split(/[\s,，、;；]+/)
    .map((s) => s.trim().toUpperCase())
    .filter((s) => /^D-\d+$/.test(s))
  return [...new Set(ids)]
}
