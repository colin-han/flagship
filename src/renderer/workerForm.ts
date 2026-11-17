import { CONTEXT_LIMIT_PRESETS } from '@shared/contextLimit'
import { isWorker } from '@shared/roles'
import type { ProjectConfig, SessionConfig } from '@shared/types'

export const MODEL_PRESETS = ['haiku', 'sonnet', 'opus'] as const
export const CUSTOM_MODEL = '__custom__'
/** 与 main 侧 ipc.ts 的模型名校验保持一致：不能以 - 开头，避免被当作 claude 的选项。 */
const MODEL_RE = /^[A-Za-z0-9][\w.:[\]-]{0,99}$/

/** 下拉选择 + 自定义输入 → 最终模型名；非法返回 undefined。 */
export function resolveModel(choice: string, custom: string): string | undefined {
  const model = choice === CUSTOM_MODEL ? custom.trim() : choice
  return MODEL_RE.test(model) ? model : undefined
}

/** 已有模型名对应的下拉选项（非预设值落在"自定义"）。 */
export function modelChoiceOf(model: string): { choice: string; custom: string } {
  return (MODEL_PRESETS as readonly string[]).includes(model) ? { choice: model, custom: '' } : { choice: CUSTOM_MODEL, custom: model }
}

/** context 上限下拉：不限 / 常用档位 / 自定义（TK-95）。 */
export const LIMIT_NONE = '__none__'
export const LIMIT_CUSTOM = '__custom__'

/** 已有上限对应的下拉选项；非常用档位落在"自定义"（输入框以 k 为单位）。 */
export function contextLimitChoiceOf(limit: number | undefined): { choice: string; customK: string } {
  if (limit === undefined) return { choice: LIMIT_NONE, customK: '' }
  return (CONTEXT_LIMIT_PRESETS as readonly number[]).includes(limit) ? { choice: String(limit), customK: '' } : { choice: LIMIT_CUSTOM, customK: String(limit / 1000) }
}

/** 下拉 + 自定义输入（k tokens）→ 上限；不限返回 undefined；自定义输入不是正数返回 null（非法）。 */
export function resolveContextLimitChoice(choice: string, customK: string): number | undefined | null {
  if (choice === LIMIT_NONE) return undefined
  if (choice !== LIMIT_CUSTOM) return Number(choice)
  const k = Number(customK.trim())
  return Number.isFinite(k) && k > 0 ? Math.round(k * 1000) : null
}

export function sessionConfigOf(project: ProjectConfig | undefined, role: string): SessionConfig | undefined {
  return project?.sessions.find((s) => s.role === role)
}

/** 名单变化后的提示：其他会话读不到新名单，需要重启。 */
export function rosterChangedNotice(summary: string): string {
  return `${summary}。其他会话需重启才能看到新的团队名单。`
}

/** 会话详情里哪些 worker 专属内容要显示：infra 会话（triage / reviewer 等）不取任务、不可删除。 */
export function sessionDetailSections(config: Pick<SessionConfig, 'role' | 'kind'> | undefined): { taskFilter: boolean; currentTask: boolean; remove: boolean } {
  const worker = config !== undefined && isWorker(config)
  return { taskFilter: worker, currentTask: worker, remove: worker }
}
