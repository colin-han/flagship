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

export function sessionConfigOf(project: ProjectConfig | undefined, role: string): SessionConfig | undefined {
  return project?.sessions.find((s) => s.role === role)
}

/** 名单变化后的提示：其他会话读不到新名单，需要重启。 */
export function rosterChangedNotice(summary: string): string {
  return `${summary}。其他会话需重启才能看到新的团队名单。`
}
