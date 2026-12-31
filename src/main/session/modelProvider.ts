import type { CustomModelProvider, ModelProvider } from '../../shared/types'
import { CONTEXT_LIMIT_ENV } from '../../shared/contextLimit'
import { maskEnvLine } from '../../shared/envNames'
import { ensureLoopbackNoProxy, PROXY_KEYS } from './loginEnv'

// claude-official：官方订阅/直连，清掉所有会改写鉴权、端点、模型的变量。
// 前 10 项来自任务要求；其余补全项出处：Claude Code 文档 settings「Environment variables」一节
// （https://code.claude.com/docs/en/settings），均为鉴权/端点/模型/云厂商开关类变量。
export const OFFICIAL_CLEAR = [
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
  'AWS_BEARER_TOKEN_BEDROCK',
  // 第三方 profile（如智谱 GLM，TK-189）会设置的变量：切回官方时不能残留
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'API_TIMEOUT_MS',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'
]

export const BUILTIN_PROFILES: Record<string, ModelProvider> = {
  'claude-official': { name: 'claude-official', set: {}, clear: OFFICIAL_CLEAR }
}

// ---- 自定义 profile 注册表 ----
// 内置 profile 之外，用户可在设置页定义自定义 profile（存 settings.json）。
// 模块级注册表：由 AppController 在启动与设置变化时 configureProfiles 刷新，sessionManager / prompts / 校验共用。

let custom: Record<string, CustomModelProvider> = {}
let loadSecrets: () => Record<string, string> = () => ({})

export function configureProfiles(opts: { custom?: Record<string, CustomModelProvider>; loadSecrets?: () => Record<string, string> }): void {
  if (opts.custom) custom = opts.custom
  if (opts.loadSecrets) loadSecrets = opts.loadSecrets
}

export const isBuiltinProfile = (name: string): boolean => Object.hasOwn(BUILTIN_PROFILES, name)
export const isKnownProfile = (name: string): boolean => isBuiltinProfile(name) || Object.hasOwn(custom, name)

/** provider 是否可用（存在且密钥齐全）；解析失败（如缺密钥）视为不存在，槽位解析据此回退。 */
export const providerExists = (name: string): boolean => {
  try {
    return resolveProfile(name) !== undefined
  } catch {
    return false
  }
}
/** 内置在前、自定义在后（按名字排序）。 */
export const profileNames = (): string[] => [...Object.keys(BUILTIN_PROFILES), ...Object.keys(custom).sort()]
export const customProfiles = (): Record<string, CustomModelProvider> => custom

/** 自检要核对的变量：clear 必须为空 / 未设，setKeys 必须已设（不含值）。 */
export function profileSpec(name: string): { clear: string[]; setKeys: string[] } | undefined {
  const b = BUILTIN_PROFILES[name]
  if (b && isBuiltinProfile(name)) return { clear: b.clear, setKeys: Object.keys(b.set) }
  const c = Object.hasOwn(custom, name) ? custom[name] : undefined
  return c ? { clear: c.clear, setKeys: [...new Set([...Object.keys(c.set), ...c.secretKeys])] } : undefined
}

/** 文本（JSON）里有没有密钥库里的值。 */
export const containsSecret = (text: string): boolean => Object.values(loadSecrets()).some((v) => v !== '' && (text.includes(v) || text.includes(JSON.stringify(v).slice(1, -1))))

/** 启动会话用的完整 profile：自定义 profile 的 secretKeys 从密钥库取值，缺失时抛出（指明缺哪些键）。 */
export function resolveProfile(name: string): ModelProvider | undefined {
  if (isBuiltinProfile(name)) return BUILTIN_PROFILES[name]
  const c = Object.hasOwn(custom, name) ? custom[name] : undefined
  if (!c) return undefined
  const secrets = loadSecrets()
  const missing = c.secretKeys.filter((k) => !secrets[k])
  if (missing.length > 0) throw new Error(`Model Provider ${name} 需要在设置页配置密钥：${missing.join('、')}`)
  const values = Object.fromEntries(c.secretKeys.map((k) => [k, secrets[k]]))
  return { name, set: { ...c.set, ...values }, clear: c.clear }
}

/** 解析 dotenv 风格文本：KEY=value，忽略空行与 # 注释；值两端的引号去掉。 */
export function parseEnvLocal(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (!m) continue
    let v = m[2]
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1)
    out[m[1]] = v
  }
  return out
}

