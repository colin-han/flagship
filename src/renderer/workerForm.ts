import { CONTEXT_LIMIT_PRESETS } from '@shared/contextLimit'
import { MODEL_PRESETS } from '@shared/modelName'
import { isWorker } from '@shared/roles'
import { MODEL_SLOTS, SLOT_LABEL, SLOT_TIER, slotTierLabel, type ModelSlot } from '@shared/modelProfiles'
import type { ProjectConfig, SessionConfig } from '@shared/types'

export { MODEL_SLOTS, SLOT_LABEL, slotTierLabel }
export type { ModelSlot }

/** 槽位绑定模式（TK-278）：跟随 Profile 槽位 / 写死模型。 */
export const SLOT_MODE = '__slot__'
export const FIXED_MODE = '__fixed__'

/** 已绑定的槽位（null = 写死）→ 表单的模式与选中值。 */
export function slotModeOf(slot: ModelSlot | null | undefined): { mode: string; slot: ModelSlot | '' } {
  return slot === undefined || slot === null ? { mode: FIXED_MODE, slot: '' } : { mode: SLOT_MODE, slot }
}

/** 绑定 worker-* 槽位时档位由槽位直接决定（表单隐藏档位选择）。 */
export const slotDecidesTier = (slot: ModelSlot | undefined): boolean => slot !== undefined && SLOT_TIER[slot] !== undefined

export { MODEL_PRESETS }
export const CUSTOM_MODEL = '__custom__'
/** 与 main 侧 ipc.ts 的模型名校验保持一致：不能以 - 开头，避免被当作 claude 的选项。 */
const MODEL_RE = /^[A-Za-z0-9][\w.:[\]-]{0,99}$/

/** 下拉选择 + 自定义输入 → 最终模型名；非法返回 undefined。 */
export function resolveModel(choice: string, custom: string): string | undefined {
  const model = choice === CUSTOM_MODEL ? custom.trim() : choice
  return MODEL_RE.test(model) ? model : undefined
}

/** 已有模型名对应的下拉选项（非预设值落在"自定义"；在"用过的自定义模型"列表里的直接选中该项，TK-217）。 */
export function modelChoiceOf(model: string, recentCustomModels?: readonly string[]): { choice: string; custom: string } {
  const inRecent = recentCustomModels?.includes(model) ?? false
  return (MODEL_PRESETS as readonly string[]).includes(model) || inRecent ? { choice: model, custom: '' } : { choice: CUSTOM_MODEL, custom: model }
}

/** context 上限下拉：不限 / 常用档位 / 自定义（TK-95）。 */
export const LIMIT_NONE = '__none__'
export const LIMIT_CUSTOM = '__custom__'
/** 槽位哨兵（本机看板 TK-61）：绑定槽位的会话选它 = 不设会话自己的上限，跟随 Profile 槽位的上限（缺省 400k）。 */
export const LIMIT_SLOT = '__slot__'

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

/** 会话详情里哪些 worker 专属内容要显示：infra 会话（triage / reviewer 等）不取任务、不可删除。 */
export function sessionDetailSections(config: Pick<SessionConfig, 'role' | 'kind'> | undefined): { tier: boolean; currentTask: boolean; remove: boolean } {
  const worker = config !== undefined && isWorker(config)
  return { tier: worker, currentTask: worker, remove: worker }
}
