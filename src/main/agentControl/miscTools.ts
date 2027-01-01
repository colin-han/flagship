import { randomBytes } from 'node:crypto'
import { archivePreviewSummary, type ArchivePreview } from '../../shared/projectArchive'
import { subRepoRiskError } from '../../shared/subRepoRisk'
import type { AgentOp, JsonValue } from '../../shared/agentControl'
import type { WorkerTier } from '../../shared/dispatchRules'
import { assertRoleAllowed } from '../../shared/roles'
import { defaultSlotOfRole } from '../../shared/workerIdentity'
import type { ModelSlot } from '../../shared/modelProfiles'
import { MAIN_REPO } from '../../shared/repoBranch'
import { normalizeMergeChecks, type MergeChecks } from '../../shared/mergeChecks'
import type { ProjectConfig, SessionConfig } from '../../shared/types'
import type { AgentToolHandler } from './agentControlService'

/**
 * 其余写入工具（TK-358，规格 docs/requirements/agent-control.md §3）：
 * - R1：`flagship_worker_add`；
 * - R2：`flagship_project_create`、`flagship_worker_remove`、`flagship_project_close`、`flagship_project_archive`、
 *   `flagship_sessions_restart_all`、`flagship_secret_set`。
 * R3（故意不开放，没有对应工具）：读取密钥明文、删除项目数据 / worktree / 分支、向其他终端写入、发布。
 * 写入都复用界面已有的实现（见 agentControlOps 的装配），这里只生成改动、校验参数与做执行适配。
 */

export const WORKER_ADD_TOOL = 'flagship_worker_add'
export const WORKER_REMOVE_TOOL = 'flagship_worker_remove'
export const PROJECT_CREATE_TOOL = 'flagship_project_create'
export const PROJECT_CLOSE_TOOL = 'flagship_project_close'
export const PROJECT_ARCHIVE_TOOL = 'flagship_project_archive'
export const RESTART_ALL_TOOL = 'flagship_sessions_restart_all'
export const SECRET_SET_TOOL = 'flagship_secret_set'

/** 密钥值只在内存里短暂停留（请求文件、时间线、diff、日志里都没有值）；app 重启或过期后值丢失，请求会失败并要求重新发起 */
export class SecretVault {
  private readonly items = new Map<string, { value: string; at: number }>()
  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 40 * 60_000
  ) {}
  put(value: string): string {
    this.prune()
    const id = `sv-${randomBytes(6).toString('hex')}`
    this.items.set(id, { value, at: this.now() })
    return id
  }
  /** 取出并删除 */
  take(id: string): string | undefined {
    this.prune()
    const it = this.items.get(id)
    this.items.delete(id)
    return it?.value
  }
  /** 丢弃（请求作废 / 拒绝时不需要，靠过期清理；测试用） */
  size(): number {
    this.prune()
    return this.items.size
  }
  private prune(): void {
    const t = this.now()
    for (const [k, v] of this.items) if (t - v.at > this.ttlMs) this.items.delete(k)
  }
}

export interface WorkerAddInput {
  model: string
  modelProvider: string
  name?: string
  tier?: WorkerTier
  contextLimit?: number
  profileSlot?: ModelSlot
}

export interface ProjectCreateInput {
  slug: string
  name: string
  repoPath: string
  mainBranch: string
  goal: string
  worktreeRoot?: string
  releaseBranch?: string
  icon?: ProjectConfig['icon']
  themeColor?: string
  modelProfile?: string
  worktreeSetup?: { command: string; timeoutSec?: number }
  /** 合并检查（TK-421）；缺省 = reviewer 回退读仓库 CLAUDE.md */
  mergeChecks?: MergeChecks
  /** 缺省 = 默认会话组（triage / architect / 4 个 worker / reviewer / task-manager） */
  sessions?: SessionConfig[]
  /** 主工作分支本地和远端都不存在时从该分支创建 */
  createMainBranchFrom?: string
  /** 主仓库用哪个远端；缺省 origin */
  remote?: string
  /** 连不上远端时按上次拉取的结果继续 */
  useLastFetch?: boolean
}

