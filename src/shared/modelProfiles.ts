/**
 * 模型 Profile（TK-278，docs/requirements/model-profiles.md）：全局多组模型配置，项目引用后一键切换多会话模型。
 * 会话可绑定槽位（跟随 Profile 切换，模型与 modelProvider 都按槽位解析）或写死模型（不受影响）。
 * 纯类型与解析逻辑，主进程、渲染进程共用；不含任何凭据。
 */
import type { WorkerTier } from './dispatchRules'

/** 固定 6 个槽位，与角色对应（D-51 q1 选 A）；watcher 不新增槽位，从这 6 个里选。 */
export const MODEL_SLOTS = ['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'] as const
export type ModelSlot = (typeof MODEL_SLOTS)[number]

export const isModelSlot = (v: unknown): v is ModelSlot => typeof v === 'string' && (MODEL_SLOTS as readonly string[]).includes(v)

/** 一个槽位的规格：模型（别名或完整 id）+ 可选的 modelProvider（缺省沿用会话自身的 modelProvider，用户 2026-11-22 补充）。 */
export interface ModelSlotSpec {
  model: string
  modelProvider?: string
}

/** profile 名 → 6 个槽位的规格；settings.json 的 `modelProfiles`。 */
export type ModelProfiles = Record<string, Record<ModelSlot, ModelSlotSpec>>

/** 绑定 worker-* 槽位的 worker，档位由槽位直接决定（不经模型推断，D-51）。 */
export const SLOT_TIER: Partial<Record<ModelSlot, WorkerTier>> = { 'worker-high': 'H', 'worker-middle': 'M', 'worker-low': 'L' }

/** 槽位对应的角色（界面展示）。 */
export const SLOT_LABEL: Record<ModelSlot, string> = {
  plan: 'architect',
  triage: 'triage / task-manager',
  reviewer: 'reviewer',
  'worker-high': 'H 档 worker（1–2 级）',
  'worker-middle': 'M 档 worker（2–4 级）',
  'worker-low': 'L 档 worker（4–5 级）'
}

/** 槽位 → 档位标签（worker-* 槽位显示，其余返回 undefined）。 */
export const slotTierLabel = (slot: ModelSlot): string | undefined => {
  const t = SLOT_TIER[slot]
  return t === undefined ? undefined : ({ H: 'H 档', M: 'M 档', L: 'L 档' } as const)[t]
}

const MODEL_NAME_RE = /^[A-Za-z0-9][\w.:[\]-]{0,99}$/
const PROFILE_NAME_MAX = 100

/** 校验并规范化 modelProfiles（settings.json 加载与界面 / MCP 保存共用）：每组 6 槽位齐全、model 合法、modelProvider 可空。不合法抛出带路径的错误。 */
export function normalizeModelProfiles(raw: unknown, prefix = 'modelProfiles'): ModelProfiles {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${prefix} 必须是对象（profile 名 → 槽位规格）`)
  const out: ModelProfiles = {}
  for (const [name, slots] of Object.entries(raw as Record<string, unknown>)) {
    const trimmed = name.trim()
    if (trimmed === '' || trimmed.length > PROFILE_NAME_MAX) throw new Error(`${prefix} 的 profile 名不能为空且不超过 ${PROFILE_NAME_MAX} 个字符`)
    if (typeof slots !== 'object' || slots === null || Array.isArray(slots)) throw new Error(`${prefix}.${name} 必须是对象`)
    const rec = slots as Record<string, unknown>
    const filled: Record<ModelSlot, ModelSlotSpec> = {} as Record<ModelSlot, ModelSlotSpec>
    for (const slot of MODEL_SLOTS) {
      const spec = rec[slot]
      if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) throw new Error(`${prefix}.${name}.${slot} 必须是 { model, modelProvider? }`)
      const model = String((spec as Record<string, unknown>)['model'] ?? '').trim()
      if (!MODEL_NAME_RE.test(model)) throw new Error(`${prefix}.${name}.${slot}.model 不是合法的模型名`)
      const envRaw = (spec as Record<string, unknown>)['modelProvider']
      // 空串 / 纯空白 / null / undefined = 留空（沿用会话自身配置）；写了别的类型才算不合法
      const env = typeof envRaw === 'string' && envRaw.trim() !== '' ? envRaw.trim() : undefined
      if (envRaw !== undefined && envRaw !== null && typeof envRaw !== 'string') throw new Error(`${prefix}.${name}.${slot}.modelProvider 必须是非空Model Provider 名（留空 = 沿用会话自身配置）`)
      if (env !== undefined && env.length > PROFILE_NAME_MAX) throw new Error(`${prefix}.${name}.${slot}.modelProvider 必须是非空Model Provider 名（留空 = 沿用会话自身配置）`)
      filled[slot] = env === undefined ? { model } : { model, modelProvider: env }
    }
    const extra = Object.keys(rec).filter((k) => !isModelSlot(k))
    if (extra.length > 0) throw new Error(`${prefix}.${name} 有未知槽位：${extra.join('、')}（固定 6 个：${MODEL_SLOTS.join(' / ')}）`)
    out[trimmed] = filled
  }
  return out
}

export interface SessionRuntimeResolution {
  model: string
  modelProvider: string
  /** 回退 / 沿用说明（时间线与界面提示用）；undefined = 按槽位解析成功或未绑定槽位 */
  fallback?: string
}

/**
 * 解析会话的有效模型与 modelProvider（docs/requirements/model-profiles.md「解析与回退」）：
 * - 未绑定槽位：按配置原样（现状行为）；
 * - 绑定槽位但项目未引用 / 引用的 profile 不存在 / 槽位缺失：模型回退到 cfg.model 并说明；
 * - 槽位指定 modelProvider 且存在：覆盖；槽位未指定或引用的 modelProvider 不存在：沿用会话自身 modelProvider（后者说明）。
 * 解析出的模型别名仍按解析出的 modelProvider 的 ANTHROPIC_DEFAULT_*_MODEL 映射（正交叠加，由调用方继续处理）。
 */
export function resolveSessionRuntime(
  session: { profileSlot?: ModelSlot; model: string; modelProvider: string },
  opts: { profiles: ModelProfiles | undefined; projectProfile: string | undefined; modelProviderExists: (name: string) => boolean }
): SessionRuntimeResolution {
  const { profileSlot, model, modelProvider } = session
  if (!profileSlot) return { model, modelProvider }
  const name = opts.projectProfile
  const profile = name !== undefined ? opts.profiles?.[name] : undefined
  if (name === undefined) return { model, modelProvider, fallback: '项目未引用模型 Profile，已回退到会话自带模型' }
  if (!profile) return { model, modelProvider, fallback: `引用的模型 Profile ${name} 不存在，已回退到会话自带模型` }
  const spec = profile[profileSlot]
  if (!spec || spec.model.trim() === '') return { model, modelProvider, fallback: `Profile ${name} 的槽位 ${profileSlot} 缺模型，已回退到会话自带模型` }
  if (spec.modelProvider === undefined) return { model: spec.model, modelProvider }
  if (!opts.modelProviderExists(spec.modelProvider)) {
    return { model: spec.model, modelProvider, fallback: `槽位引用的 Model Provider ${spec.modelProvider} 不存在，沿用会话自身 modelProvider` }
  }
  return { model: spec.model, modelProvider: spec.modelProvider }
}
