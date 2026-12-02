import { resolveSessionRuntime, type ModelDefaults, type ModelProfiles } from '@shared/modelProfiles'
import type { SessionConfig } from '@shared/types'
import type { NetworkStateView } from '@shared/ipc'

/** 解析会话生效 provider 所需的设置与网络状态（与主进程 resolveSessionRuntime 的输入一致）。 */
export interface ProviderContext {
  projectProfile: string | undefined
  profiles: ModelProfiles | undefined
  builtinProviders: readonly string[] | undefined
  customProviders: Readonly<Record<string, unknown>> | undefined
  defaultModel: string
  defaults: ModelDefaults
}

/** 与 WorkerConfigForm 一致：智能 Profile 的定义取设置，已确认的静态 Profile 取网络状态。 */
export function modelDefaultsOf(opts: { defaultProfile?: string | undefined; defaultProvider?: string | undefined; smartProfiles?: NonNullable<ModelDefaults['smart']>['profiles']; net: NetworkStateView | null }): ModelDefaults {
  return {
    profile: opts.defaultProfile,
    provider: opts.defaultProvider,
    smart: {
      profiles: opts.smartProfiles ?? {},
      confirmed: Object.fromEntries(Object.entries(opts.net?.confirmed ?? {}).map(([k, c]) => [k, c.staticProfile]))
    }
  }
}

/**
 * 会话实际生效的 modelProvider（TK-376）：绑定槽位时按项目引用的 Profile 解析（会话自身的 modelProvider 不再生效），
 * 写死模型时就是会话自身的值。智能 Profile 还没确认网络（awaitingNetwork）时返回 undefined，不显示占位的 provider。
 */
export function effectiveProviderOf(cfg: SessionConfig, ctx: ProviderContext): string | undefined {
  const r = resolveSessionRuntime(cfg, {
    profiles: ctx.profiles,
    projectProfile: ctx.projectProfile,
    modelProviderExists: (n) => (ctx.builtinProviders ?? []).includes(n) || Object.hasOwn(ctx.customProviders ?? {}, n),
    defaultModel: ctx.defaultModel,
    defaults: ctx.defaults
  })
  return r.awaitingNetwork === undefined ? r.modelProvider : undefined
}