const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/
/** 看起来是密钥的变量名：不允许放进 set（会落盘到 settings.json）。 */
export const SECRET_LIKE_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|PRIVATE_?KEY|BEARER)/i

/** 校验自定义 profile；不合法抛出带原因的错误。 */
export function validateCustomProfile(name: string, p: CustomModelProvider): void {
  if (name.startsWith('@')) throw new Error('Model Provider 名不能以 @ 开头（保留给「使用默认」）')
  if (!NAME_RE.test(name)) throw new Error('profile 名需以小写字母开头，仅含小写字母、数字、连字符，长度 2-31')
  if (isBuiltinProfile(name)) throw new Error(`${name} 是内置 profile，不能覆盖`)
  const all = [...Object.keys(p.set), ...p.clear, ...p.secretKeys]
  if (all.length > 100) throw new Error('变量总数不能超过 100')
  for (const k of all) if (!KEY_RE.test(k)) throw new Error(`变量名 ${maskEnvLine(k)} 不合法（字母、数字、下划线，不以数字开头；密钥值请填在密钥框，不要写进变量名）`)
  for (const [k, v] of Object.entries(p.set)) {
    if (typeof v !== 'string' || v.length > 2000) throw new Error(`变量 ${k} 的值必须是不超过 2000 字符的字符串`)
    if (SECRET_LIKE_RE.test(k)) {
      throw new Error(`${k} 看起来是密钥，不能写进 settings.json：请把它加入“密钥变量”，并在设置页填写它的值（存入加密密钥库）`)
    }
  }
  if (new Set(all).size !== all.length) throw new Error('同一个变量不能同时出现在多个列表（设置值 / 置空 / 密钥）里')
}

const KEEP_KEYS = ['HOME', 'USER', 'PATH', 'LANG', 'SHELL', ...PROXY_KEYS] as const

/** 仅保留最小环境：HOME USER PATH TERM LANG SHELL 与代理变量；剥离一切 CLAUDE_* / ANTHROPIC_*。 */
export function cleanEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of KEEP_KEYS) {
    const v = source[k]
    if (v !== undefined) out[k] = v
  }
  out.TERM = source.TERM ?? 'xterm-256color'
  return ensureLoopbackNoProxy(out)
}

/**
 * 后台会话用的安静状态栏：命令 `true`（一个极轻的进程，没有 sh → node → ps / stty / git 的调用链），
 * refreshInterval 取最大的 600 秒（只在有活动时才刷新）。实测（Claude Code 2.1.325，用户级配置的真实 ccstatusline，新建与 --resume 两条路径）：
 * 不覆盖 100 秒内约 12 次 ccstatusline；`null` 与 `{}` 无效（仍约 11 次）；本值 0 次。
 */
export const QUIET_STATUS_LINE = { type: 'command', command: 'true', refreshInterval: 600 } as const

/**
 * 禁止会话调用的内置工具（TK-324）：Claude Code 后台会话的系统提示要求"改代码前先 EnterWorktree 隔离"，
 * 但该工具固定在主仓库根目录（= reviewer 的主工作目录）的 `.claude/worktrees/` 下建游离 worktree，会弄脏主工作目录、卡住合并。
 * Flagship 的 worktree 本身就是隔离，所以对所有会话（worker / architect / triage / reviewer / task-manager / Monitor）一律禁用。
 * 实测（Claude Code 2.1.330，`--permission-mode bypassPermissions` + `--settings`）：deny 生效时 init 的工具列表里没有这两个工具（不加则有）；
 * `--settings` 的 deny 与用户级 / 项目级 settings 的 deny 取并集，不会覆盖用户原有配置。
 */
export const DENIED_TOOLS = ['EnterWorktree', 'ExitWorktree'] as const

/**
 * 用不上的内置工具（D-142）：说明文字每次请求都占 token，禁用后不再发给模型。
 * 依据是 2026-12 三周约 2,580 份会话记录、4.7 万次工具调用：下列工具除 AskUserQuestion（3 次）、PushNotification（1 次）外都是 0 次。
 * 提问、任务清单、后台通知在 Flagship 里有自己的做法。仍有人用的（Monitor、ScheduleWakeup、Cron*、WebSearch、Agent、Skill）不在此列。
 */
export const UNUSED_TOOLS = [
  'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate',
  'Workflow', 'ReportFindings', 'ShareOnboardingGuide', 'NotebookEdit', 'LSP', 'PushNotification', 'RemoteTrigger',
  'PublishPlugin', 'SavePlugin', 'McpTaskCheck', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool'
] as const

