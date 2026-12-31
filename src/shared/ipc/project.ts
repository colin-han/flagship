import type { TaskLevel } from '../dispatchRules'
import type { PhaseStatus, ProjectConfig, TaskSchedule } from '../types'
import type { PreflightFixId } from '../projectPreflight'
import type { DispatchWait, WaitItem } from '../taskWait'
import type { ProjectSettingsFile, SettingsDiffEntry } from '../projectSettingsFile'

/** 任务详情里对难度级别（D-40）的修改：不传不变 */
export interface TaskDispatchPatch {
  level?: TaskLevel
  /** 父任务的尝试性标记；改回普通只有用户可以 */
  tentative?: boolean
}

/** 用户点「现在就做」的结果：已开始 / 先确认还没满足的事 / 有不能跳过的（任务没有改动） */
export type StartNowResult = { status: 'started' } | { status: 'confirm' | 'blocked'; items: WaitItem[] }

/** 派单引擎对 todo 任务的等待原因（任务号 → 原因），按项目 slug 推送 */
export interface DispatchWaitsPush {
  slug: string
  waits: Record<string, DispatchWait>
}

/** 任务详情里对每天时段 / notBefore 的修改：不传不变；null 清除 */
export interface TaskTimingPatch {
  schedule?: TaskSchedule | null
  /** ISO 时间 */
  notBefore?: string | null
}

/** 创建路线图阶段（TK-182）：order 缺省排最后；targetDate 为 YYYY-MM-DD */
export interface PhaseCreateInput {
  title: string
  goal?: string
  order?: number
  targetDate?: string
}

/** 修改路线图阶段：不传不变；targetDate 传空字符串清除 */
export interface PhaseUpdatePatch {
  title?: string
  goal?: string
  order?: number
  status?: PhaseStatus
  targetDate?: string
  summary?: string
  /** 完成后自动进入下一阶段（TK-233） */
  autoAdvance?: boolean
}

export interface PreflightRequest {
  repoPath: string
  mainBranch: string
  releaseBranch?: string
  worktreeRoot: string
  /** 项目名（CLAUDE.md 模板标题；预检本身不用） */
  name?: string
  /** 项目引用的模型 Profile：预检据此探测该 Profile 各槽位用到的 modelProvider（缺省 = 未引用） */
  modelProfile?: string
}
export interface ApplyFixesRequest extends PreflightRequest {
  fixes: PreflightFixId[]
  /** 创建分支的基线 */
  base?: string
  /** 主仓库用哪个远端查工作分支；不设 = origin */
  remote?: string
  /** 连不上远端时，主仓库按上次拉取的结果继续（用户选的） */
  lastFetch?: boolean
}

/** 查一个仓库的工作分支（创建项目前） */
export interface RepoBranchRequest {
  repoPath: string
  /** 子仓库路径；'.' = 主仓库 */
  path: string
  branch: string
  remote?: string
  lastFetch?: boolean
}

export interface CreateProjectOptions {
  /** 主工作分支不存在且用户已确认时，从该分支创建。 */
  createMainBranchFrom?: string
  /** 由建项目助手创建（D-96 / TK-472）：用该助手的预览草案写 D-1 与首批讨论 / 任务，成功后结束助手会话 */
  setupAssistantId?: string
  /** 主仓库用哪个远端；不设 = 配置里的，再不设 = origin */
  remote?: string
  /** 连不上远端时按上次拉取的结果继续的仓库：'.' = 主仓库，其余是子仓库路径 */
  lastFetch?: string[]
  /** 创建页上的子仓库列表（手工添加的和各自的设置）；自动找到的不传也会带上 */
  subRepos?: import('../subRepos').SubRepoConfig[]
  /** 打开了哪些检查：没配置好的创建后交给 Architect，合并检查配置好之前任务不能合并；不传 = 不配置 */
  checkSwitches?: import('../checkSetup').CheckItem[]
}
export type CreateProjectResult =
  | { ok: true }
  /** REMOTE_UNREACHABLE = 连不上主仓库的远端，REMOTE_CHOICE = 没有 origin、要用户选远端 */
  /** BRANCH_MISSING 时带 baseBranches / suggestedBase（TK-519）：确认框据此让用户选「从哪个分支创建」 */
  | { ok: false; code?: string; branch?: string; message: string; baseBranches?: string[]; suggestedBase?: string; /** REMOTE_CHOICE 时可选的远端 */ remotes?: string[] }

/** restart-fresh：以新会话重启（丢弃对话历史，不带 --resume；TK-129） */
export type SessionAction = 'start' | 'stop' | 'restart' | 'restart-fresh' | 'wake'
export type Unsubscribe = () => void

/** 项目设置保存到 git 仓库（D-6 / TK-21）：`.flagship/settings-<主工作分支>.json` */

/** 设置文件内容摘要 */
export interface RepoSettingsDigest {
  /** sha256 前 12 个十六进制字符 */
  sha256: string
  bytes: number
}

/** 「读取仓库文件并与本地比较」的结果 */
export type RepoSettingsCompareView =
  | { status: 'missing' }
  | { status: 'invalid'; error: string }
  | { status: 'identical'; digest: RepoSettingsDigest; savedAt: string }
  | { status: 'diff'; digest: RepoSettingsDigest; savedAt: string; diff: SettingsDiffEntry[] }

/** 「保存到仓库」的结果：commit = 新提交短 sha；null = 内容一致，无变化不提交 */
export interface RepoSettingsSaveResult {
  commit: string | null
}

/** 「从仓库读取」的结果：应用后的项目配置与未应用的项（会话增删 / kind / cwd 变化等，附原因） */
export interface RepoSettingsApplyResult {
  cfg: ProjectConfig
  skipped: string[]
}

/**
 * 新建项目预填（D-6 / TK-23）：按仓库路径 + 主工作分支读仓库里的设置文件（此时还没有项目，不绑定窗口）。
 * missing = 仓库里没有这个文件；found = 读到且合法；invalid = 文件不合法（坏 JSON / 版本不支持等，附原因）；
 * unreadable = 读取本身失败（不是 git 仓库等，附原因）。
 */
export type RepoSettingsReadView =
  | { status: 'missing'; path: string }
  | { status: 'found'; path: string; file: ProjectSettingsFile; unknownProfile?: string }
  | { status: 'invalid'; path: string; error: string }
  | { status: 'unreadable'; path: string; error: string }
