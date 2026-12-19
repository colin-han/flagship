import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { DEFAULT_SLOT_CONTEXT_LIMIT, type EffectiveContextLimit } from '../../shared/contextLimit'
import type { AppSettings, ProjectConfig, SessionConfig } from '../../shared/types'
import { sessionLabel } from '../../shared/workerIdentity'

/**
 * Flagship 的 R0 只读 MCP 工具（TK-357 / D-67，规格见 docs/requirements/agent-control.md §3）：
 * 所有会话可用、免确认、只记日志；密钥一律打码，只返回「已设置 / 未设置」，绝不返回值。
 * - flagship_project_list：各项目的名字、状态摘要（不含路径、目标等细节）；
 * - flagship_project_get：只返回调用者所在项目的完整设置；
 * - flagship_app_settings_get：应用设置（Model Provider / Profile 见 flagship_model_list）；
 * - flagship_model_list：Model Provider、Profile、默认值与智能 Profile 映射；
 * - flagship_session_config_get：调用者所在项目的会话配置。
 * 都复用现有查询，只做裁剪与打码，不新增业务逻辑。
 */

/** 项目摘要（跨项目可见的全部内容）。 */
export interface ProjectSummary {
  slug: string
  name: string
  /** 已归档 */
  archived: boolean
  /** 当前打开（有上下文）：窗口打开或后台运行 */
  opened: boolean
  /** 窗口已关闭、仍在后台运行 */
  background: boolean
  /** 会话配置数 */
  sessionCount: number
}

/** main 提供的数据源：原始数据都在这里取，打码与裁剪在本文件完成（便于单测断言“输出里没有密钥”）。 */
export interface FlagshipReadSource {
  /** 全部项目的原始配置（含归档） */
  listProjects: () => Promise<ProjectConfig[]>
  /** 已打开（有上下文）的项目 slug */
  openSlugs: () => ReadonlySet<string>
  /** 后台运行中的项目 slug */
  backgroundSlugs: () => ReadonlySet<string>
  /** 当前应用设置（原始，不打码） */
  settings: () => AppSettings
  /** 密钥库里的全部变量（变量名 → 值）。只用来判断「已设置」与兜底擦除，值绝不会出现在工具结果里 */
  secrets: () => Record<string, string>
  /** 会话的有效模型 / Model Provider（按项目引用的 Profile 解析后的结果；等待网络确认时模型为 undefined）与有效 context 上限（TK-59） */
  effective: (role: string) => { model: string | undefined; modelProvider: string | undefined; contextLimit?: EffectiveContextLimit }
  /** 日志（缺省 console.log）：每次调用一行，不含参数里的内容 */
  log?: (msg: string) => void
}

export interface FlagshipReadContext {
  project: ProjectConfig
  session: string
  /** role → 会话名 */
  sessionNames: Record<string, string>
  flagshipRead?: FlagshipReadSource
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

export const REDACTED = '<已打码>'
/** 看起来是密钥的变量名 / 字段名（与 modelProvider 的 SECRET_LIKE_RE 一致，这里独立一份避免 mcp 层依赖 session 层）。 */
const SECRET_NAME_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|PRIVATE_?KEY|BEARER)/i
/** 短于这个长度的密钥值不做全文擦除（避免把正常文本里的常见短串误擦）；仍会按变量名判断「已设置」 */
const SCRUB_MIN_LEN = 6

const secretStatus = (set: boolean): '已设置' | '未设置' => (set ? '已设置' : '未设置')

/** 擦掉输出文本里出现的任何已知密钥值（兜底：即使上游字段误放了密钥也不会泄露）。 */
export function scrubSecrets(text: string, secrets: Record<string, string>): string {
  let out = text
  for (const v of Object.values(secrets)) {
    if (typeof v === 'string' && v.length >= SCRUB_MIN_LEN) out = out.split(v).join(REDACTED)
    // JSON 序列化会转义引号 / 反斜杠 / 换行：转义后的形态也要擦
    const escaped = JSON.stringify(v).slice(1, -1)
    if (escaped !== v && escaped.length >= SCRUB_MIN_LEN) out = out.split(escaped).join(REDACTED)
  }
  return out
}

/** 变量表打码：名字像密钥的变量只显示「已打码」；其余原样（base URL 等非密钥配置照常返回）。 */
export function redactEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (env === undefined) return undefined
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, SECRET_NAME_RE.test(k) ? REDACTED : v]))
}

