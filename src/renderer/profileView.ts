import type { AppSettings, CustomModelProvider } from '@shared/types'
import { GLM_ENDPOINTS } from '@shared/glmProfile'

/** 模型档位 → 环境变量名（第三方 profile 的模型映射）。 */
const TIERS: ReadonlyArray<readonly [string, string]> = [
  ['haiku', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'],
  ['sonnet', 'ANTHROPIC_DEFAULT_SONNET_MODEL'],
  ['opus', 'ANTHROPIC_DEFAULT_OPUS_MODEL'],
  ['fable', 'ANTHROPIC_DEFAULT_FABLE_MODEL']
]

/** Model Provider 的展示信息（TK-192）：官方 Claude / 第三方分组、端点域名、模型映射。 */
export interface ProfileInfo {
  name: string
  kind: 'official' | 'third'
  /** 第三方的类型名，如"智谱 GLM（国内）"；官方为"官方 Claude" */
  label: string
  /** 第三方端点域名 */
  host?: string
  /** 左栏小标识：GLM 模板为 `GLM`，其他第三方为 `第三方` */
  badge?: string
  /** 模型映射，如 haiku → glm-4.7（按档位去重合并见 {@link mappingText}） */
  mapping: Array<{ tier: string; model: string }>
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

const GLM_HOSTS = new Map<string, string>(Object.values(GLM_ENDPOINTS).map((e) => [hostOf(e.baseUrl) ?? '', e.label.startsWith('国内') ? '国内' : '国际']))

/** 端点域名是不是 Anthropic 官方（没设置端点也算官方）。 */
const isAnthropicHost = (host: string | undefined): boolean => host === undefined || host === 'anthropic.com' || host.endsWith('.anthropic.com')

/**
 * 判定一个 profile：内置 profile 与没有自定义端点（或端点在 anthropic.com）的自定义 profile 归"官方 Claude"；
 * 设置了第三方 `ANTHROPIC_BASE_URL` 的归"第三方"，域名命中智谱端点时认作"智谱 GLM（国内 / 国际）"。
 */
export function profileInfoOf(name: string, custom: Record<string, CustomModelProvider> | undefined): ProfileInfo {
  const p = custom?.[name]
  const host = hostOf(p?.set.ANTHROPIC_BASE_URL)
  if (!p || isAnthropicHost(host)) return { name, kind: 'official', label: '官方 Claude', mapping: [] }
  const glm = host === undefined ? undefined : GLM_HOSTS.get(host)
  const mapping = TIERS.flatMap(([tier, key]) => (p.set[key] ? [{ tier, model: p.set[key] }] : []))
  return { name, kind: 'third', label: glm ? `智谱 GLM（${glm}）` : '第三方', host, badge: glm ? 'GLM' : '第三方', mapping }
}

/** 模型映射的简短文本：相同模型的档位合并，如 `haiku / sonnet → glm-4.7；opus → glm-5.3-flash；fable → glm-5.3`。没有映射返回空串。 */
export function mappingText(info: Pick<ProfileInfo, 'mapping'>): string {
  const byModel = new Map<string, string[]>()
  for (const { tier, model } of info.mapping) byModel.set(model, [...(byModel.get(model) ?? []), tier])
  return [...byModel].map(([model, tiers]) => `${tiers.join(' / ')} → ${model}`).join('；')
}

/** profile 的一行说明（下拉选项与选中提示用）：`智谱 GLM（国内） · open.bigmodel.cn`。 */
export const profileDescription = (info: ProfileInfo): string => (info.kind === 'third' ? [info.label, info.host].filter(Boolean).join(' · ') : info.label)

/** 把 profile 名分成"官方 Claude"与"第三方"两组（组内保持传入顺序）。 */
export function groupProfiles(names: readonly string[], custom: Record<string, CustomModelProvider> | undefined): { official: ProfileInfo[]; third: ProfileInfo[] } {
  const infos = names.map((n) => profileInfoOf(n, custom))
  return { official: infos.filter((i) => i.kind === 'official'), third: infos.filter((i) => i.kind === 'third') }
}

/** 从设置里取自定义 profile 表（设置未载入时为 undefined）。 */
export const customProfilesOf = (settings: Pick<AppSettings, 'modelProviders'> | undefined): Record<string, CustomModelProvider> | undefined => settings?.modelProviders
