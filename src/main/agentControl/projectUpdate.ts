import type { AgentLevel, AgentOp, JsonValue } from '../../shared/agentControl'
import { normalizeExtraPrompts } from '../../shared/extraPrompts'
import type { AutoHibernate } from '../../shared/hibernate'
import { USE_DEFAULT } from '../../shared/modelProfiles'
import type { ProjectIcon } from '../../shared/projectIcon'
import { normalizeMergeChecks, type MergeChecks } from '../../shared/mergeChecks'
import { APP_MERGE_BLOCKS_SUB_REPOS, normalizeSubRepos, SUB_REPOS_BLOCK_APP_MERGE, type SubRepoConfig } from '../../shared/subRepos'
import type { ExtraPrompts, ProjectConfig, WorktreeSetup } from '../../shared/types'
import type { AgentToolHandler } from './agentControlService'

/**
 * `flagship_project_update`（TK-358）：本项目设置。名称 / 目标 / 发布分支 / 图标 / 主题色 / 附加提示词 /
 * 空闲休眠 / 引用的模型 Profile / Artifact 目录是 R1；含 `worktreeSetup` 或 `mergeChecks`（都会执行命令）整个请求升为 R2。
 * 写入复用界面入口 `updateProjectSettingsOnCtx`；null = 清除该设置。
 */

export const PROJECT_UPDATE_TOOL = 'flagship_project_update'

export interface ProjectUpdateInput {
  name?: string
  goal?: string
  releaseBranch?: string | null
  icon?: ProjectIcon | null
  themeColor?: string | null
  extraPrompts?: ExtraPrompts | null
  autoHibernate?: AutoHibernate | null
  modelProfile?: string | null
  worktreeSetup?: WorktreeSetup | null
  mergeChecks?: MergeChecks | null
  directToArchitect?: boolean | null
  appMerge?: boolean | null
  subRepos?: SubRepoConfig[] | null
}

export type ProjectField = keyof ProjectUpdateInput

export interface ProjectUpdateDeps {
  project: () => ProjectConfig
  /** 某个模型 Profile（静态或智能）是否存在 */
  hasProfile: (name: string) => boolean
  update: (patch: ProjectUpdateInput) => Promise<void>
}

const FIELD_LABEL: Record<ProjectField, string> = {
  name: '项目名称',
  goal: '项目目标',
  releaseBranch: '发布分支',
  icon: '图标',
  themeColor: '主题色',
  extraPrompts: '附加提示词',
  autoHibernate: '空闲休眠',
  modelProfile: '引用的模型 Profile',
  worktreeSetup: 'worktree 初始化钩子',
  mergeChecks: '合并前检查',
  directToArchitect: '消息直达 Architect',
  appMerge: 'app 自动合并',
  subRepos: '子仓库'
}
export const PROJECT_FIELDS = Object.keys(FIELD_LABEL) as ProjectField[]

/** 当前值（JSON；没设置 = null） */
export function projectFieldValue(p: ProjectConfig, f: ProjectField): JsonValue {
  const v = p[f]
  return v === undefined ? null : (JSON.parse(JSON.stringify(v)) as JsonValue)
}

/** 把输入值规整成与读出值同形的 JSON（用于比较与展示）；不合法抛错 */
function normalized(f: ProjectField, v: JsonValue, deps: ProjectUpdateDeps): JsonValue {
  if (v === null) {
    if (f === 'name' || f === 'goal') throw new Error(`${FIELD_LABEL[f]}不能清除`)
    return null
  }
  switch (f) {
    case 'name':
    case 'goal': {
      if (typeof v !== 'string' || v.trim() === '') throw new Error(`${FIELD_LABEL[f]}不能为空`)
      return v.trim()
    }
    case 'releaseBranch':
      return typeof v === 'string' && v.trim() !== '' ? v.trim() : null
    case 'themeColor':
      if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new Error('主题色必须是 #rrggbb')
      return v.toLowerCase()
    case 'extraPrompts': {
      const n = normalizeExtraPrompts(v as ExtraPrompts)
      return n ? (n as JsonValue) : null
    }
    case 'modelProfile':
      if (typeof v !== 'string' || v === '') return null
      if (v !== USE_DEFAULT && !deps.hasProfile(v)) throw new Error(`未知的模型 Profile：${v}`)
      return v
    case 'worktreeSetup': {
      const w = v as unknown as WorktreeSetup
      if (typeof w.command !== 'string' || w.command.trim() === '') throw new Error('worktreeSetup.command 不能为空')
      return { command: w.command.trim(), ...(w.timeoutSec !== undefined ? { timeoutSec: w.timeoutSec } : {}) }
    }
    case 'mergeChecks':
      return normalizeMergeChecks(v) as unknown as JsonValue
    case 'directToArchitect':
    case 'appMerge':
      return v === true ? true : null // 关闭 = 不设置
    case 'subRepos':
      return (normalizeSubRepos(v, deps.project().mainBranch) ?? null) as unknown as JsonValue
    case 'icon':
    case 'autoHibernate':
      return v
  }
}

/** 会执行命令的字段：整个请求升为 R2，确认弹窗里标红。 */
const COMMAND_FIELDS: readonly ProjectField[] = ['worktreeSetup', 'mergeChecks', 'appMerge']

/** 生成改动（只含真正变化的字段）与级别：含 worktreeSetup / mergeChecks / appMerge 为 R2。参数不合法抛错，不进入确认。 */
export function planProjectUpdate(deps: ProjectUpdateDeps, input: ProjectUpdateInput): { ops: AgentOp[]; level: AgentLevel } {
  const p = deps.project()
  const ops: AgentOp[] = []
  for (const f of PROJECT_FIELDS) {
    const raw = input[f]
    if (raw === undefined) continue
    const after = normalized(f, raw as JsonValue, deps)
    const before = projectFieldValue(p, f)
    if (JSON.stringify(sortKeys(before)) === JSON.stringify(sortKeys(after))) continue
    ops.push({ target: p.slug, targetLabel: `项目 ${p.name}`, field: f, fieldLabel: FIELD_LABEL[f], before, after, ...(COMMAND_FIELDS.includes(f) ? { warn: true } : {}) })
  }
  // 注定失败的请求不进入确认；逐项写入时先写 appMerge，所以取消登记和打开自动合并要分两次
  const after = (f: ProjectField): JsonValue => ops.find((o) => o.field === f)?.after ?? null
  if (after('appMerge') === true && p.subRepos?.length) throw new Error(SUB_REPOS_BLOCK_APP_MERGE)
  const appMerge = input.appMerge === undefined ? p.appMerge === true : input.appMerge === true
  if (appMerge && after('subRepos') !== null) throw new Error(APP_MERGE_BLOCKS_SUB_REPOS)
  if (ops.length === 0) throw new Error('没有任何改动（传入的值与当前值相同）')
  return { ops, level: ops.some((o) => (COMMAND_FIELDS as readonly string[]).includes(o.field)) ? 'R2' : 'R1' }
}

function sortKeys(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
  return v
}

export function projectUpdateHandler(deps: ProjectUpdateDeps): AgentToolHandler {
  const known = (f: string): ProjectField => {
    if (!(PROJECT_FIELDS as string[]).includes(f)) throw new Error(`未知字段 ${f}`)
    return f as ProjectField
  }
  return {
    tool: PROJECT_UPDATE_TOOL,
    read: async (op) => projectFieldValue(deps.project(), known(op.field)),
    write: async (op, value) => {
      await deps.update({ [known(op.field)]: value } as ProjectUpdateInput)
    }
  }
}
