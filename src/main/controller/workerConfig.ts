import { isRunningStatus, isStoppedStatus } from '../../shared/sessionState'
import { sessionViews } from './sessionViews'
import { rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'

import { IPC_PUSH } from '../../shared/ipc'
import { ensureWorktree as realEnsureWorktree, resolveSessionCwd as realResolveSessionCwd } from '../git/gitService'
import type { WorkerTier } from '../../shared/dispatchRules'
import type { CwdKind, ProjectConfig, ProjectSettingsPatch, SessionConfig, WorkerDisabled } from '../../shared/types'
import { normalizeMergeChecks } from '../../shared/mergeChecks'
import { releaseMethodProblem } from '../fullTest/autoRelease'
import type { SubRepoConfig } from '../../shared/subRepos'
import { activeSessionConfigs, ROLE_SWITCH_KEYS, switchOn, visibleRuntimes } from '../../shared/roleSwitches'
import { isModelSlot, resolveSessionRuntime, USE_DEFAULT, type ModelDefaults, type ModelProfiles, type SessionRuntimeResolution } from '../../shared/modelProfiles'
import { OCCUPYING } from '../../shared/dispatchRules'
import { EventLog } from '../store/eventLog'
import { LOW_WORKER_NAME, planLowWorker, runLowWorkerMigration, type LowWorkerMigrationResult } from '../migrations/addLowWorker'
import { join } from 'node:path'
import { sessionNamesOf } from '../project/createProject'
import { promptFilePath, renderPrompt, writePromptFiles } from '../project/prompts'
import { applySessionPatch, unfinishedTasksOf, type SessionPatch } from '../project/workers'
import { assertRoleAllowed, isWorker } from '../../shared/roles'
import { autoDisplayName, internalRoleOf, nextWorkerIdOf, validateDisplayName, workerRef } from '../../shared/workerIdentity'
import { normalizeExtraPrompts } from '../../shared/extraPrompts'
import { isKnownProfile, resolveProfile } from '../session/modelProvider'
import { normalizeArtifactDir } from '../../shared/artifacts'
import { diffProjectSettings, parseProjectSettings, serializeProjectSettings, settingsFileName, type ProjectSettingsFile } from '../../shared/projectSettingsFile'
import { readFromRepo, saveToRepo } from '../project/settingsFile'
import { integrationLocationOfCtx } from './integration'
import { integrationDirMissing } from '../../shared/integrationDir'
import { realArtifactGitDeps, type ArtifactGitDeps } from '../artifacts/artifactGit'
import type { RepoSettingsApplyResult, RepoSettingsCompareView, RepoSettingsSaveResult } from '../../shared/ipc/project'

/** 槽位引用的 modelProvider 是否存在（内置 + 自定义；读不了视为不存在）。 */
const modelProviderExists = (name: string): boolean => {
  try {
    return resolveProfile(name) !== undefined
  } catch {
    return false
  }
}
import { ensureTrusted as realEnsureTrusted } from '../session/trust'

import { DEFAULT_CONTEXT_WINDOWS, resolveContextLimit } from '../session/contextUsage'
import { contextLimitProblem, formatLimit } from '../../shared/contextLimit'

/** 解析结果里的 context 上限的时间线写法：0 / undefined = 不限，其余紧凑 token 数。 */
/** 写回子仓库列表；空的不留字段 */
function withSubRepos(cfg: ProjectConfig, list: SubRepoConfig[]): ProjectConfig {
  if (list.length > 0) cfg.subRepos = list
  else delete cfg.subRepos
  return cfg
}
const limitText = (v: number | undefined): string => (v === undefined || v <= 0 ? '不限' : formatLimit(v))
import { describeReport, planRestart, type RestartProgress, type RestartReport, type RestartScope } from '../../shared/restartPlan'
import { defaultSessions, REQUIRED_DEFAULT_ROLES } from '../store/projectStore'
import { USER, APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext, WindowId } from './types'
import type { AppController } from '../appController'

/** WorkerConfigService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type WorkerConfigServiceHost = Pick<AppController, 'baseEnv' | 'checkDispatch' | 'contexts' | 'deps' | 'promptVarsOf' | 'ptyHub' | 'pushProject' | 'quota' | 'requireBound' | 'roleSwitch' | 'settingsOps' | 'setup' | 'smartNetwork' | 'store'>

/** 临时禁用 / 启用的入参（TK-215）。 */
export interface DisableInput {
  disabled: boolean
  /** 自动恢复时间（ISO），仅禁用时有效 */
  until?: string
  reason?: string
}

/** worker 配置：新增 / 修改 / 删除、会话重启（C3） */
export class WorkerConfigService {
  private readonly h: WorkerConfigServiceHost

  constructor(h: WorkerConfigServiceHost) {
    this.h = h
  }

  private serialConfig<T>(ctx: ProjectContext, fn: () => Promise<T>): Promise<T> {
    const run = ctx.configChain.then(fn, fn)
    ctx.configChain = run.catch(() => undefined)
    return run
  }

  /** 配置变化后：同步上下文里的配置与会话名单、重写全部角色提示词、通知本项目窗口。 */
  private async applyConfig(ctx: ProjectContext, cfg: ProjectConfig): Promise<void> {
    ctx.cfg = cfg
    ctx.sessionNames = sessionNamesOf(this.h.deps.paths, cfg)
    await writePromptFiles(
      ctx.dir,
      cfg.sessions.map((s) => s.role),
      this.h.promptVarsOf(cfg)
    )
    this.h.pushProject(cfg.slug, IPC_PUSH.projectChanged, cfg)
    // 设置或清除全量测试命令、改每晚时间后，界面马上跟上
    ctx.fullTest.refresh()
    void ctx.checkSetup.tick().catch((e: unknown) => console.error('[合并检查] 检查状态失败：', e instanceof Error ? e.message : String(e)))
    // 打开或关闭合并前验证后，待合并的任务马上按新设置处理
    ctx.appMerge.kick()
  }

  /** agent worktree 的分支名按 dev / 正式版区分（I4），与 createProject / SessionManager 一致。 */
  worktreeBranchOpts(slug: string): { worktreeBranch: (role: string) => string } {
    return { worktreeBranch: (role) => this.h.deps.paths.worktreeBranch(slug, role) }
  }

  gitOps(): { resolveSessionCwd: typeof realResolveSessionCwd; ensureWorktree: typeof realEnsureWorktree } {
    return this.h.deps.session?.git ?? { resolveSessionCwd: realResolveSessionCwd, ensureWorktree: realEnsureWorktree }
  }

  /** 校验会话的 contextLimit：不低于 100k，不超过该会话模型的窗口（TK-92 的推断）。 */
  private checkContextLimit(limit: number | undefined, model: string, modelProvider: string): void {
    if (limit === undefined) return
    const windows = { ...DEFAULT_CONTEXT_WINDOWS, ...this.h.deps.settings.contextWindow }
    let official = true
    try {
      const p = resolveProfile(modelProvider)
      if (p) official = p.set['ANTHROPIC_BASE_URL'] === undefined
    } catch {
      official = modelProvider === 'claude-official'
    }
    const problem = contextLimitProblem(limit, resolveContextLimit({ configured: model, officialProfile: official }, windows).limit)
    if (problem) throw new Error(problem)
  }

  private checkModelAndProfile(patch: { model?: string; modelProvider?: string; profileSlot?: unknown }): void {
    if (patch.modelProvider !== undefined && !isKnownProfile(patch.modelProvider)) {
      throw new Error(`未知的 Model Provider：${patch.modelProvider}`)
    }
    if (patch.model !== undefined && patch.model.trim() === '') throw new Error('模型名不能为空')
    if (patch.profileSlot !== undefined && patch.profileSlot !== null && !isModelSlot(patch.profileSlot)) {
      throw new Error(`未知的 Profile 槽位：${String(patch.profileSlot)}`)
    }
  }

  /** 会话的有效模型 / modelProvider（TK-278）：绑定槽位时按项目引用的 Profile 解析。 */
  private effOf(ctx: ProjectContext, s: SessionConfig, profiles: ModelProfiles | undefined, projectProfile: string | undefined, defaults: ModelDefaults = this.currentDefaults()): SessionRuntimeResolution {
    return resolveSessionRuntime(s, { profiles, projectProfile, modelProviderExists, defaultModel: this.h.deps.settings.defaultModel ?? 'sonnet', defaults })
  }

  /** 当前的默认 Model Provider / 默认 Profile（TK-332）。 */
  private currentDefaults(): ModelDefaults {
    return this.h.smartNetwork.defaults()
  }

  /** 模型 Profile 内容或项目引用变化（TK-278）：运行中且绑定槽位、有效模型 / modelProvider / context 上限变了的会话标记「任务完成后自动重启」，并写时间线说明。返回受影响的会话名。 */
  async freshOnProfileChange(ctx: ProjectContext, prev: { profiles: ModelProfiles | undefined; projectProfile: string | undefined; defaults?: ModelDefaults }, what: string): Promise<string[]> {
    const changed: string[] = []
    const profiles = this.h.deps.settings.modelProfiles
    for (const s of ctx.cfg.sessions) {
      if (!s.profileSlot) continue
      const a = this.effOf(ctx, s, prev.profiles, prev.projectProfile, prev.defaults ?? this.currentDefaults())
      const b = this.effOf(ctx, s, profiles, ctx.cfg.modelProfile)
      if (a.awaitingNetwork !== undefined && b.awaitingNetwork !== undefined) continue // 两边都在等网络确认：确认后由智能 Profile 流程处理
      if (a.awaitingNetwork === undefined && b.awaitingNetwork === undefined && a.model === b.model && a.modelProvider === b.modelProvider && a.contextLimit === b.contextLimit) continue
      const rt = ctx.sessions.list().find((r) => r.role === s.role)
      // starting 也算：它可能在旧配置读到一半，标记后下一次启动会用新配置（最多多重启一次）
      if (!rt || !isRunningStatus(rt.status)) continue // 休眠 / 离线的会话下次启动自然用新配置
      await ctx.sessions.markFreshOnNextStart(s.role)
      await ctx.events
        .append({
          actor: APP_EVENT_ACTOR,
          kind: 'session_status',
          text:
            b.awaitingNetwork !== undefined
              ? `${rt.name} ${what}：改用智能 Profile ${b.awaitingNetwork}，确认当前网络后按新配置启动`
              : `${rt.name} ${what}：模型 ${a.model} → ${b.model}${a.modelProvider !== b.modelProvider ? `，Model Provider ${a.modelProvider} → ${b.modelProvider}` : ''}${a.contextLimit !== b.contextLimit ? `，context 上限 ${limitText(a.contextLimit)} → ${limitText(b.contextLimit)}` : ''}，当前任务完成后自动应用并重启`
        })
        .catch((e: unknown) => console.error('[模型 Profile] 写入事件失败：', errMsg(e)))
      changed.push(rt.name)
    }
    return changed
  }

  /** 清除项目对已删除 Profile 的引用（TK-278）：配置回退为不使用，写时间线提示。prevProfiles 是删除前的全局 Profile 集合。 */
  async clearModelProfileRef(ctx: ProjectContext, name: string, prevProfiles: ModelProfiles | undefined): Promise<void> {
    await this.serialConfig(ctx, async () => {
      const saved = await this.h.store.update(ctx.cfg.slug, (cfg) => {
        const next: ProjectConfig = { ...cfg }
        delete next.modelProfile
        return next
      })
      ctx.sessions.setProjectSettings(saved)
      await this.applyConfig(ctx, saved)
      await ctx.events
        .append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text: `引用的模型 Profile ${name} 已删除，项目回退为不使用` })
        .catch((e: unknown) => console.error('[模型 Profile] 写入事件失败：', errMsg(e)))
      await this.freshOnProfileChange(ctx, { profiles: prevProfiles, projectProfile: name }, '引用的模型 Profile 已删除')
    })
  }

  /**
   * 新增 worker（D-56，TK-290）：分配下一个编号 n（项目内自增、删除后不复用），内部角色 / 会话 / 目录名为 `w-<n>`；
   * `name` 是显示名（项目内唯一），缺省按槽位 / 模型自动生成。
   */
  async addWorker(
    windowId: WindowId,
    input: { model: string; modelProvider: string; name?: string; tier?: WorkerTier; contextLimit?: number; profileSlot?: import('../../shared/modelProfiles').ModelSlot }
  ): Promise<{ role: string }> {
    return this.addWorkerOnCtx(this.h.requireBound(windowId), input)
  }

  /** 校验新增 worker 的参数（不落盘）：agent 操控在生成待确认请求前调用，避免用户允许一个注定失败的请求（TK-358）。 */
  async validateNewWorker(ctx: ProjectContext, input: { model: string; modelProvider: string; name?: string; contextLimit?: number; profileSlot?: import('../../shared/modelProfiles').ModelSlot }): Promise<void> {
    this.checkModelAndProfile(input)
    const eff = this.effOf(ctx, { role: 'new', model: input.model, cwd: 'worktree', modelProvider: input.modelProvider, ...(input.profileSlot ? { profileSlot: input.profileSlot } : {}) }, this.h.deps.settings.modelProfiles, ctx.cfg.modelProfile)
    this.checkContextLimit(input.contextLimit, eff.model, eff.modelProvider)
    const name = input.name?.trim()
    if (name) {
      const problem = validateDisplayName(name, await this.otherDisplayNames(ctx))
      if (problem) throw new Error(`显示名不合法：${problem}`)
    }
  }

  /** 同上，直接给上下文（agent 操控 flagship_worker_add，TK-358）。 */
  async addWorkerOnCtx(
    ctx: ProjectContext,
    input: { model: string; modelProvider: string; name?: string; tier?: WorkerTier; contextLimit?: number; profileSlot?: import('../../shared/modelProfiles').ModelSlot }
  ): Promise<{ role: string }> {
    this.checkModelAndProfile(input)
    const effAdd = this.effOf(ctx, { role: 'new', model: input.model, cwd: 'worktree', modelProvider: input.modelProvider, ...(input.profileSlot ? { profileSlot: input.profileSlot } : {}) }, this.h.deps.settings.modelProfiles, ctx.cfg.modelProfile)
    this.checkContextLimit(input.contextLimit, effAdd.model, effAdd.modelProvider)
    return this.serialConfig(ctx, async () => {
      const roles = ctx.cfg.sessions.map((s) => s.role)
      const names = ctx.cfg.sessions.flatMap((s) => (s.displayName ? [s.displayName] : []))
      const workerId = nextWorkerIdOf(ctx.cfg)
      let role = internalRoleOf(workerId)
      // 极端情况：手工建过同名角色（w-n）——编号继续往后找，保证内部名不撞
      let id = workerId
      while (roles.includes(role)) role = internalRoleOf(++id)
      const name = input.name?.trim()
      if (name) {
        const problem = validateDisplayName(name, await this.otherDisplayNames(ctx))
        if (problem) throw new Error(`显示名不合法：${problem}`)
      }
      const displayName = name || autoDisplayName({ ...(input.profileSlot ? { profileSlot: input.profileSlot } : {}), model: input.model }, names)
      const session: SessionConfig = {
        role,
        model: input.model,
        cwd: 'worktree',
        modelProvider: input.modelProvider,
        kind: 'worker',
        workerId: id,
        displayName,
        ...(input.tier ? { tier: input.tier } : {}),
        ...(input.contextLimit !== undefined ? { contextLimit: input.contextLimit } : {}),
        ...(input.profileSlot ? { profileSlot: input.profileSlot } : {})
      }
      await this.addSessionConfig(ctx, session, { nextWorkerId: id + 1 })
      return { role }
    })
  }

  /** 新增一个带 worktree 的会话（worker / Monitor 共用）：先渲染提示词并准备 worktree，失败时不改任何配置；调用方须已在 serialConfig 内。 */
  private async addSessionConfig(ctx: ProjectContext, session: SessionConfig, extra: Partial<Pick<ProjectConfig, 'nextWorkerId'>> = {}): Promise<void> {
    const role = session.role
    const next: ProjectConfig = { ...ctx.cfg, ...extra, sessions: [...ctx.cfg.sessions, session] }
    // 先渲染一遍提示词并准备 worktree：失败时不改任何配置。
    const vars = this.h.promptVarsOf(next)
    for (const s of next.sessions) renderPrompt(s.role, vars)
    const git = this.gitOps()
    const resolved = await git.resolveSessionCwd(next, session, this.worktreeBranchOpts(next.slug))
    // 新建 worktree 后执行项目配置的初始化钩子；失败不阻止新增，结果在会话建好后记录。
    const ensured = await this.h.setup.ensure(git, next, session, resolved)
    await (this.h.deps.session?.ensureTrusted ?? ((d: string) => realEnsureTrusted(d)))(resolved.dir)
    const saved = await this.h.store.update(ctx.cfg.slug, (cfg) => {
      if (cfg.sessions.some((s) => s.role === role)) throw new Error(`角色 ${role} 已存在`)
      assertRoleAllowed(role)
      return { ...cfg, ...extra, sessions: [...cfg.sessions, session] }
    })
    ctx.sessions.addSession(session)
    if (ensured.setup) await ctx.sessions.reportSetup(role, ensured.setup)
    await this.applyConfig(ctx, saved)
    // 新建的 worktree 里补齐子仓库（TK-706）
    if (ensured.created) void ctx.subRepos.syncMounts()
    void this.h.settingsOps.recordCustomModel(session.model) // TK-217：非预设模型记入"用过的自定义模型"
    // 启动失败（如 claude 异常）体现在会话状态上，不回滚配置：用户可在界面重启或删除。
    await ctx.sessions.start(role)
  }

  /** 手动重新运行 worktree 初始化（对已存在的 worktree 执行同一命令；会话忙时也允许）。失败以结果返回，不抛出。 */
  async rerunWorktreeSetup(windowId: WindowId, role: string): Promise<{ ok: boolean; error?: string }> {
    const ctx = this.h.requireBound(windowId)
    const r = await ctx.sessions.rerunSetup(role)
    return r.ok ? { ok: true } : { ok: false, error: r.error }
  }

  /** 修改项目的非破坏性设置：名称、目标、worktree 初始化命令、合并检查等（null 清除）。worktree 初始化只影响之后新建的 worktree；合并检查写进 reviewer / worker 提示词。 */
  async updateProjectSettings(
    windowId: WindowId,
    patch: ProjectSettingsPatch
  ): Promise<ProjectConfig> {
    return this.updateProjectSettingsOnCtx(this.h.requireBound(windowId), patch)
  }

  /** 同上，但直接给上下文（MCP 工具 / 模型 Profile 引用清理用，TK-278）。 */
  async updateProjectSettingsOnCtx(
    ctx: ProjectContext,
    patch: ProjectSettingsPatch
  ): Promise<ProjectConfig> {
    return this.serialConfig(ctx, () => this.applyProjectPatchLocked(ctx, patch))
  }

  /** app 自己改子仓库列表（重新扫描、转换旧配置等）：落盘并更新 worker 的提示词。有没有子仓库决定要不要 reviewer，变了就跟着切换。 */
  editSubRepos(ctx: ProjectContext, edit: (list: SubRepoConfig[]) => SubRepoConfig[]): Promise<void> {
    return this.serialConfig(ctx, async () => {
      const before = switchOn(ctx.cfg, 'appMerge')
      const edited = (cfg: ProjectConfig): ProjectConfig => {
        const next = withSubRepos({ ...cfg }, edit(cfg.subRepos ?? []))
        // 没有子仓库以后，app 合并要先有合并检查
        if (!next.subRepos?.length && !next.mergeChecks?.commands.length) delete next.appMerge
        return next
      }
      if (before && !switchOn(edited(ctx.cfg), 'appMerge')) await this.h.roleSwitch.check(ctx, 'appMerge', false)
      const saved = await this.h.store.update(ctx.cfg.slug, edited)
      ctx.sessions.setProjectSettings(saved)
      await this.applyConfig(ctx, saved)
      if (switchOn(saved, 'appMerge') !== before) await this.h.roleSwitch.changed(ctx, 'appMerge', APP_EVENT_ACTOR)
    })
  }

  /** 项目设置 patch 的实际应用（调用方须已持有配置串行权）：校验 + 落盘 + 生效 + 时间线。 */
  private async applyProjectPatchLocked(ctx: ProjectContext, input: ProjectSettingsPatch): Promise<ProjectConfig> {
    // 调研依赖「消息直达 Architect」：只关后者时一起关掉
    const patch: ProjectSettingsPatch = input.directToArchitect !== undefined && input.directToArchitect !== true && input.research === undefined && ctx.cfg.research ? { ...input, research: null } : input
    const prevProfile = ctx.cfg.modelProfile
    const subRepos = patch.subRepos !== undefined ? await ctx.subRepoList.planEdit(patch.subRepos) : undefined
    const setSwitches = (next: ProjectConfig): ProjectConfig => {
      for (const k of ROLE_SWITCH_KEYS) {
        if (patch[k] === true) next[k] = true
        else if (patch[k] !== undefined) delete next[k]
      }
      return subRepos ? withSubRepos(next, subRepos.list) : next
    }
    const after = setSwitches({ ...ctx.cfg })
    const toggled = ROLE_SWITCH_KEYS.filter((k) => switchOn(after, k) !== switchOn(ctx.cfg, k))
    // 因为有子仓库而由 app 合并的，reviewer 的目录不合适也照样切换
    for (const k of toggled) if (k !== 'appMerge' || !after.subRepos?.length) await this.h.roleSwitch.check(ctx, k, switchOn(after, k))
    const releaseProblem = patch.mergeChecks?.full?.autoRelease === true ? await releaseMethodProblem(ctx.cfg.repoPath) : undefined
    const saved = await this.h.store.update(ctx.cfg.slug, (cfg) => {
      const next: ProjectConfig = { ...cfg }
      if (patch.name !== undefined) next.name = patch.name
      if (patch.goal !== undefined) next.goal = patch.goal
      if (patch.icon === null) delete next.icon
      else if (patch.icon !== undefined) next.icon = patch.icon
      if (patch.themeColor === null) delete next.themeColor
      else if (patch.themeColor !== undefined) next.themeColor = patch.themeColor
      if (patch.releaseBranch === null || patch.releaseBranch === '') delete next.releaseBranch
      else if (patch.releaseBranch !== undefined) next.releaseBranch = patch.releaseBranch
      if (patch.worktreeSetup === null) delete next.worktreeSetup
      else if (patch.worktreeSetup !== undefined) next.worktreeSetup = patch.worktreeSetup
      if (patch.mergeChecks !== undefined) {
        const mc = normalizeMergeChecks(patch.mergeChecks)
        // 只在打开时检查：脚本后来不见了，不妨碍保存别的设置
        if (mc?.full?.autoRelease && !cfg.mergeChecks?.full?.autoRelease && releaseProblem !== undefined) throw new Error(releaseProblem)
        if (mc) next.mergeChecks = mc
        else delete next.mergeChecks
      }
      if (patch.extraPrompts !== undefined) {
        const normalized = normalizeExtraPrompts(patch.extraPrompts)
        if (normalized) next.extraPrompts = normalized
        else delete next.extraPrompts
      }
      if (patch.autoHibernate === null) delete next.autoHibernate
      else if (patch.autoHibernate !== undefined) next.autoHibernate = patch.autoHibernate
      if (patch.modelProfile === null || patch.modelProfile === '') delete next.modelProfile
      else if (patch.modelProfile !== undefined) {
        if (patch.modelProfile !== USE_DEFAULT && this.h.deps.settings.modelProfiles?.[patch.modelProfile] === undefined && this.h.deps.settings.smartProfiles?.[patch.modelProfile] === undefined) {
          throw new Error(`未知的模型 Profile：${patch.modelProfile}`)
        }
        next.modelProfile = patch.modelProfile
      }
      if (patch.artifactDir === null || patch.artifactDir === '') delete next.artifactDir
      else if (patch.artifactDir !== undefined) {
        const r = normalizeArtifactDir(patch.artifactDir)
        if ('error' in r) throw new Error(r.error)
        next.artifactDir = r.dir
      }
      setSwitches(next)
      if (patch.pushAfterMerge === true) next.pushAfterMerge = true
      else if (patch.pushAfterMerge !== undefined) delete next.pushAfterMerge
      if (patch.researchSlot === null) delete next.researchSlot
      else if (patch.researchSlot !== undefined) next.researchSlot = patch.researchSlot
      if (next.research && !next.directToArchitect) throw new Error('「调研交给只读临时 agent」要和「消息直达 Architect」一起打开')
      // 有子仓库时可以先不设：缺设置的任务会等着，并提示用户
      if (next.appMerge && !next.subRepos?.length && !next.mergeChecks?.commands.length) throw new Error(cfg.appMerge ? '「app 自动合并」打开时不能清除合并检查，请先关闭它' : '还没有设置合并检查，不能打开「app 自动合并」')
      if (patch.mergeChecks?.verify?.enabled && !cfg.mergeChecks?.verify?.enabled && !switchOn(next, 'appMerge')) throw new Error('「合并前验证」要先打开「app 自动合并」')
      return next
    })
    ctx.sessions.setProjectSettings(saved)
    await this.applyConfig(ctx, saved)
    if (subRepos) void ctx.subRepoList.edited(subRepos.recheck).catch((e: unknown) => console.error('[子仓库] 检查远端失败：', errMsg(e)))
    for (const k of toggled) await this.h.roleSwitch.changed(ctx, k, USER)
    // 项目引用的 Profile 变了（TK-278）：绑定槽位的运行中会话按新引用标记重启，并写时间线
    if (patch.modelProfile !== undefined && (patch.modelProfile === null || patch.modelProfile === '' ? prevProfile !== undefined : patch.modelProfile !== prevProfile)) {
      await ctx.events
        .append({ actor: USER, kind: 'session_status', text: patch.modelProfile === null || patch.modelProfile === '' ? `项目已取消引用模型 Profile${prevProfile ? `（原 ${prevProfile}）` : ''}` : patch.modelProfile === USE_DEFAULT ? '项目已改为使用默认模型 Profile' : `项目已改为引用模型 Profile ${patch.modelProfile}` })
        .catch((e: unknown) => console.error('[模型 Profile] 写入事件失败：', errMsg(e)))
      await this.freshOnProfileChange(ctx, { profiles: this.h.deps.settings.modelProfiles, projectProfile: prevProfile }, '项目引用的模型 Profile 已变更')
      await this.h.smartNetwork.refresh() // 改为 / 不再引用智能 Profile（TK-333）：开始 / 停止网络检测，必要时弹确认框
      await this.h.quota.syncBadges().catch((e: unknown) => console.error('[限额] 同步徽标失败：', errMsg(e)))
    }
    return saved
  }

  /** 修改会话的模型 / Model Provider / 档位；运行中的会话需重启后生效（running 告知界面）。名字不可改。 */
  async updateSession(windowId: WindowId, role: string, patch: SessionPatch): Promise<{ running: boolean }> {
    return this.updateSessionOnCtx(this.h.requireBound(windowId), role, patch)
  }

  /** 同项目内其他 worker / Monitor / scheduler 的显示名（排除 exceptRole 这个会话自己）。 */
  private async otherDisplayNames(ctx: ProjectContext, exceptRole?: string): Promise<string[]> {
    const workers = ctx.cfg.sessions.filter((s) => s.role !== exceptRole).flatMap((s) => (s.displayName ? [s.displayName] : []))
    const [monitors, schedulers] = await Promise.all([ctx.monitors.list(), ctx.schedulers.list()])
    return [...workers, ...monitors.map((m) => m.config.displayName ?? m.name), ...schedulers.map((x) => x.name)]
  }

  /**
   * 校验会话修改（不落盘）：角色存在、档位只给 worker、显示名合法且唯一、context 上限不超过修改后有效模型的窗口。
   * updateSessionOnCtx 执行前调用；agent 操控（TK-356）在生成待确认请求前也调用，避免用户允许一个注定失败的请求。
   */
  async validateSessionPatch(ctx: ProjectContext, role: string, patch: SessionPatch): Promise<{ target: SessionConfig; nextCfg: SessionConfig }> {
    this.checkModelAndProfile(patch)
    const target = ctx.cfg.sessions.find((s) => s.role === role)
    if (!target) throw new Error(`角色 ${role} 不属于当前项目`)
    if (patch.tier !== undefined && !isWorker(target)) throw new Error(`只有 worker 可以设置档位，${role} 不是 worker`)
    if (patch.displayName !== undefined) {
      if (target.workerId === undefined) throw new Error(`${role} 没有编号，不能设置显示名（只有 architect 与 worker 有）`)
      const problem = validateDisplayName(patch.displayName, await this.otherDisplayNames(ctx, role))
      if (problem) throw new Error(`显示名不合法：${problem}`)
    }
    // 上限按修改后的模型 / profile 校验（只改模型也要保证已有上限不超过新模型的窗口）。
    const nextCfg = applySessionPatch(target, patch)
    // 绑定槽位时按解析后的有效模型 / modelProvider 校验上限（TK-278）
    const effNext = this.effOf(ctx, nextCfg, this.h.deps.settings.modelProfiles, ctx.cfg.modelProfile)
    this.checkContextLimit(nextCfg.contextLimit, effNext.model, effNext.modelProvider)
    return { target, nextCfg }
  }

  /** 同上，但直接给上下文（MCP 工具用，TK-278）。 */
  async updateSessionOnCtx(ctx: ProjectContext, role: string, patch: SessionPatch): Promise<{ running: boolean }> {
    return this.serialConfig(ctx, () => this.applySessionPatchLocked(ctx, role, patch))
  }

  /** 会话 patch 的实际应用（调用方须已持有配置串行权）：校验 + 落盘 + 生效 + 时间线。 */
  private async applySessionPatchLocked(ctx: ProjectContext, role: string, patch: SessionPatch): Promise<{ running: boolean }> {
    const { target, nextCfg } = await this.validateSessionPatch(ctx, role, patch)
    const effBefore = this.effOf(ctx, target, this.h.deps.settings.modelProfiles, ctx.cfg.modelProfile)
    const effNext = this.effOf(ctx, nextCfg, this.h.deps.settings.modelProfiles, ctx.cfg.modelProfile)
    const saved = await this.h.store.update(ctx.cfg.slug, (cfg) => ({
      ...cfg,
      sessions: cfg.sessions.map((s) => (s.role === role ? applySessionPatch(s, patch) : s))
    }))
    ctx.sessions.updateSessionConfig(role, patch)
    // 模型 / Model Provider 实际变了（TK-218）：下一次启动以新会话启动，确保新模型生效；档位 / context 上限等其他改动不置位。
    // 绑定槽位的会话（TK-278）：按解析后的有效值判断（改槽位 / 项目引用的 Profile 内容变化也会改有效值）
    const modelChanged = (patch.model !== undefined && patch.model !== target.model) || effNext.model !== effBefore.model
    const profileChanged = (patch.modelProvider !== undefined && patch.modelProvider !== target.modelProvider) || effNext.modelProvider !== effBefore.modelProvider
    if (modelChanged || profileChanged) {
      await ctx.sessions.markFreshOnNextStart(role)
      const what = [modelChanged ? `模型已改为 ${effNext.model}` : '', profileChanged ? `Model Provider 已改为 ${effNext.modelProvider}` : ''].filter(Boolean).join('，')
      await ctx.events
        .append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text: `${ctx.sessionNames[role]} ${what}，下次启动以新会话启动（丢弃旧上下文）` })
        .catch((e: unknown) => console.error('[会话配置] 写入事件失败：', errMsg(e)))
    }
    if (patch.displayName !== undefined && patch.displayName !== target.displayName) {
      await ctx.events
        .append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text: `${workerRef(target.workerId ?? 0)} 显示名：${target.displayName ?? '（无）'} → ${patch.displayName}` })
        .catch((e: unknown) => console.error('[会话配置] 写入事件失败：', errMsg(e)))
    }
    await this.applyConfig(ctx, saved)
    if (profileChanged) await this.h.quota.syncBadges().catch((e: unknown) => console.error('[限额] 同步徽标失败：', errMsg(e))) // TK-276：旧 profile 的限额徽标随之清掉
    if (patch.model !== undefined) void this.h.settingsOps.recordCustomModel(patch.model) // TK-217
    const rt = ctx.sessions.list().find((r) => r.role === role)
    return { running: rt !== undefined && isRunningStatus(rt.status) }
  }

  // ---- 项目设置保存到 git 仓库（D-6 / TK-21）----

  private artifactGitOps(): ArtifactGitDeps {
    return this.h.deps.artifactGit ?? realArtifactGitDeps(() => this.h.baseEnv)
  }

  /** 文件内容摘要（界面展示用）。 */
  private digestOf(text: string): { sha256: string; bytes: number } {
    return { sha256: createHash('sha256').update(text).digest('hex').slice(0, 12), bytes: Buffer.byteLength(text, 'utf8') }
  }

  /**
   * 设置文件所在的目录 = 主工作目录（检出主工作分支的目录，本机看板 TK-48），不是项目的仓库目录 repoPath：
   * 仓库目录检出的可能是别的分支，读写都不能碰它。主工作目录还没创建时读取退回仓库目录——readFromRepo 在那里只会走
   * `git show <主工作分支>:<路径>`（只读 git 对象，不碰工作区）；写入则直接报「主工作目录尚未创建」。
   */
  private async settingsRepoDir(ctx: ProjectContext): Promise<string> {
    const loc = await integrationLocationOfCtx(ctx)
    return loc.exists ? loc.dir : ctx.cfg.repoPath
  }

  /** 「保存到仓库」写入的目录：必须是已经存在的主工作目录，否则直接说明原因（不写仓库目录）。 */
  private async settingsRepoDirForWrite(ctx: ProjectContext): Promise<string> {
    const loc = await integrationLocationOfCtx(ctx)
    if (!loc.exists) throw new Error(integrationDirMissing({ dir: loc.dir, branch: loc.branch }))
    return loc.dir
  }

  /** 读取仓库里的设置文件并解析；文件不存在返回 undefined，不合法抛错。 */
  private async readRepoSettings(ctx: ProjectContext): Promise<ProjectSettingsFile | undefined> {
    const text = await readFromRepo(await this.settingsRepoDir(ctx), ctx.cfg.mainBranch, this.artifactGitOps())
    if (text === undefined) return undefined
    return parseProjectSettings(text)
  }

  /** 「读取仓库文件并与本地比较」（界面「保存到仓库 / 从仓库读取」按钮的状态展示）。 */
  async compareRepoProjectSettings(windowId: WindowId): Promise<RepoSettingsCompareView> {
    const ctx = this.h.requireBound(windowId)
    const text = await readFromRepo(await this.settingsRepoDir(ctx), ctx.cfg.mainBranch, this.artifactGitOps())
    if (text === undefined) return { status: 'missing' }
    const digest = this.digestOf(text)
    let file: ProjectSettingsFile
    try {
      file = parseProjectSettings(text)
    } catch (e) {
      return { status: 'invalid', error: e instanceof Error ? e.message : String(e) }
    }
    const diff = diffProjectSettings(ctx.cfg, file)
    if (diff.length === 0) return { status: 'identical', digest, savedAt: file.savedAt }
    return { status: 'diff', digest, savedAt: file.savedAt, diff }
  }

  /** 「保存到仓库」：序列化当前可移植字段写入主工作目录并提交；内容一致时不提交。 */
  async saveRepoProjectSettings(windowId: WindowId): Promise<RepoSettingsSaveResult> {
    const ctx = this.h.requireBound(windowId)
    const text = serializeProjectSettings(ctx.cfg)
    const r = await saveToRepo(await this.settingsRepoDirForWrite(ctx), ctx.cfg.mainBranch, text, this.artifactGitOps())
    return { commit: r.commit ?? null }
  }

  /**
   * 计算应用方案（不落盘）：可移植项目字段差异 → 项目 patch；本地已有会话的可移植字段差异 → 会话 patch。
   * 与设置页保存同一条校验（在这里预检，应用时走既有路径再校验一遍）；会话的增删与 kind / cwd 变化
   * 不在线修改，进 skipped 说明。全部校验通过才返回，任何不合法抛错（不部分应用）。
   */
  private repoApplyPlan(ctx: ProjectContext, file: ProjectSettingsFile): { patch: ProjectSettingsPatch; sessions: Array<{ role: string; patch: SessionPatch }>; skipped: string[] } {
    const s = file.settings
    const cur = ctx.cfg
    const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
    const patch: ProjectSettingsPatch = {}
    if (!same(cur.name, s.name)) patch.name = s.name
    if (!same(cur.goal, s.goal)) patch.goal = s.goal
    if (!same(cur.releaseBranch, s.releaseBranch)) patch.releaseBranch = s.releaseBranch ?? null
    if (!same(cur.icon, s.icon)) patch.icon = s.icon ?? null
    if (!same(cur.themeColor, s.themeColor)) patch.themeColor = s.themeColor ?? null
    if (!same(cur.artifactDir, s.artifactDir)) patch.artifactDir = s.artifactDir ?? null
    if (!same(cur.worktreeSetup, s.worktreeSetup)) patch.worktreeSetup = s.worktreeSetup ?? null
    if (!same(cur.mergeChecks, s.mergeChecks)) patch.mergeChecks = s.mergeChecks ?? null
    if (!same(cur.extraPrompts, s.extraPrompts)) patch.extraPrompts = s.extraPrompts ?? null
    if (!same(cur.autoHibernate, s.autoHibernate)) patch.autoHibernate = s.autoHibernate ?? null
    if (!same(cur.modelProfile, s.modelProfile)) patch.modelProfile = s.modelProfile ?? null
    // 预检（与 updateProjectSettings / applyProjectPatchLocked 同一条规则；应用时会再校验一遍）
    if (patch.name !== undefined && patch.name.trim() === '') throw new Error('项目名称不能为空')
    if (patch.mergeChecks !== undefined && patch.mergeChecks !== null) {
      const mc = normalizeMergeChecks(patch.mergeChecks)
      if (!mc) throw new Error('合并检查不能为空')
    }
    if (patch.extraPrompts !== undefined && patch.extraPrompts !== null) {
      const p = normalizeExtraPrompts(patch.extraPrompts)
      if (!p) throw new Error('附加提示词不能为空')
    }
    if (patch.artifactDir !== undefined && patch.artifactDir !== null) {
      const r = normalizeArtifactDir(patch.artifactDir)
      if ('error' in r) throw new Error(r.error)
    }
    if (patch.modelProfile !== undefined && patch.modelProfile !== null && patch.modelProfile !== '' && patch.modelProfile !== USE_DEFAULT) {
      if (this.h.deps.settings.modelProfiles?.[patch.modelProfile] === undefined && this.h.deps.settings.smartProfiles?.[patch.modelProfile] === undefined) {
        throw new Error(`未知的模型 Profile：${patch.modelProfile}`)
      }
    }

    const skipped: string[] = []
    const sessions: Array<{ role: string; patch: SessionPatch }> = []
    const fileRoles = new Set(s.sessions.map((x) => x.role))
    for (const fs of s.sessions) {
      const ls = cur.sessions.find((x) => x.role === fs.role)
      if (!ls) {
        skipped.push(`${fs.role}（本地没有这个会话，不自动新增）`)
        continue
      }
      if ((fs.kind ?? 'worker') !== (ls.kind ?? 'worker')) {
        skipped.push(`${fs.role}（会话类型变化不支持在线修改，保持不变）`)
        continue
      }
      if (fs.cwd !== ls.cwd) {
        skipped.push(`${fs.role}（运行目录变化不支持在线修改，保持不变）`)
        continue
      }
      const sp: SessionPatch = {}
      if (fs.model !== ls.model) sp.model = fs.model
      if (fs.modelProvider !== ls.modelProvider) sp.modelProvider = fs.modelProvider
      if ((fs.tier ?? null) !== (ls.tier ?? null)) sp.tier = fs.tier ?? null
      if ((fs.contextLimit ?? null) !== (ls.contextLimit ?? null)) sp.contextLimit = fs.contextLimit ?? null
      if ((fs.profileSlot ?? null) !== (ls.profileSlot ?? null)) sp.profileSlot = fs.profileSlot ?? null
      if (fs.displayName !== undefined && fs.displayName !== ls.displayName) sp.displayName = fs.displayName
      else if (fs.displayName === undefined && ls.displayName !== undefined) skipped.push(`${fs.role}（文件里没有显示名，不清除本地显示名）`)
      if (Object.keys(sp).length > 0) {
        // 预校验（validateSessionPatch 不落盘）：模型 / Profile / 显示名 / context 上限
        this.validateSessionPatch(ctx, fs.role, sp)
        sessions.push({ role: fs.role, patch: sp })
      }
    }
    for (const ls of cur.sessions) {
      if (!fileRoles.has(ls.role)) skipped.push(`${ls.role}（文件里没有这个会话，保持不变）`)
    }
    return { patch, sessions, skipped }
  }

  /** 「从仓库读取」：读文件 → 校验 → 应用可移植字段（项目字段 + 本地已有会话的字段），生效机制与设置页手改一致。 */
  async applyRepoProjectSettings(windowId: WindowId): Promise<RepoSettingsApplyResult> {
    const ctx = this.h.requireBound(windowId)
    const file = await this.readRepoSettings(ctx)
    if (!file) throw new Error(`仓库里没有 ${settingsFileName(ctx.cfg.mainBranch)}，无法读取项目设置`)
    const { patch, sessions, skipped } = this.repoApplyPlan(ctx, file)
    const saved = await this.serialConfig(ctx, async () => {
      const before = ctx.cfg
      try {
        if (Object.keys(patch).length > 0) await this.applyProjectPatchLocked(ctx, patch)
        for (const { role, patch: sp } of sessions) await this.applySessionPatchLocked(ctx, role, sp)
      } catch (e) {
        // 理论上预检已拦截全部错误；若仍失败（如并发改动），回滚到应用前，不部分应用
        if (ctx.cfg !== before) {
          const restored = await this.h.store.update(before.slug, () => before)
          ctx.sessions.setProjectSettings(restored)
          await this.applyConfig(ctx, restored)
        }
        throw e
      }
      await ctx.events
        .append({ actor: USER, kind: 'session_status', text: `已从仓库读取项目设置（${settingsFileName(ctx.cfg.mainBranch)}）${skipped.length > 0 ? `；未应用：${skipped.join('、')}` : ''}` })
        .catch((e: unknown) => console.error('[项目设置] 写入事件失败：', errMsg(e)))
      return ctx.cfg // applySessionPatchLocked / applyProjectPatchLocked 内部已更新 ctx.cfg
    })
    return { cfg: saved, skipped }
  }

  /** 界面入口：临时禁用 / 启用 worker（TK-215）。 */
  async setWorkerDisabled(windowId: WindowId, role: string, input: DisableInput): Promise<void> {
    await this.setDisabled(this.h.requireBound(windowId), role, input, USER)
  }

  /**
   * 临时禁用 / 启用 worker（TK-215，界面与 MCP worker_set_disabled 共用）。
   * 禁用：立即不再接受派单；手上没有任务就马上下线，有任务则做完（进入 review / 被释放 / 合并）再下线；不会被自动拉起。
   * 启用（或到 until 自动恢复）：清除禁用、启动会话、重新参与派单。
   */
  async setDisabled(ctx: ProjectContext, role: string, input: DisableInput, actor: string, now: number = Date.now()): Promise<{ text: string }> {
    const session = ctx.cfg.sessions.find((s) => s.role === role)
    if (!session) throw new Error(`角色 ${role} 不属于当前项目`)
    if (!isWorker(session)) throw new Error(`只有 worker 可以禁用，${role} 不是 worker`)
    const name = ctx.sessionNames[role]
    let disabled: WorkerDisabled | null = null
    if (input.disabled) {
      if (input.until !== undefined && (Number.isNaN(Date.parse(input.until)) || Date.parse(input.until) <= now)) throw new Error('自动恢复时间必须是未来的有效时间（ISO 格式）')
      const reason = input.reason?.trim()
      disabled = { since: new Date(now).toISOString(), ...(input.until !== undefined ? { until: new Date(Date.parse(input.until)).toISOString() } : {}), ...(reason ? { reason } : {}) }
    }
    await this.serialConfig(ctx, async () => {
      const patch = { disabled }
      const saved = await this.h.store.update(ctx.cfg.slug, (cfg) => ({ ...cfg, sessions: cfg.sessions.map((s) => (s.role === role ? applySessionPatch(s, patch) : s)) }))
      ctx.sessions.updateSessionConfig(role, patch)
      await this.applyConfig(ctx, saved)
    })
    const text = disabled
      ? `${name} 已临时禁用${disabled.until ? `（到 ${disabled.until} 自动恢复）` : '（手动启用前一直禁用）'}${disabled.reason ? `：${disabled.reason}` : ''}；不再接受派单，手上任务做完后下线`
      : `${name} 已启用，重新参与派单`
    await ctx.events.append({ actor, kind: 'session_status', ref: name, text }).catch((e: unknown) => console.error('[禁用] 写入事件失败：', errMsg(e)))
    if (disabled) await this.enforceDisabled(ctx, now)
    else await this.resumeSession(ctx, role)
    // 停用标记变了但会话状态可能没变（本来就离线 / 仍在做任务）：也要推给界面
    this.h.pushProject(ctx.cfg.slug, IPC_PUSH.sessions, sessionViews(ctx, ctx.sessions.list()))
    return { text }
  }

  private async resumeSession(ctx: ProjectContext, role: string): Promise<void> {
    ctx.manuallyStopped.delete(ctx.sessionNames[role])
    await ctx.sessions.start(role).catch((e: unknown) => console.error(`[禁用] 启动 ${role} 失败：`, errMsg(e)))
    void this.h.checkDispatch()
  }

  /**
   * 落实禁用（定期 + 任务状态变化时调用）：到 until 自动恢复；其余被禁用的 worker——没有占用中的任务就停止会话并标记手动停止
   * （不被自动拉起 / 不算意外离线），有任务则保持运行、不标记（任务离开 in_progress / rejected 后下一轮停止）。
   */
  async enforceDisabled(ctx: ProjectContext, now: number = Date.now()): Promise<void> {
    const disabledSessions = ctx.cfg.sessions.filter((s) => isWorker(s) && s.disabled)
    if (disabledSessions.length === 0) return
    const tasks = await ctx.board.listTasks().catch(() => [])
    for (const s of disabledSessions) {
      const name = ctx.sessionNames[s.role]
      const until = s.disabled?.until
      if (until !== undefined && Date.parse(until) <= now) {
        await this.setDisabled(ctx, s.role, { disabled: false }, APP_EVENT_ACTOR, now).catch((e: unknown) => console.error(`[禁用] 自动恢复 ${name} 失败：`, errMsg(e)))
        continue
      }
      if (tasks.some((t) => t.assignee === name && OCCUPYING.has(t.status))) {
        ctx.manuallyStopped.delete(name)
        continue
      }
      ctx.manuallyStopped.add(name)
      const rt = ctx.sessions.list().find((r) => r.name === name)
      if (rt && !isStoppedStatus(rt.status)) {
        try {
          await ctx.sessions.stop(s.role, { persistStopped: true })
          await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', ref: name, text: `${name} 已禁用且手上没有任务，已下线` }).catch(() => undefined)
        } catch (e) {
          console.error(`[禁用] 停止 ${name} 失败：`, errMsg(e))
        }
      }
    }
  }

  /** 全部已激活项目的禁用落实（定时器调用）。 */
  async enforceAllDisabled(now: number = Date.now()): Promise<void> {
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      await this.enforceDisabled(ctx, now).catch((e: unknown) => console.error(`[禁用] 项目 ${ctx.cfg.slug} 落实失败：`, errMsg(e)))
    }
  }

  /**
   * 删除 worker（仅限 worker，含自定义名）：有未完成任务时拒绝；停止会话并从配置删除。
   * worktree 与分支保留，返回其路径供界面提示。
   */
  async removeWorker(windowId: WindowId, role: string): Promise<{ worktree: string }> {
    return this.removeWorkerOnCtx(this.h.requireBound(windowId), role)
  }

  /** 同上，直接给上下文（agent 操控 flagship_worker_remove，TK-358）。 */
  async removeWorkerOnCtx(ctx: ProjectContext, role: string): Promise<{ worktree: string }> {
    return this.serialConfig(ctx, async () => {
      const session = ctx.cfg.sessions.find((s) => s.role === role)
      if (!session) throw new Error(`角色 ${role} 不属于当前项目`)
      if (!isWorker(session)) throw new Error(`只能删除 worker，不能删除 ${role}`)
      const name = ctx.sessionNames[role]
      const blocking = unfinishedTasksOf(await ctx.board.listTasks(), name)
      if (blocking.length > 0) {
        throw new Error(`${name} 还有未完成的任务，无法删除：${blocking.map((t) => `${t.id}（${t.status}）`).join('、')}`)
      }
      return { worktree: await this.dropSession(ctx, session) }
    })
  }

  /** 停止并从配置删除一个会话（worker / Monitor 共用），worktree 与分支保留；返回 worktree 路径。调用方须已在 serialConfig 内。 */
  private async dropSession(ctx: ProjectContext, session: SessionConfig): Promise<string> {
    const role = session.role
    const name = ctx.sessionNames[role]
    const worktree = (await this.gitOps().resolveSessionCwd(ctx.cfg, session, this.worktreeBranchOpts(ctx.cfg.slug))).dir
    await ctx.sessions.removeSession(role)
    this.h.ptyHub.detach(name)
    const saved = await this.h.store.update(ctx.cfg.slug, (cfg) => ({ ...cfg, sessions: cfg.sessions.filter((s) => s.role !== role) }))
    await this.applyConfig(ctx, saved)
    await rm(promptFilePath(ctx.dir, role), { force: true })
    return worktree
  }

  /** 创建 Monitor 会话（TK-120）：在主工作目录里只读工作（TK-660），kind=monitor；默认模型 sonnet、context 上限 200k（窗口不够时不设上限）。 */
  createMonitorSession(ctx: ProjectContext, role: string, model?: string): Promise<void> {
    return this.serialConfig(ctx, async () => {
      const modelProvider = ctx.cfg.sessions.find((s) => s.role === 'architect')?.modelProvider ?? ctx.cfg.sessions[0]?.modelProvider ?? 'claude-official'
      const useModel = model?.trim() || 'sonnet'
      let contextLimit: number | undefined = 200_000
      try {
        this.checkContextLimit(contextLimit, useModel, modelProvider)
      } catch {
        contextLimit = undefined
      }
      await this.addSessionConfig(ctx, { role, model: useModel, cwd: 'integration', modelProvider, kind: 'monitor', ...(contextLimit === undefined ? {} : { contextLimit }) })
    })
  }

  /** 改 Monitor 会话的工作目录类型（迁移与退回，TK-660）：写回配置，会话下次以新会话在新目录启动。 */
  setMonitorCwd(ctx: ProjectContext, role: string, cwd: CwdKind): Promise<void> {
    return this.serialConfig(ctx, async () => {
      const saved = await this.h.store.update(ctx.cfg.slug, (cfg) => ({ ...cfg, sessions: cfg.sessions.map((s) => (s.role === role ? { ...s, cwd } : s)) }))
      await ctx.sessions.relocate(role, cwd)
      await this.applyConfig(ctx, saved)
    })
  }

  removeMonitorSession(ctx: ProjectContext, role: string): Promise<void> {
    return this.serialConfig(ctx, async () => {
      const session = ctx.cfg.sessions.find((s) => s.role === role)
      if (session) await this.dropSession(ctx, session)
    })
  }

  /**
   * 批量重启一个项目的会话：按范围 / 角色挑选，onlyIdle 跳过忙碌的，调用者自己排最后；按会话串行，进度推送给窗口，写一条事件。
   * 调用者（MCP 调用）自己的重启推迟到本次调用返回之后，避免在重启自己时中断执行。
   */
  async restartSessionsOf(
    ctx: ProjectContext,
    opts: { scope?: RestartScope; roles?: string[]; onlyIdle?: boolean; callerRole?: string; actor: string; /** 以新会话重启（不恢复对话历史，TK-129） */ fresh?: boolean }
  ): Promise<RestartReport> {
    const candidates = visibleRuntimes(ctx.cfg, ctx.sessions.list()).map((s) => ({ role: s.role, name: s.name, status: s.status, promptStale: s.promptStale }))
    const { restart, skippedBusy } = planRestart(candidates, opts)
    const deferred = opts.callerRole && restart[restart.length - 1] === opts.callerRole ? opts.callerRole : undefined
    const now = deferred ? restart.slice(0, -1) : restart
    const report: RestartReport = { restarted: [], skippedBusy, failed: [], ...(deferred ? { deferred } : {}) }
    const progress = (p: RestartProgress): void => this.h.pushProject(ctx.cfg.slug, IPC_PUSH.restartProgress, p)
    progress({ active: now.length > 0, total: now.length, done: 0 })
    for (const [i, role] of now.entries()) {
      progress({ active: true, total: now.length, done: i, current: role })
      try {
        await ctx.sessions.restart(role, { fresh: opts.fresh })
        report.restarted.push(role)
      } catch (e) {
        report.failed.push({ role, error: errMsg(e) })
      }
    }
    progress({ active: false, total: now.length, done: now.length })
    if (deferred) setTimeout(() => void ctx.sessions.restart(deferred, { fresh: opts.fresh }).catch((e: unknown) => console.error(`[重启] 重启调用者 ${deferred} 失败：`, errMsg(e))), 300)
    await ctx.events
      .append({ actor: opts.actor, kind: 'session_restart', text: `批量${opts.fresh ? '以新会话' : ''}重启会话：${describeReport(report)}` })
      .catch((e: unknown) => console.error('[重启] 写入事件失败：', errMsg(e)))
    return report
  }

  /** 界面发起的批量重启（左栏项目菜单 / 分组菜单 / 应用菜单）。 */
  async restartSessionsOfWindow(windowId: WindowId, opts: { scope: RestartScope; onlyIdle?: boolean }): Promise<RestartReport> {
    return this.restartSessionsOf(this.h.requireBound(windowId), { ...opts, actor: USER })
  }

  /** 逐个重启本项目全部会话（用于名单 / 提示词变化后让每个会话读到新提示词）。 */
  async restartAllSessions(windowId: WindowId): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    const failures: string[] = []
    for (const s of activeSessionConfigs(ctx.cfg)) {
      try {
        await ctx.sessions.restart(s.role)
      } catch (e) {
        failures.push(`${s.role}：${errMsg(e)}`)
      }
    }
    if (failures.length > 0) throw new Error(`部分会话重启失败：${failures.join('；')}`)
  }

  /** 配置中缺少必备的默认会话时补入（写回 project.json）；返回补入后的配置与新增的会话配置。 */
  async fillMissingDefaults(cfg: ProjectConfig): Promise<{ cfg: ProjectConfig; added: SessionConfig[] }> {
    const missing = defaultSessions().filter(
      (d) => REQUIRED_DEFAULT_ROLES.includes(d.role) && !cfg.sessions.some((s) => s.role === d.role)
    )
    if (missing.length === 0) return { cfg, added: [] }
    const saved = await this.h.store.update(cfg.slug, (c) => ({
      ...c,
      sessions: [...c.sessions, ...missing.filter((m) => !c.sessions.some((s) => s.role === m.role))]
    }))
    return { cfg: saved, added: saved.sessions.filter((s) => missing.some((m) => m.role === s.role)) }
  }

  /**
   * reviewer 迁到自己的 worktree（TK-514）：配置里 reviewer 仍是 cwd=integration（旧项目）时改为 worktree 并写回 project.json。
   * 返回迁移后的配置与是否迁移过；worktree 在 reviewer 下次启动时创建（与 worker 相同）。
   */
  async migrateReviewerWorktree(cfg: ProjectConfig): Promise<{ cfg: ProjectConfig; migrated: boolean }> {
    if (!cfg.sessions.some((s) => s.role === 'reviewer' && s.cwd === 'integration')) return { cfg, migrated: false }
    const saved = await this.h.store.update(cfg.slug, (c) => ({
      ...c,
      sessions: c.sessions.map((s) => (s.role === 'reviewer' && s.cwd === 'integration' ? { ...s, cwd: 'worktree' as const } : s))
    }))
    console.log(`[迁移] 项目 ${cfg.slug}：reviewer 改为在自己的 worktree 合并（TK-514）`)
    return { cfg: saved, migrated: true }
  }

  /** 旧项目迁移（TK-49，本机看板）：triage / task-manager 仍是 `cwd: 'repo'` 时改为 `integration` 并写回 project.json；调用方对迁移过的角色做 relocate。 */
  async migrateRepoSessionsToIntegration(cfg: ProjectConfig): Promise<{ cfg: ProjectConfig; roles: string[] }> {
    const { cfg: changed, roles } = migrateDefaultSessionsToIntegration(cfg)
    if (roles.length === 0) return { cfg, roles }
    const saved = await this.h.store.update(cfg.slug, () => changed)
    console.log(`[迁移] 项目 ${cfg.slug}：${roles.join('、')} 的工作目录改为主工作目录（TK-49）`)
    return { cfg: saved, roles }
  }

  /**
   * 一次性迁移（TK-369）：给每个未归档的已有项目补一个 L 档 worker「W-L-2」，只在启动时跑一次（标记文件 `migrations/add-w-l-2.json`）。
   * 项目已打开（有上下文）时走上下文：同步会话与提示词、通知窗口；未打开时直接改 project.json，下次打开时载入。
   * 新 worker 不拉起（D-40：派单时才唤醒）；worktree 在首次启动时才建。
   */
  migrateAddLowWorker(): Promise<LowWorkerMigrationResult> {
    return runLowWorkerMigration({
      markerFile: join(this.h.deps.paths.dataDir, 'migrations', 'add-w-l-2.json'),
      listProjects: () => this.h.store.list(),
      log: (text) => console.log(text),
      addTo: (slug) => this.addLowWorkerTo(slug)
    })
  }

  private async addLowWorkerTo(slug: string): Promise<SessionConfig | undefined> {
    const ctx = this.h.contexts.get(slug)
    const apply = async (): Promise<SessionConfig | undefined> => {
      let added: SessionConfig | undefined
      const saved = await this.h.store.update(slug, (cfg) => {
        const session = planLowWorker(cfg) // 在写锁内重新判断：别处刚加过 / 刚归档就不再加
        if (!session) return cfg
        added = session
        return { ...cfg, nextWorkerId: (session.workerId ?? 0) + 1, sessions: [...cfg.sessions, session] }
      })
      if (!added) return undefined
      if (ctx) {
        ctx.sessions.addSession(added)
        await this.applyConfig(ctx, saved)
      }
      const events = ctx?.events ?? new EventLog(this.h.deps.paths.projectDir(slug))
      await events
        .append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text: `已自动添加 worker ${LOW_WORKER_NAME}（迁移）` })
        .catch((e: unknown) => console.error('[迁移] 写入事件失败：', errMsg(e)))
      return added
    }
    return ctx ? this.serialConfig(ctx, apply) : apply()
  }

  async reportAddedDefaults(ctx: ProjectContext, added: SessionConfig[]): Promise<void> {
    const roles = added.map((s) => s.role).join('、')
    await ctx.events
      .append({
        actor: APP_EVENT_ACTOR,
        kind: 'session_status',
        text: `已为项目补入 ${roles} 会话并启动`
      })
      .catch((e: unknown) => console.error('[项目] 写入补入会话事件失败：', errMsg(e)))
  }
}

/**
 * triage / task-manager 的默认工作目录从仓库目录改为主工作目录（TK-49，本机看板）：旧项目里仍是 `cwd: 'repo'` 的这两个角色
 * 改为 `integration`。纯函数（不写盘）；一次性、幂等——已经是 integration 或被用户自定义成别的值的角色不动。
 * 主工作目录不存在时由会话启动路径创建（与 reviewer 同一处理），创建失败直接报错，不退回仓库目录。
 */
export function migrateDefaultSessionsToIntegration(cfg: ProjectConfig): { cfg: ProjectConfig; roles: string[] } {
  const targets = cfg.sessions.filter((s) => (s.role === 'triage' || s.role === 'task-manager') && s.cwd === 'repo')
  if (targets.length === 0) return { cfg, roles: [] }
  const names = new Set(targets.map((t) => t.role))
  return {
    cfg: { ...cfg, sessions: cfg.sessions.map((s) => (names.has(s.role) ? { ...s, cwd: 'integration' as const } : s)) },
    roles: targets.map((t) => t.role)
  }
}

