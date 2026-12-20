/**
 * 模型 Profile（TK-278，docs/requirements/model-profiles.md）：全局多组模型配置，项目引用后一键切换多会话模型。
 * 会话可绑定槽位（跟随 Profile 切换，模型与 modelProvider 都按槽位解析）或写死模型（不受影响）。
 * 纯类型与解析逻辑，主进程、渲染进程共用；不含任何凭据。
 */
import type { WorkerTier } from './dispatchRules'
import type { SmartResolution } from './smartProfiles'
import { CONTEXT_LIMIT_MAX, CONTEXT_LIMIT_MIN, slotContextLimitOf } from './contextLimit'

/** 固定 6 个槽位，与角色对应（D-51 q1 选 A）；Monitor 不新增槽位，从这 6 个里选。 */
export const MODEL_SLOTS = ['plan', 'triage', 'reviewer', 'worker-high', 'worker-middle', 'worker-low'] as const
export type ModelSlot = (typeof MODEL_SLOTS)[number]

export const isModelSlot = (v: unknown): v is ModelSlot => typeof v === 'string' && (MODEL_SLOTS as readonly string[]).includes(v)

/** 一个槽位的规格：模型（别名或完整 id）+ 必填的 modelProvider（用户 2026-11-23 补充：绑定槽位的会话不再选 provider，由槽位决定）+ 可选的 context 上限（TK-59）。 */
export interface ModelSlotSpec {
  model: string
  modelProvider: string
  /**
   * 槽位的 context 上限（tokens，TK-59 / D-9）：触达时由 Claude Code 自动压缩。
   * 省略 = 缺省 {@link DEFAULT_SLOT_CONTEXT_LIMIT}（400k）；0 = 不限；其余为 CONTEXT_LIMIT_MIN–CONTEXT_LIMIT_MAX 的整数。
   */
  contextLimit?: number
}

/** 新建 Profile 槽位的默认 provider。 */
export const DEFAULT_SLOT_PROVIDER = 'claude-official'
/** Profile 无法解析时回退用的 provider（模型回退到 app 默认模型）。 */
export const FALLBACK_PROVIDER = 'claude-official'

/** 哨兵值（TK-332）：槽位的 modelProvider 取它 = 使用默认 Model Provider；项目的 modelProfile 取它 = 使用默认 Profile。 */
export const USE_DEFAULT = '@default'
/** 默认 Model Provider 的缺省值（settings.defaultModelProvider 未设置时）。 */
export const DEFAULT_MODEL_PROVIDER = 'claude-official'
/** provider / profile 命名以 @ 开头保留给哨兵值。 */
export const isReservedName = (name: string): boolean => name.trim().startsWith('@')

/** profile 名 → 6 个槽位的规格；settings.json 的 `modelProfiles`。 */
export type ModelProfiles = Record<string, Record<ModelSlot, ModelSlotSpec>>

/** 绑定 worker-* 槽位的 worker，档位由槽位直接决定（不经模型推断，D-51）。 */
export const SLOT_TIER: Partial<Record<ModelSlot, WorkerTier>> = { 'worker-high': 'H', 'worker-middle': 'M', 'worker-low': 'L' }

/** 槽位对应的角色（界面展示）。 */
export const SLOT_LABEL: Record<ModelSlot, string> = {
  plan: 'architect',
  triage: 'triage / task-manager',
  reviewer: 'reviewer',
  'worker-high': 'H 档 worker',
  'worker-middle': 'M 档 worker',
  'worker-low': 'L 档 worker'
}

/** 槽位 → 档位标签（worker-* 槽位显示，其余返回 undefined）。 */
export const slotTierLabel = (slot: ModelSlot): string | undefined => {
  const t = SLOT_TIER[slot]
  return t === undefined ? undefined : ({ H: 'H 档', M: 'M 档', L: 'L 档' } as const)[t]
}

const MODEL_NAME_RE = /^[A-Za-z0-9][\w.:[\]-]{0,99}$/
const PROFILE_NAME_MAX = 100

