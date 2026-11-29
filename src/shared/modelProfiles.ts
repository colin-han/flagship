/**
 * 模型 Profile（TK-278，docs/requirements/model-profiles.md）：全局多组模型配置，项目引用后一键切换多会话模型。
 * 会话可绑定槽位（跟随 Profile 切换，模型与 modelProvider 都按槽位解析）或写死模型（不受影响）。
 * 纯类型与解析逻辑，主进程、渲染进程共用；不含任何凭据。
 */
import type { WorkerTier } from './dispatchRules'

/** 固定 6 个槽位，与角色对应（D-51 q1 选 A）；Monitor 不新增槽位，从这 6 个里选。 */
export const MODEL_SLOTS = ['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'] as const
export type ModelSlot = (typeof MODEL_SLOTS)[number]

export const isModelSlot = (v: unknown): v is ModelSlot => typeof v === 'string' && (MODEL_SLOTS as readonly string[]).includes(v)

/** 一个槽位的规格：模型（别名或完整 id）+ 必填的 modelProvider（用户 2026-11-23 补充：绑定槽位的会话不再选 provider，由槽位决定）。 */
export interface ModelSlotSpec {
  model: string
  modelProvider: string
}

/** 新建 Profile 槽位的默认 provider。 */
export const DEFAULT_SLOT_PROVIDER = 'claude-official'
/** Profile 无法解析时回退用的 provider（模型回退到 app 默认模型）。 */
export const FALLBACK_PROVIDER = 'claude-official'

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

/** 校验并规范化 modelProfiles（settings.json 加载与界面 / MCP 保存共用）：每组 6 槽位齐全、model 合法、modelProvider 必填。不合法抛出带路径的错误。 */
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
      if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) throw new Error(`${prefix}.${name}.${slot} 必须是 { model, modelProvider }`)
      const model = String((spec as Record<string, unknown>)['model'] ?? '').trim()
      if (!MODEL_NAME_RE.test(model)) throw new Error(`${prefix}.${name}.${slot}.model 不是合法的模型名`)
      const providerRaw = (spec as Record<string, unknown>)['modelProvider']
      const provider = typeof providerRaw === 'string' ? providerRaw.trim() : ''
      if (provider === '' || provider.length > PROFILE_NAME_MAX) throw new Error(`${prefix}.${name}.${slot}.modelProvider 必填：必须是非空的 Model Provider 名`)
      filled[slot] = { model, modelProvider: provider }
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
  /** 回退说明（时间线与界面提示用）；undefined = 按槽位解析成功或未绑定槽位 */
  fallback?: string
}

/**
 * 解析会话的有效模型与 modelProvider（docs/requirements/model-profiles.md「解析与回退」）：
 * - 未绑定槽位（写死模型）：按配置原样；
 * - 绑定槽位：模型与 provider 都取项目引用的 Profile 的该槽位，不再使用会话自身的 model / modelProvider（它们只在切回「写死模型」时作初始值）；
 * - 项目未引用 / 引用的 Profile 不存在 / 槽位缺模型 / 槽位引用的 provider 不存在：回退到 app 默认模型 + claude-official，并给出说明。
 * 解析出的模型别名仍按解析出的 modelProvider 的 ANTHROPIC_DEFAULT_*_MODEL 映射（正交叠加，由调用方继续处理）。
 */
export function resolveSessionRuntime(
  session: { profileSlot?: ModelSlot; model: string; modelProvider: string },
  opts: { profiles: ModelProfiles | undefined; projectProfile: string | undefined; modelProviderExists: (name: string) => boolean; defaultModel: string }
): SessionRuntimeResolution {
  const { profileSlot, model, modelProvider } = session
  if (!profileSlot) return { model, modelProvider }
  const fallbackTo = (why: string): SessionRuntimeResolution => ({ model: opts.defaultModel, modelProvider: FALLBACK_PROVIDER, fallback: `${why}，已回退到默认模型 ${opts.defaultModel} + ${FALLBACK_PROVIDER}` })
  const name = opts.projectProfile
  if (name === undefined) return fallbackTo('项目未引用模型 Profile')
  const profile = opts.profiles?.[name]
  if (!profile) return fallbackTo(`引用的模型 Profile ${name} 不存在`)
  const spec = profile[profileSlot]
  if (!spec || spec.model.trim() === '') return fallbackTo(`Profile ${name} 的槽位 ${profileSlot} 缺模型`)
  if (!spec.modelProvider || !opts.modelProviderExists(spec.modelProvider)) return fallbackTo(`Profile ${name} 的槽位 ${profileSlot} 引用的 Model Provider ${spec.modelProvider ?? ''} 不存在`)
  return { model: spec.model, modelProvider: spec.modelProvider }
}

/**
 * 新建项目预检要探测凭据的 modelProvider：所选 Profile 六个槽位实际会解析到的 provider（去重，按槽位顺序），
 * 回退的槽位按回退结果（claude-official）算；项目未引用 Profile 时全部回退。预检据此逐个探测，与创建后各会话真正用到的 provider 一致。
 */
export function preflightProviders(opts: { profiles: ModelProfiles | undefined; projectProfile: string | undefined; modelProviderExists: (name: string) => boolean }): string[] {
  const out: string[] = []
  for (const slot of MODEL_SLOTS) {
    // 只关心解析出的 provider；回退时的模型无关，defaultModel 给空串即可
    const { modelProvider } = resolveSessionRuntime({ profileSlot: slot, model: '', modelProvider: '' }, { ...opts, defaultModel: '' })
    if (!out.includes(modelProvider)) out.push(modelProvider)
  }
  return out
}