/** 项目摘要。 */
export function summarizeProjects(projects: readonly ProjectConfig[], open: ReadonlySet<string>, background: ReadonlySet<string>): ProjectSummary[] {
  return projects.map((p) => ({
    slug: p.slug,
    name: p.name,
    archived: p.archived === true,
    opened: open.has(p.slug),
    background: background.has(p.slug),
    sessionCount: p.sessions.length
  }))
}

/** 本项目完整设置（会话配置另见 flagship_session_config_get，这里只列角色）。 */
export function projectView(p: ProjectConfig): Record<string, unknown> {
  const { sessions, ...rest } = p
  return { ...rest, sessions: sessions.map((s) => s.role) }
}

const MODEL_CONFIG_KEYS: ReadonlySet<string> = new Set(['modelProviders', 'modelProfiles', 'smartProfiles', 'defaultModelProvider', 'defaultModelProfile'])

/** 应用设置：去掉 Model Provider / Profile 相关（见 flagship_model_list），sessionEnv 里像密钥的变量打码。 */
export function appSettingsView(s: AppSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(s)) {
    if (MODEL_CONFIG_KEYS.has(k) || v === undefined) continue
    out[k] = k === 'sessionEnv' ? redactEnv(v as Record<string, string>) : v
  }
  out['modelConfigurationNote'] = 'Model Provider / Profile / 默认值 / 智能 Profile 见 flagship_model_list'
  return out
}

/** Model Provider / Profile / 默认值 / 智能 Profile。密钥变量只给「已设置 / 未设置」。Profile 槽位带 contextLimit（缺省 400k 已应用，0 = 不限，TK-59）。 */
export function modelListView(s: AppSettings, secrets: Record<string, string>, projectProfile: string | undefined): Record<string, unknown> {
  const providers = [
    { name: 'claude-official', builtin: true, note: '内置：官方订阅 / 直连，清掉改写鉴权、端点、模型的变量' },
    ...Object.entries(s.modelProviders ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, p]) => ({
        name,
        builtin: false,
        set: redactEnv(p.set),
        clear: p.clear,
        secrets: p.secretKeys.map((k) => ({ name: k, status: secretStatus(secrets[k] !== undefined && secrets[k] !== '') }))
      }))
  ]
  const profiles = Object.fromEntries(
    Object.entries(s.modelProfiles ?? {}).map(([name, slots]) => [
      name,
      Object.fromEntries(Object.entries(slots).map(([slot, spec]) => [slot, { ...spec, contextLimit: spec.contextLimit ?? DEFAULT_SLOT_CONTEXT_LIMIT }]))
    ])
  )
  return {
    modelProviders: providers,
    modelProfiles: profiles,
    smartProfiles: s.smartProfiles ?? {},
    defaultModelProvider: s.defaultModelProvider ?? null,
    defaultModelProfile: s.defaultModelProfile ?? null,
    projectModelProfile: projectProfile ?? null
  }
}

/** 会话配置（含按 Profile 解析后的有效模型与有效 context 上限）。 */
export function sessionConfigView(cfg: SessionConfig, effective: { model: string | undefined; modelProvider: string | undefined; contextLimit?: EffectiveContextLimit }, name: string): Record<string, unknown> {
  const effLimit = effective.contextLimit
  return {
    role: cfg.role,
    session: name,
    label: sessionLabel(cfg),
    kind: cfg.kind ?? null,
    workerId: cfg.workerId ?? null,
    displayName: cfg.displayName ?? null,
    cwd: cfg.cwd,
    model: cfg.model,
    modelProvider: cfg.modelProvider,
    profileSlot: cfg.profileSlot ?? null,
    effectiveModel: effective.model ?? '（智能 Profile 等待网络确认）',
    effectiveModelProvider: effective.modelProvider ?? null,
    tier: cfg.tier ?? null,
    // 有效 context 上限（TK-59）：limit 为 null = 不限；source：slot = 跟随槽位 / session = 会话设置 / none = 不限；
    // beforeWindow 是被模型窗口截断前的值（只有被截断时非 null）
    contextLimit: effLimit?.limit ?? null,
    contextLimitSource: effLimit?.source ?? 'none',
    contextLimitBeforeWindow: effLimit?.beforeWindow ?? null,
    // 会话自己的显式设置（null = 未设置，跟随槽位）
    sessionContextLimit: cfg.contextLimit ?? null,
    disabled: cfg.disabled ?? null
  }
}