export interface MiscDeps {
  project: () => ProjectConfig
  label: (role: string) => string
  vault: SecretVault
  // worker
  validateNewWorker: (input: WorkerAddInput) => Promise<void>
  addWorker: (input: WorkerAddInput) => Promise<{ role: string }>
  /** 可删除性检查（角色存在、是 worker、没有未完成任务），不满足抛错 */
  checkRemovable: (role: string) => Promise<void>
  removeWorker: (role: string) => Promise<void>
  // 创建项目
  projectExists: (slug: string) => Promise<boolean>
  validateSlug: (slug: string) => void
  defaultWorktreeRoot: (slug: string) => string
  defaultSessions: () => SessionConfig[]
  hasProfile: (name: string) => boolean
  createProject: (cfg: ProjectConfig, opts: { createMainBranchFrom?: string; lastFetch?: string[] }) => Promise<{ ok: true } | { ok: false; message: string }>
  // 关闭 / 归档
  isClosedOrArchived: () => { closed: boolean; archived: boolean }
  closeProject: () => Promise<void>
  setArchived: (archived: boolean) => Promise<void>
  /** 归档预检（D-69）：确认弹窗里展示 worktree 数、会打包保存的未提交改动、预计释放空间；缺省不展示 */
  archivePreview?: () => Promise<ArchivePreview>
  /** 项目有 Architect：归档走归档前沟通（§11），先建归档请求与话题，不直接归档 */
  archiveViaRequest?: () => boolean
  // 重启
  roster: () => string[]
  restartAll: (opts: { fresh?: boolean; onlyIdle?: boolean }, actor: string) => Promise<string>
  // 密钥
  secretIsSet: (name: string) => boolean
  setSecret: (name: string, value: string) => Promise<void>
}

const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/

export function planWorkerAdd(deps: MiscDeps, input: WorkerAddInput): Promise<AgentOp[]> {
  return (async () => {
    await deps.validateNewWorker(input)
    const labels = deps.project().sessions.filter((s) => s.workerId !== undefined && s.kind === 'worker').map((s) => deps.label(s.role))
    const newLabel = input.name?.trim() || '（自动命名）'
    const add: Record<string, JsonValue> = { model: input.model, modelProvider: input.modelProvider }
    if (input.name?.trim()) add.name = input.name.trim()
    if (input.tier) add.tier = input.tier
    if (input.contextLimit !== undefined) add.contextLimit = input.contextLimit
    if (input.profileSlot) add.profileSlot = input.profileSlot
    return [
      {
        target: 'workers',
        targetLabel: `项目 ${deps.project().name}`,
        field: 'worker',
        fieldLabel: `新增 worker ${newLabel}（${input.model} @ ${input.modelProvider}${input.tier ? `，${input.tier} 档` : ''}${input.profileSlot ? `，槽位 ${input.profileSlot}` : ''}）`,
        before: { workers: labels },
        after: { workers: [...labels, newLabel], add }
      }
    ]
  })()
}

export function planWorkerRemove(deps: MiscDeps, role: string): Promise<AgentOp[]> {
  return (async () => {
    await deps.checkRemovable(role)
    const s = deps.project().sessions.find((x) => x.role === role)
    return [
      {
        target: role,
        targetLabel: deps.label(role),
        field: 'worker',
        fieldLabel: '删除 worker',
        before: `存在（${s?.model ?? '?'} @ ${s?.modelProvider ?? '?'}）`,
        after: '已删除（会话停止并移出配置；worktree 与分支保留）',
        warn: true
      }
    ]
  })()
}