/** 同时关掉工作流和 Claude Code 自带的 skill；插件、用户和项目自己的 skill 不受影响。只关自带 skill 而不禁用 Workflow，启动 token 反而变多（实测）。 */
const UNUSED_FEATURES = { disableWorkflows: true, disableBundledSkills: true } as const
/** 每个会话启动都带全部 skill 的说明，是启动 token 里最大的一块：每条只留开头这么多字（D-143），skill 本身不少、照常可点名使用。 */
const SKILL_DESC_MAX_CHARS = 120

/**
 * 会话 `--settings`：先放固定的会话环境（PATH/LANG/代理，使会话环境不取决于谁拉起了 claude 守护进程），
 * 再按 profile 清除/设置——profile 的键总是优先。
 */
export function buildSettings(
  profile: ModelProvider,
  sessionEnv: Record<string, string> = {},
  opts: { followUserStatusLine?: boolean; contextLimit?: number; disabledPlugins?: readonly string[] } = {}
): { env: Record<string, string>; crossSessionInbound: 'accept'; permissions: { deny: string[] }; disableWorkflows: true; disableBundledSkills: true; skillListingMaxDescChars: number; statusLine?: typeof QUIET_STATUS_LINE; enabledPlugins?: Record<string, false> } {
  const env: Record<string, string> = { ...sessionEnv }
  // 会话 context 上限（TK-95）：Claude Code 原生的自动压缩窗口；profile 的键优先，仍可覆盖。
  if (opts.contextLimit !== undefined) env[CONTEXT_LIMIT_ENV] = String(opts.contextLimit)
  for (const k of profile.clear) env[k] = ''
  Object.assign(env, profile.set)
  // 最终 env 带代理变量时补上回环直连（TK-399）：在 profile 之后做，Provider 只设了 HTTP_PROXY 也不会让本机 MCP 走代理。
  const finalEnv = ensureLoopbackNoProxy(env)
  // 后台会话的状态栏只有用户打开终端才看得到，却每次刷新都要拉起 sh / node / ps / git 等一串进程（TK-83 / TK-101）。
  // 默认用一个"什么都不做"的状态栏覆盖用户级配置。注意不能写 `statusLine: null`：实测它只能压过项目级配置，
  // 压不过用户级 ~/.claude/settings.json（TK-83 当时是在项目级配置上测的，线上无效）。
  // 禁用指定插件（TK-143）：`enabledPlugins: {id: false}` 按键合并进用户级配置，只关掉列出的插件，其余照常（实测新建与 --resume 都生效）。
  const enabledPlugins = Object.fromEntries((opts.disabledPlugins ?? []).map((id) => [id, false as const]))
  return {
    env: finalEnv,
    crossSessionInbound: 'accept',
    permissions: { deny: [...DENIED_TOOLS, ...UNUSED_TOOLS] },
    ...UNUSED_FEATURES,
    skillListingMaxDescChars: SKILL_DESC_MAX_CHARS,
    ...(opts.followUserStatusLine ? {} : { statusLine: QUIET_STATUS_LINE }),
    ...(Object.keys(enabledPlugins).length > 0 ? { enabledPlugins } : {})
  }
}

export interface StartSpec {
  name: string
  model: string
  cwd: string
  mcpConfigPath: string
  promptFile: string
  profile: ModelProvider
  initialPrompt: string
  resumeSessionId?: string
  /** 注入会话 env 的固定条目（见 buildSettings） */
  sessionEnv?: Record<string, string>
  /** true = 跟随用户配置的状态栏；缺省 / false = 关闭（settings.backgroundStatusLine） */
  followUserStatusLine?: boolean
  /** 会话 context 上限（tokens）：经 CLAUDE_CODE_AUTO_COMPACT_WINDOW 注入，触达时自动压缩 */
  contextLimit?: number
  /** 会话中禁用的插件全名（settings.disabledSessionPlugins） */
  disabledPlugins?: readonly string[]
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
    JSON.stringify(buildSettings(spec.profile, spec.sessionEnv, { followUserStatusLine: spec.followUserStatusLine, contextLimit: spec.contextLimit, disabledPlugins: spec.disabledPlugins })),
    ...(spec.resumeSessionId ? ['--resume', spec.resumeSessionId] : []),
    spec.initialPrompt
  ]
}