export function registerFlagshipReadTools(server: McpServer, ctx: FlagshipReadContext): void {
  const source = (): FlagshipReadSource => {
    if (!ctx.flagshipRead) throw new Error('本环境不支持 Flagship 只读工具')
    return ctx.flagshipRead
  }
  /** 统一出口：记日志（调用者 + 工具名，不含参数内容）、结果过一遍密钥擦除、业务错误以 isError 返回 */
  const run = async (tool: string, fn: (src: FlagshipReadSource) => Promise<unknown>): Promise<ToolResult> => {
    try {
      const src = source()
      ;(src.log ?? console.log)(`[flagship R0] ${ctx.session} 调用 ${tool}`)
      const text = JSON.stringify(await fn(src), null, 2)
      return { content: [{ type: 'text', text: scrubSecrets(text, src.secrets()) }] }
    } catch (e) {
      return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
    }
  }

  server.registerTool(
    'flagship_project_list',
    { description: '（只读，免确认）列出 Flagship 里的项目摘要：标识、名称、是否归档 / 已打开 / 后台运行、会话数。只含摘要，不含其他项目的路径、目标与配置。所有会话可用', inputSchema: {} },
    () =>
      run('flagship_project_list', async (src) => ({
        current: ctx.project.slug,
        projects: summarizeProjects(await src.listProjects(), src.openSlugs(), src.backgroundSlugs())
      }))
  )

  server.registerTool(
    'flagship_project_get',
    { description: '（只读，免确认）读取调用者所在项目的完整设置：仓库、主工作分支、发布分支、图标 / 主题色、目标、worktree 目录与初始化钩子、各角色附加提示词、空闲休眠、引用的模型 Profile 等。会话配置见 flagship_session_config_get。只能读本项目。所有会话可用', inputSchema: {} },
    () => run('flagship_project_get', async () => projectView(ctx.project))
  )

  server.registerTool(
    'flagship_app_settings_get',
    { description: '（只读，免确认）读取应用设置（自动更新、通知、巡检阈值、context 窗口、派单并发、终端、会话环境等）。密钥一律打码，只显示「已设置 / 未设置」；Model Provider / Profile 相关见 flagship_model_list。所有会话可用', inputSchema: {} },
    () => run('flagship_app_settings_get', async (src) => appSettingsView(src.settings()))
  )

  server.registerTool(
    'flagship_model_list',
    { description: '（只读，免确认）列出 Model Provider（含 base URL 等非密钥配置；密钥变量只显示「已设置 / 未设置」）、全局模型 Profile 与槽位、默认 Provider / Profile、智能 Profile 的网关映射，以及本项目引用的 Profile。所有会话可用', inputSchema: {} },
    () => run('flagship_model_list', async (src) => modelListView(src.settings(), src.secrets(), ctx.project.modelProfile))
  )

  server.registerTool(
    'flagship_session_config_get',
    {
      description: '（只读，免确认）读取调用者所在项目的会话配置：角色、模型、Model Provider、Profile 槽位及按 Profile 解析后的有效模型、worker 档位、context 上限（有效上限 + 来源：槽位 / 会话设置 / 不限，被模型窗口截断前另给 contextLimitBeforeWindow）、禁用状态、显示名与编号。role 可选，只看某个会话。只能读本项目。所有会话可用',
      inputSchema: { role: z.string().optional().describe('角色名（如 architect、worker-1）；缺省 = 全部会话') }
    },
    ({ role }) =>
      run('flagship_session_config_get', async (src) => {
        const sessions = role === undefined ? ctx.project.sessions : ctx.project.sessions.filter((s) => s.role === role)
        if (role !== undefined && sessions.length === 0) throw new Error(`本项目没有角色 ${role} 的会话；可用角色：${ctx.project.sessions.map((s) => s.role).join('、')}`)
        return {
          project: ctx.project.slug,
          sessions: sessions.map((s) => sessionConfigView(s, src.effective(s.role), ctx.sessionNames[s.role] ?? `${ctx.project.slug}-${s.role}`))
        }
      })
  )
}