export async function planProjectCreate(deps: MiscDeps, input: ProjectCreateInput): Promise<AgentOp[]> {
  deps.validateSlug(input.slug)
  if (await deps.projectExists(input.slug)) throw new Error(`项目 ${input.slug} 已存在`)
  if (!input.repoPath.startsWith('/')) throw new Error('repoPath 必须是绝对路径')
  if (input.modelProfile !== undefined && input.modelProfile !== '@default' && !deps.hasProfile(input.modelProfile)) throw new Error(`未知的模型 Profile：${input.modelProfile}`)
  const mergeChecks = normalizeMergeChecks(input.mergeChecks)
  const profile = input.modelProfile?.trim()
  const base = (input.sessions ?? deps.defaultSessions()).map((s) => ({ ...s }))
  if (!base.some((s) => s.role === 'architect')) throw new Error('sessions 里必须有 architect')
  for (const s of base) assertRoleAllowed(s.role)
  const sessions = base.map((s) => {
    const slot = profile && s.profileSlot === undefined ? defaultSlotOfRole(s.role) : undefined
    return slot ? { ...s, profileSlot: slot } : s
  })
  const cfg: ProjectConfig = {
    slug: input.slug,
    name: input.name.trim(),
    repoPath: input.repoPath.trim(),
    mainBranch: input.mainBranch.trim(),
    ...(input.releaseBranch?.trim() ? { releaseBranch: input.releaseBranch.trim() } : {}),
    ...(input.remote?.trim() ? { remote: input.remote.trim() } : {}),
    ...(input.icon ? { icon: input.icon } : {}),
    ...(input.themeColor ? { themeColor: input.themeColor } : {}),
    goal: input.goal,
    worktreeRoot: (input.worktreeRoot?.trim() || deps.defaultWorktreeRoot(input.slug)),
    ...(input.worktreeSetup ? { worktreeSetup: input.worktreeSetup } : {}),
    ...(mergeChecks ? { mergeChecks } : {}),
    ...(profile ? { modelProfile: profile } : {}),
    sessions
  }
  const target = `project:${cfg.slug}`
  const targetLabel = `新项目 ${cfg.name}`
  const row = (field: string, fieldLabel: string, after: JsonValue, warn = false): AgentOp => ({ target, targetLabel, field: `create:${field}`, fieldLabel, before: null, after, ...(warn ? { warn: true } : {}) })
  const ops: AgentOp[] = [
    // 第一项携带完整配置（执行时用），其余只是展示行（执行时不做事）
    { target, targetLabel, field: 'project', fieldLabel: '创建项目', before: null, after: `slug ${cfg.slug}`, payload: { cfg: JSON.parse(JSON.stringify(cfg)) as JsonValue, createMainBranchFrom: input.createMainBranchFrom ?? null, useLastFetch: input.useLastFetch === true } },
    row('repoPath', '仓库', cfg.repoPath),
    row('mainBranch', '主工作分支', input.createMainBranchFrom ? `${cfg.mainBranch}（不存在时从 ${input.createMainBranchFrom} 创建）` : cfg.mainBranch),
    row('worktreeRoot', 'worktree 根目录', cfg.worktreeRoot),
    row('goal', '项目目标', cfg.goal),
    row('sessions', '会话', cfg.sessions.map((s) => `${s.role}：${s.model}@${s.modelProvider}${s.profileSlot ? `（槽位 ${s.profileSlot}）` : ''}`))
  ]
  if (cfg.modelProfile) ops.push(row('modelProfile', '引用的模型 Profile', cfg.modelProfile))
  if (cfg.remote) ops.push(row('remote', '主仓库的远端', cfg.remote))
  if (input.useLastFetch) ops.push(row('useLastFetch', '连不上远端时', '按上次拉取的结果继续'))
  if (cfg.releaseBranch) ops.push(row('releaseBranch', '发布分支', cfg.releaseBranch))
  if (cfg.icon) ops.push(row('icon', '图标', cfg.icon as unknown as JsonValue))
  if (cfg.themeColor) ops.push(row('themeColor', '主题色', cfg.themeColor))
  if (cfg.worktreeSetup) ops.push(row('worktreeSetup', 'worktree 初始化钩子（会执行命令）', cfg.worktreeSetup as unknown as JsonValue, true))
  if (cfg.mergeChecks) ops.push(row('mergeChecks', '合并检查（会执行命令）', cfg.mergeChecks as unknown as JsonValue, true))
  return ops
}

export function planProjectClose(deps: MiscDeps): AgentOp[] {
  const st = deps.isClosedOrArchived()
  if (st.closed) throw new Error('项目已经是关闭状态')
  const p = deps.project()
  return [{ target: p.slug, targetLabel: `项目 ${p.name}`, field: 'state', fieldLabel: '运行状态', before: '已打开', after: '停止项目（停止全部会话，窗口一起关闭，数据保留，下次打开可接着做）；你自己的会话也会停止，不会收到结果通知', warn: true }]
}

export async function planProjectArchive(deps: MiscDeps, archived: boolean): Promise<AgentOp[]> {
  const st = deps.isClosedOrArchived()
  if (st.archived === archived) throw new Error(archived ? '项目已经归档' : '项目没有归档')
  const p = deps.project()
  // D-69：归档会删除全部 worktree（未提交改动打包保存）、打包数据目录；预检失败（如空间不足）直接拒绝提交
  const checked = archived && deps.archivePreview ? await deps.archivePreview() : undefined
  const viaRequest = archived && deps.archiveViaRequest?.() === true
  // 子仓库里会丢的内容只能由用户在界面上逐项确认（TK-665）；走归档请求的项目到确认框里确认
  if (!viaRequest && checked?.risks?.length) throw new Error(subRepoRiskError(checked.risks))
  const preview = checked ? archivePreviewSummary(checked) : undefined
  const after = viaRequest
    ? `发起归档请求（不会立即归档）：app 在本项目建「归档准备」话题，由 Architect 与用户确认打包 / 清理清单，话题定论后弹确认框，用户确认才归档${preview ? `；预检：${preview}` : ''}`
    : archived
      ? `已归档（先停止项目，停止全部会话；你自己的会话也会停止）${preview ? `：${preview}` : ''}`
      : '未归档（解包数据、按原分支重建 worktree；不自动打开）'
  return [{ target: p.slug, targetLabel: `项目 ${p.name}`, field: 'archived', fieldLabel: '归档', before: st.archived ? '已归档' : '未归档', after, warn: archived }]
}

