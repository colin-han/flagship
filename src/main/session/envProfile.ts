import type { EnvProfile } from '../../shared/types'

// claude-official：官方订阅/直连，清掉所有会改写鉴权、端点、模型的变量。
// 前 10 项来自任务要求；其余补全项出处：Claude Code 文档 settings「Environment variables」一节
// （https://code.claude.com/docs/en/settings），均为鉴权/端点/模型/云厂商开关类变量。
const OFFICIAL_CLEAR = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  // 以下为文档补全项
  'CLAUDE_CODE_USE_FOUNDRY',
  // 注意：清除后仅靠该变量认证（setup-token / CI 风格）的用户不被 claude-official 支持，需自定义 profile。
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'AWS_BEARER_TOKEN_BEDROCK'
]

export const BUILTIN_PROFILES: Record<string, EnvProfile> = {
  'claude-official': { name: 'claude-official', set: {}, clear: OFFICIAL_CLEAR }
}

const KEEP_KEYS = ['HOME', 'USER', 'PATH', 'LANG', 'SHELL'] as const

/** 仅保留最小环境：HOME USER PATH TERM LANG SHELL；剥离一切 CLAUDE_* / ANTHROPIC_*。 */
export function cleanEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of KEEP_KEYS) {
    const v = source[k]
    if (v !== undefined) out[k] = v
  }
  out.TERM = source.TERM ?? 'xterm-256color'
  return out
}

export function buildSettings(profile: EnvProfile): { env: Record<string, string>; crossSessionInbound: 'accept' } {
  const env: Record<string, string> = {}
  for (const k of profile.clear) env[k] = ''
  Object.assign(env, profile.set)
  return { env, crossSessionInbound: 'accept' }
}

export interface StartSpec {
  name: string
  model: string
  cwd: string
  mcpConfigPath: string
  promptFile: string
  profile: EnvProfile
  initialPrompt: string
  resumeSessionId?: string
}

export function buildStartArgs(spec: StartSpec): string[] {
  return [
    '--bg',
    '-n',
    spec.name,
    '--model',
    spec.model,
    '--permission-mode',
    'bypassPermissions',
    '--mcp-config',
    spec.mcpConfigPath,
    '--append-system-prompt-file',
    spec.promptFile,
    '--settings',
    JSON.stringify(buildSettings(spec.profile)),
    ...(spec.resumeSessionId ? ['--resume', spec.resumeSessionId] : []),
    spec.initialPrompt
  ]
}