/** 校验并规范化 modelProfiles（settings.json 加载与界面 / MCP 保存共用）：每组 6 槽位齐全、model 合法、modelProvider 必填、contextLimit 合法（TK-59）。不合法抛出带路径的错误。 */
export function normalizeModelProfiles(raw: unknown, prefix = 'modelProfiles'): ModelProfiles {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${prefix} 必须是对象（profile 名 → 槽位规格）`)
  const out: ModelProfiles = {}
  for (const [name, slots] of Object.entries(raw as Record<string, unknown>)) {
    const trimmed = name.trim()
    if (trimmed === '' || trimmed.length > PROFILE_NAME_MAX) throw new Error(`${prefix} 的 profile 名不能为空且不超过 ${PROFILE_NAME_MAX} 个字符`)
    if (isReservedName(trimmed)) throw new Error(`${prefix} 的 profile 名不能以 @ 开头（保留给「使用默认」）：${trimmed}`)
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
      // contextLimit（TK-59）：省略 = 缺省 400k；0 = 不限；其余为 100k–1M 的整数 token 数
      const limitRaw = (spec as Record<string, unknown>)['contextLimit']
      if (limitRaw !== undefined) {
        if (typeof limitRaw !== 'number' || !Number.isInteger(limitRaw)) throw new Error(`${prefix}.${name}.${slot}.contextLimit 必须是整数 token 数`)
        if (limitRaw !== 0 && (limitRaw < CONTEXT_LIMIT_MIN || limitRaw > CONTEXT_LIMIT_MAX)) {
          throw new Error(`${prefix}.${name}.${slot}.contextLimit 必须是 0（不限）或 ${CONTEXT_LIMIT_MIN / 1000}k–${CONTEXT_LIMIT_MAX / 1000}M 的 token 数`)
        }
      }
      filled[slot] = { model, modelProvider: provider, ...(limitRaw !== undefined ? { contextLimit: limitRaw as number } : {}) }
    }
    const extra = Object.keys(rec).filter((k) => !isModelSlot(k))
    if (extra.length > 0) throw new Error(`${prefix}.${name} 有未知槽位：${extra.join('、')}（固定 6 个：${MODEL_SLOTS.join(' / ')}）`)
    out[trimmed] = filled
  }
  return out
}

/** 默认值上下文：解析 @default 用（TK-332）。 */
export interface ModelDefaults {
  /** 默认 Profile 名（settings.defaultModelProfile）；未设置 = undefined */
  profile?: string | undefined
  /** 默认 Model Provider（settings.defaultModelProvider）；未设置按 {@link DEFAULT_MODEL_PROVIDER} */
  provider?: string | undefined
  /** 智能 Profile（TK-333）：定义与当前已确认的静态 Profile；缺省 = 没有智能 Profile */
  smart?: SmartResolution | undefined
}

/** 项目引用解析成实际 Profile 名：@default → 默认 Profile（未设置返回 undefined）。 */
export function effectiveProfileName(projectProfile: string | undefined, defaults: ModelDefaults | undefined): string | undefined {
  return projectProfile === USE_DEFAULT ? defaults?.profile : projectProfile
}

/** 项目实际使用的智能 Profile（TK-333）：引用（含经 @default）解析出的名字是智能 Profile 时返回它，否则 undefined。 */
export function smartProfileOf(projectProfile: string | undefined, defaults: ModelDefaults | undefined): string | undefined {
  const name = effectiveProfileName(projectProfile, defaults)
  return name !== undefined && defaults?.smart?.profiles[name] !== undefined ? name : undefined
}

/** 槽位 provider 解析成实际 provider 名：@default → 默认 provider。 */
export function effectiveSlotProvider(provider: string, defaults: ModelDefaults | undefined): string {
  return provider === USE_DEFAULT ? (defaults?.provider ?? DEFAULT_MODEL_PROVIDER) : provider
}

export interface SessionRuntimeResolution {
  model: string
  modelProvider: string
  /**
   * 槽位的 context 上限（TK-59）：槽位解析成功时带出（缺省 400k 已应用，0 = 不限）；
   * 未绑定槽位 / 回退到默认模型时不带（回退的会话按不限处理，写死模型的会话没设也不限）。
   */
  contextLimit?: number
  /** 回退说明（时间线与界面提示用）；undefined = 按槽位解析成功或未绑定槽位 */
  fallback?: string
  /** 使用的智能 Profile 还没有确认当前网络（TK-333）：会话不得启动，值为智能 Profile 名（此时 model / modelProvider 只是占位） */
  awaitingNetwork?: string
  /** 经智能 Profile 解析时：智能 Profile 名（界面「当前生效」说明用） */
  viaSmart?: string
}

/**
 * 解析会话的有效模型与 modelProvider（docs/requirements/model-profiles.md「解析与回退」）：
 * - 未绑定槽位（写死模型）：按配置原样；
 * - 绑定槽位：模型与 provider 都取项目引用的 Profile 的该槽位，不再使用会话自身的 model / modelProvider（它们只在切回「写死模型」时作初始值）；
 * - 项目引用 @default 先解析成默认 Profile，槽位 provider 为 @default 再解析成默认 provider（TK-332，可叠加）；
 * - 解析出的 Profile 是智能 Profile 时，按当前已确认的网络取静态 Profile；未确认返回 awaitingNetwork，会话不得启动（TK-333）；
 * - 项目未引用 / 引用的 Profile 不存在 / 槽位缺模型 / 槽位引用的 provider 不存在 / 默认值未设置：回退到 app 默认模型 + claude-official，并给出说明。
 * - 槽位解析成功时带出槽位的 context 上限（`contextLimit`，缺省 400k、0 = 不限）；回退时不带（TK-59，回退的会话按不限处理）。
 * 解析出的模型别名仍按解析出的 modelProvider 的 ANTHROPIC_DEFAULT_*_MODEL 映射（正交叠加，由调用方继续处理）。
 */
export function resolveSessionRuntime(
  session: { profileSlot?: ModelSlot; model: string; modelProvider: string },
  opts: { profiles: ModelProfiles | undefined; projectProfile: string | undefined; modelProviderExists: (name: string) => boolean; defaultModel: string; defaults?: ModelDefaults }
): SessionRuntimeResolution {
  const { profileSlot, model, modelProvider } = session
  if (!profileSlot) return { model, modelProvider }
  const fallbackTo = (why: string): SessionRuntimeResolution => ({ model: opts.defaultModel, modelProvider: FALLBACK_PROVIDER, fallback: `${why}，已回退到默认模型 ${opts.defaultModel} + ${FALLBACK_PROVIDER}` })
  const ref = opts.projectProfile
  if (ref === undefined) return fallbackTo('项目未引用模型 Profile')
  const viaDefault = ref === USE_DEFAULT
  let name = effectiveProfileName(ref, opts.defaults)
  if (name === undefined) return fallbackTo('项目使用默认 Profile，但未设置默认 Profile')
  // 智能 Profile（TK-333）：按当前已确认的网络取静态 Profile；未确认时会话不得启动
  const smart = opts.defaults?.smart
  let viaSmart: string | undefined
  if (smart?.profiles[name] !== undefined) {
    viaSmart = name
    const confirmed = smart.confirmed[name]
    if (confirmed === undefined) return { model: opts.defaultModel, modelProvider: FALLBACK_PROVIDER, awaitingNetwork: name }
    name = confirmed
  }
  // 经智能 Profile 解析：结果带上 viaSmart，回退说明注明静态 Profile 是按当前网络选用的
  const withVia = (r: SessionRuntimeResolution): SessionRuntimeResolution => (viaSmart === undefined ? r : { ...r, viaSmart })
  const smartFallback = (why: string): SessionRuntimeResolution => withVia(fallbackTo(viaSmart ? `${why}（智能 Profile ${viaSmart} 按当前网络选用）` : why))
  const profile = opts.profiles?.[name]
  if (!profile) return smartFallback(viaDefault && !viaSmart ? `项目使用的默认模型 Profile ${name} 不存在` : `引用的模型 Profile ${name} 不存在`)
  const spec = profile[profileSlot]
  if (!spec || spec.model.trim() === '') return smartFallback(`Profile ${name} 的槽位 ${profileSlot} 缺模型`)
  const provider = effectiveSlotProvider(spec.modelProvider ?? '', opts.defaults)
  if (!provider || !opts.modelProviderExists(provider)) {
    return smartFallback(spec.modelProvider === USE_DEFAULT ? `Profile ${name} 的槽位 ${profileSlot} 使用默认 Model Provider，但默认 Model Provider ${provider} 不存在` : `Profile ${name} 的槽位 ${profileSlot} 引用的 Model Provider ${provider} 不存在`)
  }
  return withVia({ model: spec.model, modelProvider: provider, contextLimit: slotContextLimitOf(spec) })
}

/**
 * 新建项目预检要探测凭据的 modelProvider：所选 Profile 六个槽位实际会解析到的 provider（去重，按槽位顺序），
 * 回退的槽位按回退结果（claude-official）算；项目未引用 Profile 时全部回退。预检据此逐个探测，与创建后各会话真正用到的 provider 一致。
 */
export function preflightProviders(opts: { profiles: ModelProfiles | undefined; projectProfile: string | undefined; modelProviderExists: (name: string) => boolean; defaults?: ModelDefaults }): string[] {
  const out: string[] = []
  for (const slot of MODEL_SLOTS) {
    // 只关心解析出的 provider；回退时的模型无关，defaultModel 给空串即可
    const { modelProvider } = resolveSessionRuntime({ profileSlot: slot, model: '', modelProvider: '' }, { ...opts, defaultModel: '' })
    if (!out.includes(modelProvider)) out.push(modelProvider)
  }
  return out
}
