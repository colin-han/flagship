import { effectiveSlotProvider, MODEL_SLOTS, SLOT_LABEL, USE_DEFAULT, type ModelDefaults, type ModelProfiles, type ModelSlot } from '@shared/modelProfiles'
import type { NetworkPrompt } from '@shared/ipc'

/**
 * 智能 Profile 网络确认框（TK-333）的展示逻辑：静态 Profile 的 6 个槽位预览、确认框标题与按钮文案。
 */

export interface SlotPreviewRow {
  slot: ModelSlot
  usedBy: string
  model: string
  /** 实际使用的 provider（@default 已解析）；provider 原值为 @default 时 viaDefault 为 true */
  provider: string
  viaDefault: boolean
}

export function slotPreview(profiles: ModelProfiles | undefined, name: string | undefined, defaults: ModelDefaults): SlotPreviewRow[] {
  const p = name === undefined ? undefined : profiles?.[name]
  if (!p) return []
  return MODEL_SLOTS.map((slot) => {
    const spec = p[slot]
    return { slot, usedBy: SLOT_LABEL[slot], model: spec.model, provider: effectiveSlotProvider(spec.modelProvider, defaults), viaDefault: spec.modelProvider === USE_DEFAULT }
  })
}

/** 确认框的形态：有映射且用户没点「改选」→ 直接确认；否则选择。 */
export type ConfirmMode = 'mapped' | 'choose'

export const modeOf = (prompt: NetworkPrompt, changing: boolean): ConfirmMode => (prompt.mapped !== undefined && !changing ? 'mapped' : 'choose')

/** 选择形态下拉的初始值：已有映射 → 映射；否则之前用的 → 第一个静态 Profile。 */
export function initialChoice(prompt: NetworkPrompt, staticNames: readonly string[]): string {
  for (const c of [prompt.mapped, prompt.previous]) if (c !== undefined && staticNames.includes(c)) return c
  return staticNames[0] ?? ''
}

export function confirmTitle(prompt: NetworkPrompt): string {
  return prompt.mapped !== undefined ? `网络已变化：智能 Profile ${prompt.smart} 将使用 ${prompt.mapped}` : `网络已变化：为智能 Profile ${prompt.smart} 选择静态 Profile`
}
