/**
 * 建项目助手的运行配置（TK-20）：按「系统默认 Model Profile」的 plan 槽位解析模型与 Model Provider
 * （助手的职责是读仓库、给项目配置建议，对应 Architect 一档），复用普通会话同一套解析
 * （resolveSessionRuntime）与 `--settings` 生成（buildSettings）。
 * 纯函数：profiles / defaults / 会话环境由调用方（appController）每次拉起进程时现取，
 * 默认 Profile 修改后下一次拉起即用新配置，已在运行的助手进程不受影响。
 */
import { USE_DEFAULT, resolveSessionRuntime, type ModelDefaults, type ModelProfiles, type ModelSlot } from '../../shared/modelProfiles'
import { buildSettings, providerExists, resolveProfile } from '../session/modelProvider'

/** 助手进程一次拉起所用的运行配置。 */
export interface SetupRuntimeConfig {
  /** 写进 `--model`（回退时 = app 默认模型） */
  model?: string
  /** 写进 `--settings` 的 JSON（有 Model Provider 时，与普通会话同一套）；回退时不带（行为与不设 Profile 时一致） */
  settings?: string
  /** 回退说明（解析结果里的 fallback 原文；聊天里提示一行） */
  fallback?: string
  /** 默认 Profile 是尚未确认网络的智能 Profile（值为智能 Profile 名）：不得用占位配置启动，等网络确认后再拉起 */
  awaitingNetwork?: string
}

/** 解析建项目助手的运行配置；profileSlot 缺省 `plan`（协调者传自己的槽位）、projectProfile 固定 `@default`（TK-20）。 */
export function resolveSetupRuntime(opts: {
  profiles: ModelProfiles | undefined
  /** 默认值上下文（appController 用 smartNetwork.defaults()：默认 Profile / 默认 provider / 智能 Profile 与已确认网络） */
  defaults?: ModelDefaults
  /** app 默认模型（settings.defaultModel，缺省由调用方兜底为 sonnet）：回退时用它 */
  defaultModel: string
  /** 注入 `--settings` env 的固定条目（PATH/LANG/代理），与普通会话一致 */
  sessionEnv?: Record<string, string>
  /** 会话中禁用的插件全名（settings.disabledSessionPlugins） */
  disabledPlugins?: readonly string[]
  /** 用哪个槽位；缺省 `plan` */
  slot?: ModelSlot
  /** 上下文上限（tokens），触达时自动压缩；缺省不设 */
  contextLimit?: number
}): SetupRuntimeConfig {
  const resolution = resolveSessionRuntime(
    { profileSlot: opts.slot ?? 'plan', model: opts.defaultModel, modelProvider: '' },
    { profiles: opts.profiles, projectProfile: USE_DEFAULT, modelProviderExists: providerExists, defaultModel: opts.defaultModel, defaults: opts.defaults }
  )
  if (resolution.awaitingNetwork !== undefined) return { awaitingNetwork: resolution.awaitingNetwork }
  if (resolution.fallback !== undefined) return { model: resolution.model, fallback: resolution.fallback }
  const profile = resolveProfile(resolution.modelProvider)
  if (!profile) return { model: resolution.model, fallback: `Model Provider ${resolution.modelProvider} 不存在，已回退到默认模型 ${opts.defaultModel} + claude-official` }
  return { model: resolution.model, settings: JSON.stringify(buildSettings(profile, opts.sessionEnv ?? {}, { disabledPlugins: opts.disabledPlugins, contextLimit: opts.contextLimit })) }
}