export function planRestartAll(deps: MiscDeps, opts: { fresh?: boolean; onlyIdle?: boolean }): AgentOp[] {
  const roster = deps.roster()
  const p = deps.project()
  const after = `全部重启${opts.fresh ? '（以新会话，不恢复对话历史）' : ''}${opts.onlyIdle ? '，跳过忙碌的会话' : ''}；你自己的会话最后重启`
  return [{ target: p.slug, targetLabel: `项目 ${p.name}`, field: 'restart', fieldLabel: '会话重启', before: roster, after, payload: { fresh: opts.fresh ?? false, onlyIdle: opts.onlyIdle ?? false } }]
}

/** 写入密钥：值进内存保险箱，请求里只有变量名、长度与保险箱编号。 */
export function planSecretSet(deps: MiscDeps, name: string, value: string): AgentOp[] {
  if (!SECRET_NAME_RE.test(name)) throw new Error('变量名只能含字母、数字、下划线，且不能以数字开头')
  if (value.trim() === '') throw new Error('密钥不能为空')
  const id = deps.vault.put(value.trim())
  return [{ target: id, targetLabel: '密钥库', field: name, fieldLabel: `写入密钥 ${name}`, before: deps.secretIsSet(name) ? '已设置' : '未设置', after: `将写入（长度 ${value.trim().length}）` }]
}

const REVERT = '该操作不能自动回滚'

/** 一个执行器同时服务这批工具（按 op.field / tool 分派） */
export function miscHandler(deps: MiscDeps, tool: string): AgentToolHandler {
  return {
    tool,
    read: async (op): Promise<JsonValue> => {
      switch (tool) {
        case WORKER_ADD_TOOL:
          return { workers: deps.project().sessions.filter((s) => s.workerId !== undefined && s.kind === 'worker').map((s) => deps.label(s.role)) }
        case WORKER_REMOVE_TOOL: {
          const s = deps.project().sessions.find((x) => x.role === op.target)
          return s ? `存在（${s.model} @ ${s.modelProvider}）` : null
        }
        case PROJECT_CREATE_TOOL:
          return null
        case PROJECT_CLOSE_TOOL:
          return deps.isClosedOrArchived().closed ? '已关闭' : '已打开'
        case PROJECT_ARCHIVE_TOOL:
          return deps.isClosedOrArchived().archived ? '已归档' : '未归档'
        case RESTART_ALL_TOOL:
          return deps.roster()
        case SECRET_SET_TOOL:
          return deps.secretIsSet(op.field) ? '已设置' : '未设置'
        default:
          throw new Error(`未知工具 ${tool}`)
      }
    },
    write: async (op, value, actor) => {
      switch (tool) {
        case WORKER_ADD_TOOL: {
          const add = (value as { add?: WorkerAddInput }).add
          if (!add) throw new Error(REVERT)
          await deps.addWorker(add)
          return
        }
        case WORKER_REMOVE_TOOL:
          if (value === op.before) throw new Error(REVERT)
          await deps.removeWorker(op.target)
          return
        case PROJECT_CREATE_TOOL: {
          if (op.field !== 'project') return // 展示行
          const p = op.payload as { cfg: ProjectConfig; createMainBranchFrom: string | null; useLastFetch?: boolean } | undefined
          if (!p || value === op.before) throw new Error(REVERT)
          const r = await deps.createProject(p.cfg, { ...(p.createMainBranchFrom ? { createMainBranchFrom: p.createMainBranchFrom } : {}), ...(p.useLastFetch ? { lastFetch: [MAIN_REPO] } : {}) })
          if (!r.ok) throw new Error(r.message)
          return
        }
        case PROJECT_CLOSE_TOOL:
          if (value === op.before) throw new Error(REVERT)
          await deps.closeProject()
          return
        case PROJECT_ARCHIVE_TOOL:
          await deps.setArchived(value !== '未归档')
          return
        case RESTART_ALL_TOOL: {
          if (!op.payload || Array.isArray(value)) throw new Error(REVERT)
          const o = op.payload as { fresh?: boolean; onlyIdle?: boolean }
          await deps.restartAll({ ...(o.fresh ? { fresh: true } : {}), ...(o.onlyIdle ? { onlyIdle: true } : {}) }, actor)
          return
        }
        case SECRET_SET_TOOL: {
          if (typeof value === 'string' && (value === '已设置' || value === '未设置')) throw new Error(REVERT)
          const secret = deps.vault.take(op.target)
          if (secret === undefined) throw new Error('密钥值已丢失（app 重启或请求过久）：请重新发起 flagship_secret_set')
          await deps.setSecret(op.field, secret)
          return
        }
        default:
          throw new Error(`未知工具 ${tool}`)
      }
    }
  }
}
