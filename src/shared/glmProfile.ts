import type { CustomModelProvider } from './types'

/** 智谱 GLM 的 Anthropic 兼容端点（TK-189）：国内为默认。 */
export const GLM_ENDPOINTS = {
  cn: { label: '国内（open.bigmodel.cn）', baseUrl: 'https://open.bigmodel.cn/api/anthropic' },
  intl: { label: '国际（api.z.ai）', baseUrl: 'https://api.z.ai/api/anthropic' }
} as const
export type GlmEndpoint = keyof typeof GLM_ENDPOINTS

/** 预置 profile 的建议名称 */
export const GLM_PROFILE_NAME = 'glm'
/** 密钥变量：值存入加密密钥库（safeStorage），不进 settings.json */
export const GLM_SECRET_KEY = 'ANTHROPIC_AUTH_TOKEN'

/** 模型映射：haiku / sonnet → glm-4.7，opus → glm-5.3-flash，fable → glm-5.3（取自 coser 的 glm 配置） */
export const GLM_MODEL_MAP = {
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.7',
  ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3-flash',
  ANTHROPIC_DEFAULT_FABLE_MODEL: 'glm-5.3'
} as const

/**
 * glm 各型号 context 上限预填（按模型 id 前缀匹配，settings.contextWindow.models 可覆盖）。
 * 取自智谱定价页的"上下文"列（https://docs.bigmodel.cn/cn/guide/start/pricing）：glm-4.7 为 200K，glm-5.3 系列为 1M。用户可改。
 */
export const GLM_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  'glm-4.7': 200_000,
  'glm-5.3': 1_000_000
}

/** 第三方 profile 要清掉的、可能和 GLM 冲突的变量（不含 profile 自己要设置的）。 */
const GLM_CLEAR = ['ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_OAUTH_TOKEN']

/** "智谱 GLM" 预置模板：非敏感 env + 模型映射 + 密钥变量名。 */
export function glmProfileTemplate(endpoint: GlmEndpoint = 'cn'): CustomModelProvider {
  return {
    set: {
      ANTHROPIC_BASE_URL: GLM_ENDPOINTS[endpoint].baseUrl,
      API_TIMEOUT_MS: '3000000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ...GLM_MODEL_MAP
    },
    clear: [...GLM_CLEAR],
    secretKeys: [GLM_SECRET_KEY]
  }
}

/** profile 的模型映射里是否用到了 glm 型号 */
export const usesGlmModels = (set: Record<string, string>): boolean => Object.values(set).some((v) => v.toLowerCase().startsWith('glm-'))

/**
 * 把 glm 型号的 context 上限预填进 settings.contextWindow（只补缺失的前缀，已有的值不动，用户可在 settings.json 里改）。
 * 返回新的 contextWindow；没有需要补的返回 undefined（不必写设置）。
 */
export function withGlmContextWindows(current: { default?: number; extended?: number; models?: Record<string, number> } | undefined): { default?: number; extended?: number; models: Record<string, number> } | undefined {
  const models = { ...current?.models }
  let changed = false
  for (const [prefix, limit] of Object.entries(GLM_CONTEXT_WINDOWS)) {
    if (models[prefix] === undefined) {
      models[prefix] = limit
      changed = true
    }
  }
  return changed ? { ...current, models } : undefined
}
