import { isBusyStatus } from '../../shared/sessionState'
import { ONE_SHOT_PROCS_DIR, recoverOneShots } from '../session/oneShotClaude'
import { sessionViews } from './sessionViews'
import { MERGE_DIR_NAME } from '../../shared/roles'
import { isMergedTransition } from '../project/mergeRecord'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isMonitor } from '../../shared/roles'
import { dirExists } from '../git/mainWorkDir'
import { encodeProjectDir } from '../session/contextUsage'
import { dedupeDisplayNames, fillMissingIdentities } from '../../shared/workerIdentity'
import { IPC_PUSH, type CreateProjectOptions, type CreateProjectResult } from '../../shared/ipc'
import { GitSetupError } from '../git/gitService'
import type { FlagshipEvent, ProjectConfig, SessionRuntime } from '../../shared/types'
import { createProject, sessionNamesOf } from '../project/createProject'
import { persistSetupChat } from '../project/setupChatLog'
import { mainBranchSetup } from '../project/mainBranchSetup'
import { initSubRepoState } from '../project/subRepoRegistry'
import { checkSubRepoAdd, scanSubRepos } from '../project/subRepoList'
import { checkRepoBranch, publicCheck, realNet, type RepoBranchDeps } from '../git/repoBranch'
import { MAIN_REPO, type RepoBranchCheck } from '../../shared/repoBranch'
import { applySubRepoEdit, normalizeSubRepos, withFound, type SubRepoAddCheck, type SubRepoConfig } from '../../shared/subRepos'
import { applyFixes, checkSetupRepo, checkSetupTrust, probeProviders, runPreflight, type PreflightDeps } from '../project/preflight'
import { readFromRepo } from '../project/settingsFile'
import { parseProjectSettings, settingsFileName, type ProjectSettingsFile } from '../../shared/projectSettingsFile'
import { realArtifactGitDeps } from '../artifacts/artifactGit'
import { ensureTrusted as realEnsureTrusted } from '../session/trust'
import { resolveProfile } from '../session/modelProvider'
import { removeSettingsFile, sessionSettingsDir, sessionSettingsPath } from '../session/settingsFile'
import { preflightProviders, USE_DEFAULT } from '../../shared/modelProfiles'
import type { PreflightItem, PreflightProviderProbe } from '../../shared/projectPreflight'
import type { ApplyFixesRequest, PreflightRequest, RepoBranchRequest, RepoSettingsReadView } from '../../shared/ipc'
import { writePromptFiles } from '../project/prompts'
import type { LoadingState } from '../../shared/loading'
import type { CheckItem } from '../../shared/checkSetup'
import { draftCheckSwitches, type ProjectSeed } from '../../shared/setupDraft'
import type { SetupChatLog } from '../../shared/setupChat'
import { defaultSessions, defaultWorktreeRoot, validateSlug } from '../store/projectStore'
import { profileChoiceOf, setupProjectConfig, setupSlugOf } from '../../shared/projectDefaults'
import { switchOn } from '../../shared/roleSwitches'
import type { SetupCreateOptions } from '../mcp/setupTools'
import { fullTestLine } from '../../shared/fullTest'
import { SLEEP_GUARD_KINDS, BOARD_KINDS, APP_EVENT_ACTOR, errMsg } from './constants'
import type { WindowId, ProjectContext } from './types'
import type { AppController } from '../appController'
import { cleanupProject, cleanupRisks } from '../git/projectCleanup'
import { subRepoRiskError, unconfirmedRisks, type SubRepoRisk } from '../../shared/subRepoRisk'
import { archiveProjectData, archiveRisks, previewArchive, readArchiveInfo, restoreProjectData, sessionWorktreeDirs, type ArchiveOps } from '../git/projectArchive'
import type { ResolvedPlan } from '../git/archivePlan'
import { resolveArchiveDir } from '../settings'
import { EventLog } from '../store/eventLog'
import { openTimeline, type TimelineNote } from '../store/timeline/openTimeline'
import { whenLocksIdle } from '../store/atomicFile'
import { closeTimeline } from '../store/timeline/timelineStore'
import { APP_VERSION } from '../../shared/version'
import { labelOfSessionName, sessionLabel } from '../../shared/workerIdentity'
import { notifyMergeEvent } from '../project/mergeNotice'
import { finishKindOfEvent } from '../project/taskDiscussionSync'
import { formatBytes, type ArchiveInfo, type ArchivePhase, type ArchivePreview, type ArchiveResult, type UnarchiveResult } from '../../shared/projectArchive'
import type { ProjectCloseResult, ProjectDeleteOptions, ProjectDeleteResult } from '../../shared/projectRemoval'
import { RestoreWatchdog } from './restoreWatchdog'
import { collectRestoreScene } from './restoreDiagnostics'

/** ProjectLifecycleService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type ProjectLifecycleServiceHost = Pick<AppController, 'backgroundProjects' | 'bindings' | 'contextOf' | 'contexts' | 'contexts_' | 'cost' | 'deps' | 'external' | 'flushInjectors' | 'deliver' | 'injectorFor' | 'mainWorkDirSetup' | 'interventions' | 'loadingScreen' | 'overview' | 'pendingDetail' | 'probeProfile' | 'ptyHub' | 'pushProject' | 'recordIntervention' | 'releaser' | 'reportAppError' | 'restartBlocked' | 'restartGate' | 'resources' | 'restorePendingInjections' | 'selfProject' | 'settingsOps' | 'setup' | 'setupAssistants' | 'sleepGuard' | 'smartNetwork' | 'started' | 'staleLogin' | 'store' | 'taskCycle' | 'terminals' | 'updater' | 'updates' | 'wakeSession' | 'windowState' | 'windowsOf' | 'workers' | 'roleSwitch'>

/** 多久读一次 agent 之间的新消息；会话建对象、答复用户前也会读一次 */
const AGENT_MESSAGE_MS = 30_000
const readAgentMessages = (ctx: ProjectContext): void => void ctx.agentMessages.collect().catch((e: unknown) => console.error('[agent 消息] 读取失败：', errMsg(e)))

/** 项目生命周期：创建 / 打开 / 恢复、窗口绑定与激活 */
export class ProjectLifecycleService {
  private readonly h: ProjectLifecycleServiceHost

  constructor(h: ProjectLifecycleServiceHost) {
    this.h = h
  }

  listProjects(): Promise<ProjectConfig[]> {
    return this.h.store.list()
  }

  private readonly probeCache = new Map<string, { at: number; value: PreflightProviderProbe }>()

  private preflightDeps(repoPath: string, modelProfile: string | undefined): PreflightDeps {
    return {
      usedBy: async () => {
        const real = await fs.realpath(repoPath).catch(() => repoPath)
        const out: Array<{ slug: string; name: string }> = []
        for (const p of await this.h.store.list()) {
          if (p.repoPath === repoPath || (await fs.realpath(p.repoPath).catch(() => p.repoPath)) === real) out.push({ slug: p.slug, name: p.name })
        }
        return out
      },
      // 与创建项目时同一个只读检查（TK-248）：提前提示，避免点了创建才报"尚未被信任"
      trust: (dir) => (this.h.deps.session?.ensureTrusted ?? ((d: string) => realEnsureTrusted(d)))(dir),
      // 凭据探测会发一次真实请求：按 provider 缓存 5 分钟，输入路径时反复预检不重复探测。
      // 探测的是所选模型 Profile 六个槽位实际会用到的 modelProvider（回退的槽位算 claude-official），与创建后各会话一致；
      // 以前写死 claude-official，用第三方 provider（如 GLM）且没有官方登录的用户永远通不过预检、无法创建项目。
      claude: async () => {
        const providers = preflightProviders({
          profiles: this.h.deps.settings.modelProfiles,
          projectProfile: modelProfile,
          defaults: this.h.smartNetwork.defaults(), // 「@default」的 Profile / Provider 按全局默认解析（TK-332）
          modelProviderExists: (name) => {
            try {
              return resolveProfile(name) !== undefined
            } catch {
              return false
            }
          }
        })
        return { available: true, providers: await probeProviders(providers, (name) => this.h.probeProfile(name), this.probeCache) }
      }
    }
  }

  /** 新建项目预检（只读）。 */
  projectPreflight(req: PreflightRequest): Promise<PreflightItem[]> {
    return runPreflight(req, this.preflightDeps(req.repoPath, req.modelProfile))
  }

  /** 执行用户勾选的修复；不提交、不推送。 */
  projectApplyFixes(req: ApplyFixesRequest): Promise<string[]> {
    return applyFixes(req, req.fixes, { name: req.name?.trim() || 'Flagship 项目', ...(req.base ? { base: req.base } : {}) }, {
      ...this.preflightDeps(req.repoPath, req.modelProfile),
      mainBranch: mainBranchSetup(this.repoBranchDeps(), req, req.lastFetch === true)
    })
  }

  /** 查工作分支用的 git；联网的那个测试里可以换掉 */
  private repoBranchDeps(): RepoBranchDeps {
    const { git } = this.h.deps.artifactGit ?? realArtifactGitDeps()
    return { git, net: this.h.deps.netGit ?? realNet(git) }
  }

  repoSubRepos(repoPath: string, worktreeRoot?: string): Promise<string[]> {
    return scanSubRepos(this.repoBranchDeps().git, { root: repoPath, ...(worktreeRoot ? { worktreeRoot } : {}) })
  }

  subRepoAddCheck(req: { repoPath: string; worktreeRoot?: string; input: string; listed: string[] }): Promise<SubRepoAddCheck> {
    return checkSubRepoAdd(this.repoBranchDeps().git, { root: req.repoPath, ...(req.worktreeRoot ? { worktreeRoot: req.worktreeRoot } : {}) }, req.input, req.listed)
  }

  /** 联网查一个仓库的工作分支；只更新远端跟踪引用，不建分支。 */
  async repoBranchCheck(req: RepoBranchRequest): Promise<RepoBranchCheck> {
    const sub = req.path !== MAIN_REPO
    return publicCheck(await checkRepoBranch(this.repoBranchDeps(), join(req.repoPath, req.path), req.branch, { sub, ...(req.remote ? { remote: req.remote } : {}), ...(req.lastFetch ? { lastFetch: true } : {}) }))
  }

  /** 新项目的子仓库列表：自动找到的全部带上；传进来的多出来的算手工添加，逐个核对，不符合就不创建。 */
  private async newProjectSubRepos(cfg: ProjectConfig, given: readonly SubRepoConfig[] | undefined): Promise<SubRepoConfig[]> {
    const { git } = this.repoBranchDeps()
    const at = { root: cfg.repoPath, worktreeRoot: cfg.worktreeRoot }
    const { list, fresh } = applySubRepoEdit(undefined, normalizeSubRepos(given ?? cfg.subRepos, cfg.mainBranch), await scanSubRepos(git, at))
    for (const p of fresh) {
      const c = await checkSubRepoAdd(git, at, p, list.filter((r) => r.path !== p).map((r) => r.path))
      if (!c.ok) throw new Error(`不能添加子仓库：${c.reason}`)
    }
    return withFound(list, await scanSubRepos(git, at))
  }

  defaultWorktreeRoot(slug: string): string {
    validateSlug(slug)
    return defaultWorktreeRoot(slug, this.h.deps.paths.isDev)
  }

  /**
   * 新建项目预填（D-6 / TK-23）：读仓库里该主工作分支的设置文件（只读；主工作分支没检出时走 git show）。
   * 文件不存在 / 不合法 / 读取失败都如实返回，不抛错——预填只是锦上添花，不能挡住创建项目。
   * 文件引用的模型 Profile 本机没有时用 unknownProfile 指出，由界面 / 助手决定不采用（采用会让创建失败）。
   */
  async readRepoProjectSettings(repoPath: string, mainBranch: string): Promise<RepoSettingsReadView> {
    const path = settingsFileName(mainBranch)
    let text: string | undefined
    try {
      text = await readFromRepo(repoPath, mainBranch, this.h.deps.artifactGit ?? realArtifactGitDeps())
    } catch (e) {
      return { status: 'unreadable', path, error: e instanceof Error ? e.message : String(e) }
    }
    if (text === undefined) return { status: 'missing', path }
    let file: ProjectSettingsFile
    try {
      file = parseProjectSettings(text)
    } catch (e) {
      return { status: 'invalid', path, error: e instanceof Error ? e.message : String(e) }
    }
    const profile = file.settings.modelProfile
    const known = profile !== undefined && profile !== USE_DEFAULT && (this.h.deps.settings.modelProfiles?.[profile] !== undefined || this.h.deps.settings.smartProfiles?.[profile] !== undefined)
    return { status: 'found', path, file, ...(profile !== undefined && !known ? { unknownProfile: profile } : {}) }
  }

  /**
   * 用建项目助手的草案创建项目（TK-478）：界面「创建项目」按钮与助手的 setup_create 都走这里。
   * 名称 / 主工作分支 / 目标 / 标识来自草案，其余用新建项目的默认值（默认会话、默认 worktree 目录、默认模型 Profile），
   * 然后走与手动表单相同的 createProject（整体校验、失败回滚、启动团队、结束助手）。
   */
  async createFromSetup(windowId: WindowId, setupId: string, opts: SetupCreateOptions = {}): Promise<CreateProjectResult> {
    let cfg: ProjectConfig
    let checkSwitches: CheckItem[]
    try {
      const { draft, repoPath } = this.h.setupAssistants.seedFor(windowId, setupId)
      const slug = setupSlugOf(draft.settings.name, repoPath, draft.settings.slug)
      validateSlug(slug)
      const patchError = this.setupPatchError({ modelProfile: draft.settings.modelProfile ?? '' })
      if (patchError) throw new Error(patchError)
      const settings = this.h.deps.settings
      const profiles = [...Object.keys(settings.modelProfiles ?? {}), ...Object.keys(settings.smartProfiles ?? {})]
      const modelProfile = profileChoiceOf(draft.settings.modelProfile ?? '', profiles, settings.defaultModelProfile)
      if (modelProfile === '') throw new Error('还没有模型 Profile：请先在设置页的「模型」页创建')
      const worktreeRoot = draft.settings.worktreeRoot?.trim() || this.defaultWorktreeRoot(slug)
      checkSwitches = draftCheckSwitches(draft.settings)
      cfg = setupProjectConfig(draft, { repoPath, slug, worktreeRoot, modelProfile }, defaultSessions())
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
    return this.createProject(windowId, cfg, { ...opts, setupAssistantId: setupId, checkSwitches })
  }

  /** 建项目助手设置的全局校验（需要读设置，纯函数校验在 applyDraftOp 里）：模型 Profile 必须存在；返回错误原因，通过为 null。 */
  setupPatchError(patch: { modelProfile?: string }): string | null {
    const chosen = patch.modelProfile?.trim() ?? ''
    if (chosen === '' || chosen === USE_DEFAULT) return null
    const settings = this.h.deps.settings
    const names = [...Object.keys(settings.modelProfiles ?? {}), ...Object.keys(settings.smartProfiles ?? {})]
    return names.includes(chosen) ? null : `模型 Profile「${chosen}」不存在。可选：${names.length > 0 ? names.join('、') : '（还没有，请先在设置页的「模型」页创建）'}；传空串使用默认 Profile`
  }

  /** 助手换仓库目录前的校验（TK-481）：与新建项目预检同一套事实与措辞（是 git 仓库而非 worktree、有提交、已被信任；已被别的项目使用只作提示）。 */
  setupRepoCheck(repoPath: string): Promise<{ errors: string[]; warnings: string[] }> {
    const deps = this.preflightDeps(repoPath, undefined)
    return checkSetupRepo(repoPath, { usedBy: deps.usedBy, ...(deps.trust ? { trust: deps.trust } : {}) })
  }

  /** 助手的信任检查（TK-490）：与预检的「仓库已被 Claude Code 信任」同一判断；读不到（不是 git 仓库等）按已信任处理，交给仓库校验去报。 */
  async setupRepoTrust(repoPath: string): Promise<{ trusted: boolean; detail?: string }> {
    const deps = this.preflightDeps(repoPath, undefined)
    return (await checkSetupTrust(repoPath, { usedBy: deps.usedBy, ...(deps.trust ? { trust: deps.trust } : {}) })) ?? { trusted: true }
  }

  /** 失败以结构化结果返回（Electron IPC 会丢掉 Error 的自定义字段，界面需要 code 判断是否询问创建分支）。 */
  /** windowId 缺省（agent 操控创建，TK-358）：不占用任何窗口，项目激活后在后台运行，用户从项目列表 / 总览打开 */
  createProject(windowId: WindowId | undefined, cfg: ProjectConfig, opts?: CreateProjectOptions): Promise<CreateProjectResult> {
    return this.h.windowState.serial(async (): Promise<CreateProjectResult> => {
      // 建项目助手（TK-472）：取走预览草案作为首批内容，助手会话名记进项目配置（成本归属 TK-475）
      const setupId = opts?.setupAssistantId
      try {
        let seed: ProjectSeed | undefined
        let chatLog: SetupChatLog | undefined
        if (setupId !== undefined) {
          if (windowId === undefined) throw new Error('建项目助手只能从窗口里创建项目')
          const s = this.h.setupAssistants.seedFor(windowId, setupId)
          if (s.repoPath !== cfg.repoPath) throw new Error('仓库与建项目助手所用的不一致')
          seed = s.seed
          cfg = { ...cfg, setupAssistantSession: s.sessionName }
          // 点创建时用户看到的对话（创建过程中窗口切换会结束助手会话，所以先取快照）；成功后才写盘
          chatLog = this.h.setupAssistants.exportChatLog(windowId, setupId, cfg.slug, Date.now())
        }
        validateSlug(cfg.slug)
        if (this.h.contexts.has(cfg.slug)) throw new Error(`项目 ${cfg.slug} 已存在`)
        if (opts?.remote !== undefined) cfg = { ...cfg, remote: opts.remote }
        const found = await this.newProjectSubRepos(cfg, opts?.subRepos)
        cfg = { ...cfg, subRepos: found }
        if (found.length === 0) delete cfg.subRepos
        const lastFetch = opts?.lastFetch ?? []
        // 上下文里的配置必须已带 worker 编号与显示名（createProject 里也会补，这里先补一遍保证 ctx.cfg 与落盘一致）
        const ids = fillMissingIdentities(cfg)
        const ctx = this.h.contexts_.buildContext({ ...cfg, sessions: ids.sessions, nextWorkerId: ids.nextWorkerId })
        await createProject(cfg, {
          paths: this.h.deps.paths,
          store: this.h.store,
          boardFor: () => ctx.board,
          setup: this.h.setup,
          mainBranch: mainBranchSetup(this.repoBranchDeps(), cfg, lastFetch.includes(MAIN_REPO)),
          // 全部校验、保存与提示词写出成功后才在本窗口打开新项目并启动团队。
          sessionsFor: () => ({
            reconcile: async (setupResults) => {
              // 创建对话留档（TK-520）：项目文件都已写成功（失败回滚不会走到这里）、窗口切到新项目之前写，主入口一打开就能读到；写失败只记日志，不影响创建
              if (chatLog) await persistSetupChat(this.h.deps.paths.projectDir(cfg.slug), chatLog, (e) => console.error(`[项目] 项目 ${cfg.slug} 的创建对话留档写入失败：`, errMsg(e)))
              await initSubRepoState(this.h.deps.paths.projectDir(cfg.slug), cfg.subRepos, lastFetch)
              // 新项目一开始就用消息数据库（TK-559）；建不成时照常使用文件，下次打开再试
              await openTimeline(this.h.deps.paths.projectDir(cfg.slug))
                .then((notes) => this.reportTimeline(ctx, notes))
                .catch((e: unknown) => console.error(`[消息数据库] 新项目 ${cfg.slug} 启用失败：`, errMsg(e)))
              this.h.contexts.set(cfg.slug, ctx)
              if (windowId !== undefined) this.bind(windowId, ctx)
              else {
                this.activate(ctx)
                this.h.windowState.saveState()
              }
              for (const [role, r] of Object.entries(setupResults ?? {})) await ctx.sessions.reportSetup(role, r)
              await this.startTeam(ctx, { background: windowId === undefined })
              if (opts?.checkSwitches?.length) await ctx.checkSetup.created(opts.checkSwitches).catch((e: unknown) => console.error(`[合并检查] 项目 ${cfg.slug} 没能交给 Architect 配置：`, errMsg(e)))
              if (windowId === undefined) {
                this.h.deps.host.broadcast(IPC_PUSH.projectsChanged)
                this.h.overview.changed()
              }
            }
          })
        }, { ...(opts?.createMainBranchFrom ? { createMainBranchFrom: opts.createMainBranchFrom } : {}), ...(seed ? { seed } : {}) })
        if (setupId !== undefined && windowId !== undefined) this.h.setupAssistants.created(windowId, setupId)
        for (const s of cfg.sessions) void this.h.settingsOps.recordCustomModel(s.model) // TK-217
        return { ok: true }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        if (e instanceof GitSetupError) return { ok: false, code: e.code, branch: e.branch, message, ...(e.remotes ? { remotes: e.remotes } : {}), ...(e.bases ? { baseBranches: e.bases.branches, ...(e.bases.suggested !== undefined ? { suggestedBase: e.bases.suggested } : {}) } : {}) }
        // 非预期失败：记录堆栈便于排查（错误对象不含令牌等敏感值）。
        console.error(`[项目] 创建项目 ${cfg.slug} 失败：`, e instanceof Error ? (e.stack ?? message) : message)
        return { ok: false, message }
      }
    })
  }

  /**
   * 显示名去重迁移（D-56 补充）：worker / Monitor / 计划任务三类合起来显示名不能重名（大小写不敏感）。
   * 旧数据有重名时，按 worker（编号）→ Monitor（编号）→ 计划任务（S-n）的顺序保留先出现的，给后面的追加 ` (2)`，写日志。幂等。
   */
  async dedupeDisplayNames(ctx: ProjectContext): Promise<void> {
    const workers = ctx.cfg.sessions.filter((x) => x.workerId !== undefined && x.displayName).sort((a, b) => (a.workerId ?? 0) - (b.workerId ?? 0))
    const monitors = (await ctx.monitors.list()).sort((a, b) => (a.config.monitorId ?? 0) - (b.config.monitorId ?? 0))
    const schedulers = await ctx.schedulers.list()
    const renames = dedupeDisplayNames([
      ...workers.map((x) => ({ key: `w:${x.role}`, name: x.displayName as string })),
      ...monitors.map((m) => ({ key: `m:${m.name}`, name: m.config.displayName ?? m.name })),
      ...schedulers.map((x) => ({ key: `s:${x.id}`, name: x.name }))
    ])
    for (const [key, name] of renames) {
      const id = key.slice(2)
      console.log(`[迁移] 项目 ${ctx.cfg.slug}：显示名重名，${key} 改为「${name}」`)
      if (key.startsWith('w:')) await this.h.workers.updateSessionOnCtx(ctx, id, { displayName: name })
      else if (key.startsWith('m:')) await ctx.monitors.rename(id, APP_EVENT_ACTOR, name)
      else await ctx.schedulers.update(id, APP_EVENT_ACTOR, { name })
    }
  }

  /**
   * 在发起调用的窗口中打开项目。项目已在另一个窗口打开时聚焦那个窗口，不在本窗口重复打开。
   * 项目在后台运行（D-57：已启动、没有窗口）时直接挂回本窗口，不重新对账、不重启会话。
   */
  openProject(windowId: WindowId, slug: string, onStage?: (patch: Partial<LoadingState>) => void, progress?: (label: string) => void): Promise<void> {
    return this.h.windowState.serial(async () => {
      validateSlug(slug)
      if (this.h.bindings.get(windowId) === slug) {
        // 加载失败后的重试：项目已绑定时只重新对账会话。
        const bound = this.h.contexts.get(slug)
        if (onStage && bound) {
          this.h.loadingScreen.stageSessions(bound, onStage)
          await this.startTeam(bound)
        }
        return
      }
      const other = this.h.windowsOf(slug).find((id) => id !== windowId && this.h.deps.host.exists(id))
      if (other !== undefined) {
        this.h.deps.host.focus(other)
        return
      }
      const running = this.h.contexts.get(slug)
      if (running?.activated) {
        if (!this.h.deps.host.exists(windowId)) return
        onStage?.({ stage: 'restoring', projectName: running.cfg.name })
        this.bind(windowId, running)
        console.log(`[项目] 后台运行中的项目 ${slug} 已挂回窗口`)
        return
      }
      const { ctx, added } = await this.loadContext(slug, onStage, progress)
      if (!this.h.deps.host.exists(windowId)) return // 打开过程中窗口已关闭
      this.h.contexts.set(slug, ctx)
      this.bind(windowId, ctx)
      if (added.length > 0) await this.h.workers.reportAddedDefaults(ctx, added)
      if (onStage) {
        onStage({ stage: 'loading-board' })
        await Promise.all([ctx.events.list(), ctx.board.listDiscussions(), ctx.board.listTasks()])
        this.h.loadingScreen.stageSessions(ctx, onStage)
      }
      // 启动恢复（有加载界面）时不等需要拉起的会话启动完：确认在线会话后即进入 ready，其余在后台启动（TK-227）
      await this.startTeam(ctx, { background: onStage !== undefined })
    })
  }

  /** 消息数据库的迁移结果：写日志；需要用户知道的问题记到时间线上。 */
  private async reportTimeline(ctx: ProjectContext, notes: readonly TimelineNote[]): Promise<void> {
    for (const n of notes) {
      console.log(`[消息数据库] 项目 ${ctx.cfg.slug}：${n.text}`)
      if (n.problem) await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'error', text: n.text })
    }
  }

  /** 载入项目上下文（还没有则新建）：取消归档、补默认会话、迁移配置、写出提示词；不绑定窗口、不激活。 */
  private async loadContext(slug: string, onStage?: (patch: Partial<LoadingState>) => void, progress?: (label: string) => void): Promise<{ ctx: ProjectContext; added: ProjectConfig['sessions'] }> {
    let ctx = this.h.contexts.get(slug)
    let stored: ProjectConfig | undefined
    if (ctx) stored = ctx.cfg
    else {
      progress?.('store.get（读项目配置）')
      stored = await this.h.store.get(slug)
    }
    if (!stored) throw new Error(`项目 ${slug} 不存在`)
    onStage?.({ stage: 'restoring', projectName: stored.name })
    // 打开已归档的项目即恢复（D-69：先解包数据、重建 worktree；旧式只隐藏的归档只清标记）
    if (stored.archived) {
      progress?.('restoreNow（归档恢复）')
      await this.restoreNow(stored)
      progress?.('restoreNow 完成')
      stored = (await this.h.store.get(slug)) ?? stored
    }
    // 旧项目缺少默认会话（如 task-manager）时补入并写回 project.json。
    progress?.('fillMissingDefaults（补默认会话）')
    const filled = await this.h.workers.fillMissingDefaults(stored)
    const added = filled.added
    progress?.('migrateReleaseBranch（迁移配置）')
    const reviewerMoved = await this.h.workers.migrateReviewerWorktree(await this.h.updates.migrateReleaseBranch(filled.cfg))
    const cwdMoved = await this.h.workers.migrateRepoSessionsToMainWorkDir(reviewerMoved.cfg)
    const cfg = cwdMoved.cfg
    // 消息和事件迁移到数据库（TK-559）：在读看板之前；已迁移的项目立即返回
    progress?.('openTimeline（消息数据库）')
    const timelineNotes = await openTimeline(this.h.deps.paths.projectDir(slug), (note) => {
      onStage?.({ note })
      progress?.(note)
    })
    onStage?.({ note: undefined })
    if (!ctx) {
      progress?.('buildContext（构建项目上下文）')
      ctx = this.h.contexts_.buildContext(cfg)
    } else for (const session of added) ctx.sessions.addSession(session)
    await this.reportTimeline(ctx, timelineNotes)
    // reviewer 迁到自己的 worktree（TK-514）：已在旧目录运行的会话空闲时以新会话重启到新目录
    if (reviewerMoved.migrated) {
      await ctx.sessions.relocate('reviewer', 'worktree').catch((e: unknown) => console.error('[迁移] 标记 reviewer 重启失败：', errMsg(e)))
    }
    // triage / task-manager 的工作目录从仓库目录改为主工作目录（TK-49）：同样按「工作目录迁移」处理，下次以新会话启动
    for (const role of cwdMoved.roles) {
      await ctx.sessions.relocate(role, 'integration').catch((e: unknown) => console.error(`[迁移] 标记 ${role} 重启失败：`, errMsg(e)))
    }
    // Monitor 改到主工作目录后、原会话还没重启就退出过（TK-660）：原目录还在的照样按「工作目录迁移」处理
    for (const s of cfg.sessions.filter((x) => isMonitor(x) && x.cwd === 'integration')) {
      if (!(await dirExists(join(cfg.worktreeRoot, s.role)))) continue
      await ctx.sessions.relocate(s.role, 'integration').catch((e: unknown) => console.error(`[迁移] 标记 ${s.role} 重启失败：`, errMsg(e)))
    }
    ctx.cfg = cfg
    ctx.sessionNames = sessionNamesOf(this.h.deps.paths, cfg)
    // 提示词须在对账（可能启动会话）之前写出。
    progress?.('writePromptFiles（写提示词）')
    await writePromptFiles(
      ctx.dir,
      ctx.cfg.sessions.map((s) => s.role),
      this.h.contexts_.promptVarsOf(ctx.cfg)
    )
    progress?.('loadContext 完成')
    return { ctx, added }
  }

  /**
   * 启动恢复：以后台方式（没有窗口，D-57）启动项目——激活（派单、计划任务、Monitor、注入照常）并对账会话。
   * 已启动则不做事；失败只上报。
   */
  startInBackground(slug: string): Promise<void> {
    return this.h.windowState
      .serial(async () => {
        validateSlug(slug)
        if (this.h.contexts.get(slug)?.activated) return
        const { ctx, added } = await this.loadContext(slug)
        this.h.contexts.set(slug, ctx)
        this.activate(ctx)
        this.h.windowState.saveState()
        if (added.length > 0) await this.h.workers.reportAddedDefaults(ctx, added)
        await this.startTeam(ctx, { background: true })
        console.log(`[项目] 已在后台恢复项目 ${slug}`)
      })
      .catch((e: unknown) => this.h.reportAppError(`在后台恢复项目 ${slug} 失败：${errMsg(e)}`))
  }

  /** 打开后台运行中的项目（Dock / 应用菜单、总览）：已有窗口则聚焦，否则新开一个窗口挂回。 */
  /**
   * 打开 / 切换到项目窗口（总览标题点击、后台「打开」，TK-311）：有窗口 → 聚焦最近聚焦的那个（最小化的会还原）；
   * 没有窗口 → 新开窗口挂回（后台项目会话不重启）或打开（已关闭项目）。
   */
  async reopenProject(slug: string): Promise<void> {
    validateSlug(slug)
    const host = this.h.deps.host
    const open = this.h.windowState.mostRecentlyFocused(this.h.windowsOf(slug).filter((id) => host.exists(id)))
    if (open !== undefined) {
      host.focus(open)
      return
    }
    await this.openProject(host.createWindow(), slug)
  }

  /**
   * 切换项目（TK-253）：选中的就是本窗口当前项目 → 不做事；已在另一个窗口打开 → 聚焦那个窗口；
   * 本窗口还没有项目（刚新建的空窗口）→ 本窗口打开；否则新开一个窗口打开它，本窗口保持原项目不变。
   */
  async switchProject(windowId: WindowId, slug: string): Promise<void> {
    validateSlug(slug)
    const host = this.h.deps.host
    const current = this.h.bindings.get(windowId)
    if (current === slug) return
    const other = this.h.windowsOf(slug).find((id) => id !== windowId && host.exists(id))
    if (other !== undefined) {
      host.focus(other)
      return
    }
    if (current === undefined) {
      await this.openProject(windowId, slug)
      return
    }
    const created = host.createWindow()
    await this.openProject(created, slug)
  }

  /** 启动恢复：在给定窗口中打开项目；失败只上报（窗口仍可选择/新建项目）。恢复全程由看门狗看护（TK-24）：卡住时记录现场并上报，不中断恢复。 */
  async restoreProject(windowId: WindowId, slug: string): Promise<void> {
    const known = this.h.contexts.get(slug)?.cfg.name ?? slug
    this.h.loadingScreen.loading.delete(windowId)
    this.h.loadingScreen.setLoading(windowId, { stage: 'starting' }, { stage: 'starting', slug, projectName: known })
    const startup = this.h.deps.startup
    const wdCfg = this.h.deps.restoreWatchdog
    const watchdog = new RestoreWatchdog({
      slug,
      collect: wdCfg?.collect ?? (async (stage) => {
        const cfg = this.h.contexts.get(slug)?.cfg ?? (await this.h.store.get(slug).catch(() => undefined))
        return collectRestoreScene({ slug, dataDir: this.h.deps.paths.dataDir, ...(cfg?.repoPath ? { repoPath: cfg.repoPath } : {}), stage })
      }),
      note: (line) => startup?.note?.(line),
      report: (detail) => this.h.reportAppError(detail),
      ...(wdCfg?.timeoutMs !== undefined ? { timeoutMs: wdCfg.timeoutMs } : {}),
      ...(wdCfg?.setTimer ? { setTimer: wdCfg.setTimer } : {}),
      ...(wdCfg?.clearTimer ? { clearTimer: wdCfg.clearTimer } : {})
    })
    watchdog.start()
    try {
      startup?.mark(`${slug}: 开始恢复项目`)
      await this.openProject(
        windowId,
        slug,
        (patch) => {
          if (patch.stage) {
            startup?.mark(`${slug}: ${patch.stage}`)
            watchdog.feed(patch.stage)
          }
          this.h.loadingScreen.setLoading(windowId, { stage: 'restoring', ...patch })
        },
        (label) => {
          startup?.mark(`${slug}: ${label}`)
          watchdog.feed(label)
        }
      )
      this.h.loadingScreen.setLoading(windowId, { stage: 'ready' })
      startup?.mark(`${slug}: ready（界面可用）`)
      console.log(`[项目] 已恢复项目 ${slug}`)
    } catch (e) {
      this.h.loadingScreen.setLoading(windowId, { stage: this.h.loadingScreen.loading.get(windowId)?.stage ?? 'starting', error: errMsg(e) })
      this.h.reportAppError(`恢复项目 ${slug} 失败：${errMsg(e)}`)
    } finally {
      watchdog.stop()
    }
  }

  /** 对账（关联存活会话、启动缺失会话）后开始轮询并挂载终端；对账失败仍轮询，错误向上抛出。 */
  private async startTeam(ctx: ProjectContext, opts: { background?: boolean } = {}): Promise<void> {
    const startup = this.h.deps.startup
    const slug = ctx.cfg.slug
    let starting: Promise<void>
    // app 自动合并（TK-557）：先结束上次留下的进程、补上没记录的合并；没有遗留时什么也不做
    // 审查、验证等一次性 agent 可能还在合并目录里读文件，先结束
    await recoverOneShots(join(ctx.dir, ONE_SHOT_PROCS_DIR)).catch((e: unknown) => console.error(`[一次性 agent] 项目 ${slug} 清理残留进程失败：`, errMsg(e)))
    await ctx.appMerge.recover().catch((e: unknown) => console.error(`[app 合并] 项目 ${slug} 恢复失败：`, errMsg(e)))
    await this.h.setup.recover(slug).catch((e: unknown) => console.error(`[初始化] 项目 ${slug} 清理残留进程失败：`, errMsg(e)))
    try {
      // 先确认在线会话（休眠 / 手动停止的保持原状）；需要拉起的会话在 starting 里后台启动（TK-227）
      starting = (await ctx.sessions.reconcileStaged()).starting
      for (const name of ctx.sessions.keptStopped()) ctx.manuallyStopped.add(name) // 重启前被手动停止 / 禁用下线的：巡检不当作意外离线
      startup?.mark(`${slug}: 在线会话已确认（${ctx.sessions.list().map((s) => `${s.role}=${s.status}`).join(' ')}）`)
      if (ctx.activated) ctx.appMerge.start()
      if (ctx.activated) void ctx.research.activate().catch((e: unknown) => console.error('[调研] 启动恢复失败：', errMsg(e)))
    } finally {
      if (ctx.activated) {
        ctx.sessions.startPolling()
        this.h.terminals.syncPty(ctx)
      }
    }
    // 重启后被禁用的 worker：对账可能把它们拉起来了，这里重新落实（没有任务的下线，到期的恢复；TK-215）
    const rest = starting
      .catch((e: unknown) => console.error(`[启动] 项目 ${slug} 后台拉起会话失败：`, errMsg(e)))
      .then(() => startup?.mark(`${slug}: 后台拉起会话全部完成`))
      .then(() => this.h.workers.enforceDisabled(ctx))
      .catch((e: unknown) => console.error('[禁用] 启动落实失败：', errMsg(e)))
      .then(() => this.h.roleSwitch.settle(ctx)) // 上次没收尾完就退出的，继续（TK-555）
    if (!opts.background) await rest
  }

  /** 把窗口绑定到项目（项目上下文须已登记）：激活项目、通知该窗口、释放窗口原来的项目、保存状态。 */
  private bind(windowId: WindowId, ctx: ProjectContext): void {
    const slug = ctx.cfg.slug
    const previous = this.h.bindings.get(windowId)
    this.h.bindings.set(windowId, slug)
    this.h.windowState.lastProject = slug
    this.activate(ctx)
    this.h.deps.host.onWindowProject(windowId, ctx.cfg)
    this.h.deps.host.send(windowId, IPC_PUSH.projectChanged, ctx.cfg)
    this.h.deps.host.send(windowId, IPC_PUSH.sessions, sessionViews(ctx, ctx.sessions.list()))
    if (slug === this.h.selfProject) {
      this.h.deps.host.send(windowId, IPC_PUSH.updateStatus, this.h.updater.state)
      void this.h.updater.refresh()
      this.h.deps.host.send(windowId, IPC_PUSH.releaseStatus, this.h.releaser.state)
      void this.h.releaser.refresh()
    }
    // 窗口原来的项目不释放：没有其他窗口时转入后台继续运行（D-57）
    if (previous !== undefined && previous !== slug) console.log(`[项目] 窗口改开 ${slug}，项目 ${previous} 转入后台运行`)
    this.broadcastRunning()
    this.h.windowState.saveState()
  }

  /**
   * webContents 身份变化（页面重载 / 渲染进程崩溃重建，TK-51）后的绑定自愈：把旧编号的窗口绑定迁移到新编号，
   * 并向渲染层重新推送项目状态（渲染层初始化时的首查可能发生在迁移之前而拿到空，靠这条推送恢复界面）。
   * 旧编号没有绑定时不动；干预状态等其余按窗口编号记录的资源不做迁移（一次性丢失，可接受）。
   */
  migrateWindowBinding(oldId: WindowId, newId: WindowId): void {
    if (oldId === newId) return
    const slug = this.h.bindings.get(oldId)
    if (slug === undefined) return
    this.h.bindings.delete(oldId)
    this.h.bindings.set(newId, slug)
    const ctx = this.h.contexts.get(slug)
    if (ctx) {
      this.h.deps.host.onWindowProject(newId, ctx.cfg)
      this.h.deps.host.send(newId, IPC_PUSH.projectChanged, ctx.cfg)
      this.h.deps.host.send(newId, IPC_PUSH.sessions, sessionViews(ctx, ctx.sessions.list()))
    }
    this.broadcastRunning()
    this.h.windowState.saveState()
  }

  /**
   * 窗口关闭：只解除绑定与窗口相关的资源（干预、正在看的终端、成本订阅等）；
   * 项目本身不停用，没有其他窗口时在后台继续运行（D-57）。要停止项目用 stopProjectAndClose。
   */
  windowClosed(windowId: WindowId): void {
    this.h.cost.subscribe(windowId, false)
    this.h.recordIntervention(this.h.interventions.clearWindow(windowId), this.h.contextOf(windowId))
    this.h.terminals.viewedSessions.delete(windowId)
    this.h.pendingDetail.delete(windowId)
    this.h.loadingScreen.loading.delete(windowId)
    if (this.h.restartBlocked.delete(windowId)) {
      this.h.restartGate.evaluate()
      void this.h.updater.recheck()
    }
    const slug = this.h.bindings.get(windowId)
    if (slug === undefined) return
    this.h.bindings.delete(windowId)
    if (this.h.windowsOf(slug).length === 0 && this.h.contexts.get(slug)?.activated) console.log(`[项目] 窗口已关闭，项目 ${slug} 在后台继续运行`)
    this.broadcastRunning()
    this.h.windowState.saveState()
  }

  /**
   * 把已启动项目集合（TK-180 / TK-186）与其中后台运行的项目（D-57）推给所有窗口，
   * 各窗口的 ⌃数字、项目菜单与“后台运行中”标记一致；同时刷新总览与 Dock / 应用菜单。
   */
  private broadcastRunning(): void {
    const background = this.h.backgroundProjects()
    this.h.deps.host.broadcast(IPC_PUSH.startedProjects, this.h.started.list())
    this.h.deps.host.broadcast(IPC_PUSH.backgroundProjects, background)
    this.h.deps.host.onBackgroundProjects?.(background.flatMap((slug) => {
      const ctx = this.h.contexts.get(slug)
      return ctx ? [{ slug, name: ctx.cfg.name }] : []
    }))
    this.h.overview.changed()
  }

  /** 首次有窗口使用时激活（幂等）。 */
  private activate(ctx: ProjectContext): void {
    if (ctx.activated) return
    ctx.activated = true
    const slug = ctx.cfg.slug
    if (this.h.started.add(slug)) this.broadcastRunning()
    // 上次没送到的调研报告先放回去，再放其他待送达的消息：报告要排在用户的下一条消息前面
    ctx.reportsPending = true
    void ctx.research
      .restoreReports()
      .catch((e: unknown) => console.error('[调研] 放回待送达的报告失败：', errMsg(e)))
      .then(() => this.h.restorePendingInjections(ctx))
      .finally(() => {
        ctx.reportsPending = false
        this.h.flushInjectors(ctx)
      })
    void this.h.smartNetwork.refresh() // 项目引用智能 Profile（TK-333）：确保在检测网络、必要时弹确认框
    // 话题入库（D-74）：先把旧的 Artifact 话题迁移成文档话题（一次性、可重入），再开始跟随已绑定的文件
    void ctx
      .migrateArtifacts()
      .then((r) => {
        if (r.skipped) return
        console.log(`[迁移] 项目 ${slug}：Artifact 话题已迁移为文档话题（新建 ${r.created.length} 个话题，删除 ${r.removed} 个 .discussion.json）`)
        this.h.pushProject(slug, IPC_PUSH.boardChanged)
      })
      .catch((e: unknown) => console.error(`[迁移] 项目 ${slug} 的 Artifact 话题迁移失败（下次打开重试）：`, errMsg(e)))
      .finally(() => {
        if (ctx.activated) ctx.repoDocs.start()
      })
    ctx.agentControl.start() // agent 操控（TK-356）：作废超时的待确认请求
    // 初始化脚本结束后再补齐子仓库（TK-667）
    void ctx.subRepos.open().then(() => this.h.mainWorkDirSetup.catchUp(ctx)).catch((e: unknown) => console.error('[主工作目录初始化] 补跑失败：', errMsg(e))).then(() => ctx.subRepos.syncMounts())
    ctx.mergeDefer.start() // reviewer 暂缓合并的跟踪（TK-422）
    // 小改动直改（D-122）：重新跑被中断的检查，继续没完成的合入
    void ctx.quick.activate().catch((e: unknown) => console.error('[直改] 启动恢复失败：', errMsg(e)))
    // 刷新主工作目录、清理遗留的合并临时分支 review/*（TK-514：已合入的，和任务已不在 review 的）
    void ctx.reviewHousekeeping?.().catch((e: unknown) => console.error('[合并] 启动整理失败：', errMsg(e)))
    // 子仓库列表：转换旧配置、做完没做的远端检查，有增减时提示去重新扫描
    void ctx.subRepoList.open().catch((e: unknown) => console.error('[子仓库] 扫描失败：', errMsg(e)))
    // 全量测试：上次没跑完的重新排上，补跑错过的，同步发布拦截标记
    void ctx.fullTest.start().catch((e: unknown) => console.error('[全量测试] 启动失败：', errMsg(e)))
    void ctx.checkSetup.start().catch((e: unknown) => console.error('[合并检查] 启动失败：', errMsg(e)))
    void ctx.branchPush.start().catch((e: unknown) => console.error('[推送] 启动失败：', errMsg(e)))
    ctx.pushListener = (e: FlagshipEvent) => {
      this.h.pushProject(slug, IPC_PUSH.event, e)
      // 主入口发到话题 / 任务里的话，同时就是那里的一条记录（TK-560）
      if (BOARD_KINDS.has(e.kind) || e.entryNo !== undefined) this.h.pushProject(slug, IPC_PUSH.boardChanged)
      if (SLEEP_GUARD_KINDS.has(e.kind)) void this.h.sleepGuard.refresh()
      // 任务合并 / 完成 / 取消可能解锁依赖它的下游任务（TK-127）：立即做一次派单检查（签名不变则不会重复注入）
      // 请求合并也会让任务离开执行中：有互斥资源时要立即释放（TK-544）
      if (e.kind === 'merge_result' || e.kind === 'task_updated' || (e.kind === 'merge_requested' && this.h.resources.service.mutexDefs().length > 0)) void this.h.taskCycle.checkDispatch()
      // 被禁用的 worker 手上任务离开 in_progress / rejected 后立即下线（TK-215）
      if (e.kind === 'merge_requested' || e.kind === 'merge_result' || e.kind === 'task_updated') void this.h.workers.enforceDisabled(ctx).catch((err: unknown) => console.error('[禁用] 落实失败：', errMsg(err)))
      // 合并请求 / 合并结果由 app 自动通知（D-81 q5，TK-422）：请求 → reviewer，结果 → 任务负责人；休眠的先唤醒
      if ((e.kind === 'merge_requested' || e.kind === 'merge_result') && e.ref) void this.notifyMerge(ctx, e.kind, e.ref, e.seq)
      if (e.kind === 'task_updated' && e.ref) void ctx.appMerge.taskChanged(e.ref)
      // 有任务合入后，app 挂的子仓库跟到工作分支最新（TK-667）
      if (isMergedTransition(e)) void ctx.subRepos.syncMounts()
      if (isMergedTransition(e) && e.ref) void this.pushMerged(ctx, e.ref)
      // 尝试性父任务的确认：请求合并、任务变化、话题里有回复或状态变化
      if (e.kind === 'merge_requested' || e.kind === 'task_updated' || e.kind === 'discussion_replied' || e.kind === 'discussion_status') void ctx.parentTasks.check()
      // 任务 → 话题同步（本机看板 D-10 / TK-62）：合并 / 标记完成时，关联着已定论的话题就叫醒 Architect 回执行结果
      if ((e.kind === 'merge_result' || e.kind === 'task_updated') && e.ref) void this.syncFinishedTask(ctx, e)
      // 任务离开 in_progress（merge_request / done / cancelled / 释放）是 worker 的重启时机：立即检查一次（TK-107）
      if (e.kind === 'task_updated' && this.h.staleLogin.autoRestartStale() && ctx.sessions.list().some((s) => s.promptStale)) {
        ctx.stale.tick().catch((err: unknown) => console.error('[自动重启] 任务边界检查失败：', errMsg(err)))
      }
    }
    ctx.events.on('event', ctx.pushListener)
    void this.dedupeDisplayNames(ctx)
      .catch((e: unknown) => console.error(`[迁移] 项目 ${slug} 显示名去重失败：`, errMsg(e)))
      .then(() => ctx.monitors.activate())
      .catch((e: unknown) => console.error(`[monitor] 项目 ${slug} 启动脚本失败：`, errMsg(e)))
    // 启动时全量对账挂起状态（TK-159）：旧数据里"todo 且依赖未满足"的任务转为 blocked；依赖 / 话题已满足的挂起任务解除
    // D-32：先一次性清掉旧的指定 worker / claimed 状态，再对账
    ctx.board
      .migrateDispatch()
      .then((n) => (n > 0 ? console.log(`[派单] 项目 ${slug}：迁移了 ${n} 个旧任务（清空指定 worker / claimed 状态）`) : undefined))
      .catch((e: unknown) => console.error(`[派单] 项目 ${slug} 迁移旧任务失败：`, errMsg(e)))
      .then(() => ctx.board.reconcileBlocked())
      .catch((e: unknown) => console.error(`[挂起] 项目 ${slug} 启动对账失败：`, errMsg(e)))
    void ctx.runLog.start(APP_VERSION)
    readAgentMessages(ctx)
    ctx.agentMessageTimer = setInterval(() => readAgentMessages(ctx), AGENT_MESSAGE_MS)
    ctx.agentMessageTimer.unref?.()
    const lastStatus = new Map<string, SessionRuntime['status']>()
    ctx.sessions.on('change', (all: SessionRuntime[]) => {
      // 做完一轮：之后送达的算新的一轮（来源追溯用）
      for (const s of all) {
        if (s.status === 'idle' && lastStatus.get(s.name) === 'busy') ctx.links.idle(s.name)
        lastStatus.set(s.name, s.status)
      }
      // 后台项目也要记忙闲（运行状态页，TK-558）
      void ctx.runLog.sessions(all)
      if (!ctx.activated) return
      const list = sessionViews(ctx, all)
      this.h.pushProject(slug, IPC_PUSH.sessions, list)
      this.h.overview.changed()
      this.h.loadingScreen.refreshLoadingProgress(slug, list)
      ctx.login.onSessions()
      this.h.terminals.syncPty(ctx)
      ctx.bridge.flush()
      this.h.flushInjectors(ctx)
      this.h.external.service.flush()
      void this.h.roleSwitch.settle(ctx)
    })
    // 每个轮询周期都补一次挂载与注入：状态稳定（不发 'change'）时也能从瞬时失败中恢复。
    ctx.sessions.on('polled', () => {
      if (!ctx.activated) return
      if (!ctx.appMerge.running) ctx.appMerge.start() // 启动时对账失败，这次才确认了会话状态
      this.h.terminals.syncPty(ctx)
      ctx.bridge.flush()
      this.h.flushInjectors(ctx)
      this.h.external.service.flush()
      void this.h.roleSwitch.settle(ctx)
    })
  }

  /** 任务合并 / 标记完成 → 关联话题（本机看板 D-10 / TK-62）：写记录、叫醒 Architect。失败只记日志，不影响任务本身。 */
  private async syncFinishedTask(ctx: ProjectContext, e: FlagshipEvent): Promise<void> {
    const sync = ctx.taskDiscussionSync
    const kind = finishKindOfEvent(e)
    if (!sync || !kind || !e.ref) return
    try {
      await sync.onFinished(await ctx.board.getTask(e.ref), kind)
    } catch (err) {
      console.error(`[任务同步] ${e.ref}（${kind === 'merged' ? '已合并' : '已标记完成'}）同步到关联话题失败：`, errMsg(err))
    }
  }

  /** 合入主工作分支后推送（设置打开时）；子任务只是合入父任务的分支，不推。 */
  private async pushMerged(ctx: ProjectContext, taskId: string): Promise<void> {
    try {
      if ((await ctx.board.getTask(taskId)).parentId === undefined) await ctx.branchPush.request()
    } catch (e) {
      console.error(`[推送] ${taskId} 合入后没能开始推送：`, errMsg(e))
    }
  }

  /** 合并请求 → reviewer；合并结果 → 任务负责人（Architect 自己执行的任务就是 Architect）。休眠的先唤醒；失败只记日志。 */
  private async notifyMerge(ctx: ProjectContext, kind: 'merge_requested' | 'merge_result', taskId: string, seq: number): Promise<void> {
    try {
      // app 自动合并（TK-557）；关掉后手上的还没做完时也不通知，reviewer 恢复时会收到全部待合并的任务
      const byApp = switchOn(ctx.cfg, 'appMerge')
      if (kind === 'merge_requested' && (byApp || ctx.appMerge.working)) return await ctx.appMerge.requested(taskId)
      if (kind === 'merge_result') {
        const t = await ctx.board.getTask(taskId)
        // 失败只影响打回时的线索，不影响通知本身
        if (t.status === 'merged' && t.mergeCommit && t.parentId === undefined) await ctx.quick.onTaskMerged(t.mergeCommit).catch((e: unknown) => console.error('[直改] 更新未检查清单失败：', errMsg(e)))
      }
      await notifyMergeEvent(
        {
          quickNotice: () => ctx.quick.uncheckedNotice().catch(() => undefined),
          getTask: (id) => ctx.board.getTask(id),
          label: (name) => labelOfSessionName(name, ctx.cfg.sessions, ctx.sessionNames),
          byApp,
          reviewerName: () => ctx.sessionNames.reviewer,
          deliver: (name, key, text, kind) => void this.h.deliver(ctx, name, key, text, kind),
          checksPending: () => ctx.checkSetup.gateReason(),
          deferForChecks: async (id, reason) => {
            ctx.mergeDefer.defer(id, 'checks', reason)
            await ctx.board.updateTask(id, APP_EVENT_ACTOR, { note: `暂不能合并：${reason}。任务仍在待合并，配置好后自动继续` })
          },
          resourceBusy: () => this.h.resources.service.busyText(),
          deferForResource: async (id, reason) => {
            ctx.mergeDefer.defer(id, 'resource', reason)
            await ctx.board.updateTask(id, APP_EVENT_ACTOR, { note: `合并暂缓：${reason}，资源回到共享后自动通知 reviewer 继续` })
          }
        },
        kind,
        taskId,
        seq
      )
    } catch (e) {
      console.error(`[合并通知] ${taskId} 通知失败：`, errMsg(e))
    }
  }

  /** 停止轮询、断开 PTY、摘掉监听；上下文本身保留以继续服务 MCP（不停止 claude 后台会话）。 */
  deactivate(ctx: ProjectContext): void {
    if (!ctx.activated) return
    ctx.activated = false
    if (this.h.started.remove(ctx.cfg.slug)) this.broadcastRunning()
    ctx.sessions.stopPolling()
    clearInterval(ctx.agentMessageTimer)
    ctx.sessions.removeAllListeners('change')
    ctx.sessions.removeAllListeners('polled')
    if (ctx.pushListener) ctx.events.off('event', ctx.pushListener)
    ctx.pushListener = undefined
    ctx.monitors.deactivate() // 项目关闭：kill 全部 watch 脚本（进程组）
    ctx.repoDocs.stop()
    ctx.appMerge.stop()
    ctx.branchPush.stop()
    ctx.checkSetup.stop()
    ctx.fullTest.stop()
    ctx.research.stop()
    ctx.mergeDefer.stop()
    ctx.quick.stop()
    for (const name of Object.values(ctx.sessionNames)) this.h.ptyHub.detach(name)
  }

  // ---- 关闭 / 归档 / 删除（TK-209 / E1） ----

  /** 有忙碌会话时弹窗确认（复用关窗停 agent 的确认语义）；返回 false 表示用户取消。 */
  private async confirmBusy(windowId: WindowId | undefined, slug: string, action: string): Promise<boolean> {
    const ctx = this.h.contexts.get(slug)
    if (!ctx) return true
    const busy = ctx.sessions.list().filter((s) => isBusyStatus(s.status)).map((s) => s.name)
    if (ctx.appMerge.activity !== undefined) busy.push(`app：${ctx.appMerge.activity}`)
    if (ctx.checkSetup.working) busy.push('合并检查：正在试跑')
    if (ctx.fullTest.working) busy.push(`全量测试：${fullTestLine(await ctx.fullTest.view())}`)
    for (const r of (await ctx.research.view()).items) busy.push(`调研助手 ${r.id}（${r.question.slice(0, 60)}）`)
    if (busy.length === 0) return true
    return this.h.deps.host.confirm(windowId, {
      message: `${action}项目 ${ctx.cfg.name} 前，还有 agent 正在工作`,
      detail: `${busy.map((s) => `• ${s}`).join('\n')}\n\n继续会停止该项目的全部 agent（worktree 与分支保留）。`,
      confirmLabel: action === '停止' ? '停止项目' : `停止并${action}`
    })
  }

  /**
   * 停用项目（停止、归档、删除共用）：停止全部会话、停掉 Monitor 与计划任务、解除所有窗口的绑定并移出已打开项目；数据保留，可随时重新打开。
   * 项目没有上下文（本次运行未打开过）时临时建一个，确保残留的后台会话也被停止。
   */
  private closeNow(slug: string): Promise<{ failed: string[] }> {
    return this.h.windowState.serial(() => this.closeNowUnlocked(slug))
  }

  /** closeNow 的本体（调用方已在 windowState.serial 内）。 */
  private async closeNowUnlocked(slug: string): Promise<{ failed: string[] }> {
    {
      let ctx = this.h.contexts.get(slug)
      if (!ctx) {
        const cfg = await this.h.store.get(slug)
        if (!cfg) throw new Error(`项目 ${slug} 不存在`)
        ctx = this.h.contexts_.buildContext(cfg)
      }
      try {
        await ctx.sessions.loadRecords()
      } catch (e) {
        console.error(`[项目] 停止 ${slug}：读取会话记录失败：`, errMsg(e))
      }
      const { failed } = await this.h.windowState.stopContext(ctx)
      for (const windowId of this.h.windowsOf(slug)) {
        this.h.bindings.delete(windowId)
        this.h.pendingDetail.delete(windowId)
        this.h.loadingScreen.loading.delete(windowId)
        if (this.h.deps.host.exists(windowId)) {
          this.h.deps.host.onWindowProject(windowId, null)
          this.h.deps.host.send(windowId, IPC_PUSH.projectClosed, slug)
        }
      }
      this.deactivate(ctx)
      await ctx.appMerge.stopped()
      await ctx.branchPush.settled()
      await ctx.fullTest.stopped()
      await ctx.checkSetup.stopped()
      await ctx.research.stopped()
      await this.h.resources.mutex.projectClosed(ctx).catch((e: unknown) => console.error('[互斥资源] 停止项目时释放失败：', errMsg(e)))
      ctx.login.dispose()
      await ctx.sessions.whenIdle().catch(() => undefined)
      // 不等结果的后台写入（看板对账、待送达消息、运行记录等）还在写时，删除项目会失败，或把目录又建出来（TK-576）
      await ctx.runLog.idle()
      await whenLocksIdle(ctx.dir)
      this.h.contexts.delete(slug)
      if (this.h.resources.service.mutexDefs().length > 0) void this.h.taskCycle.checkDispatch() // 释放的互斥资源可以给别的项目了
      if (this.h.windowState.lastProject === slug) this.h.windowState.lastProject = undefined
      this.h.windowState.saveState()
      if (failed.length > 0) await this.h.windowState.recordUnstopped(failed)
      console.log(`[项目] 已停止项目 ${slug}${failed.length > 0 ? `（未能停止：${failed.join('、')}）` : ''}`)
      return { failed }
    }
  }

  private async setArchivedFlag(slug: string, archived: boolean): Promise<void> {
    await this.h.store.update(slug, (cfg) => {
      const next = { ...cfg }
      if (archived) next.archived = true
      else delete next.archived
      return next
    })
    const ctx = this.h.contexts.get(slug)
    if (ctx) {
      if (archived) ctx.cfg = { ...ctx.cfg, archived: true }
      else {
        const { archived: _drop, ...rest } = ctx.cfg
        void _drop
        ctx.cfg = rest
      }
    }
  }

  /**
   * 停止项目（D-57；总览与后台项目菜单同此）：有忙碌 agent 时确认，
   * 确认后停止全部 agent、kill Monitor 脚本、停用项目，并关闭该项目的全部窗口。windowId 是发起请求的窗口（确认框挂在它上面）。
   */
  async stopProjectAndClose(windowId: WindowId | undefined, slug: string, opts: { skipConfirm?: boolean } = {}): Promise<ProjectCloseResult> {
    validateSlug(slug)
    if (!opts.skipConfirm && !(await this.confirmBusy(windowId, slug, '停止'))) return { ok: false, cancelled: true }
    const windows = this.h.windowsOf(slug)
    const { failed } = await this.closeNow(slug)
    for (const id of windows) if (this.h.deps.host.exists(id)) this.h.deps.host.closeWindow?.(id)
    this.h.deps.host.broadcast(IPC_PUSH.projectsChanged)
    this.h.overview.changed()
    return { ok: true, failed }
  }

  /** 归档 / 恢复的公共参数（D-69）。 */
  private archiveOps(cfg: ProjectConfig, op: 'archive' | 'unarchive'): ArchiveOps {
    const names = sessionNamesOf(this.h.deps.paths, cfg)
    return {
      projectDir: this.h.deps.paths.projectDir(cfg.slug),
      archiveDir: resolveArchiveDir(this.h.deps.settings, this.h.deps.paths.dataDir),
      appVersion: APP_VERSION,
      sessionName: (role) => names[role] ?? role,
      label: (role) => {
        const s = cfg.sessions.find((x) => x.role === role)
        if (!s && role === MERGE_DIR_NAME) return '合并目录'
        if (!s && role.startsWith('parent-')) return `父任务目录 ${role.slice('parent-'.length)}`
        return s && s.workerId !== undefined ? sessionLabel(s) : role
      },
      onProgress: (phase, item) => this.archiveProgress(cfg.slug, op, phase, item),
      ...(this.h.deps.gitDeps ? { gitDeps: this.h.deps.gitDeps } : {}),
      ...this.h.deps.archiveIo
    }
  }

  private archiveProgress(slug: string, op: 'archive' | 'unarchive', phase: ArchivePhase, item?: string): void {
    this.h.deps.host.broadcast(IPC_PUSH.archiveProgress, { slug, op, phase, ...(item ? { item } : {}) })
  }

  /** 已归档项目的归档记录（界面「恢复」弹窗展示用）；没有 archive.json（旧式归档）返回 null。 */
  async archiveInfo(slug: string): Promise<ArchiveInfo | null> {
    validateSlug(slug)
    return (await readArchiveInfo(this.h.deps.paths.projectDir(slug))) ?? null
  }

  /** 归档清单校验的范围（§11）：主仓库、本项目存在的 worktree、各会话的 Claude Code 会话记录目录。 */
  async archivePlanScope(slug: string): Promise<{ repoPath: string; worktreeDirs: string[]; claudeDirs: string[] }> {
    validateSlug(slug)
    const cfg = await this.h.store.get(slug)
    if (!cfg) throw new Error(`项目 ${slug} 不存在`)
    const worktreeDirs: string[] = []
    const sessionDirs = sessionWorktreeDirs(cfg, this.h.deps.paths.projectDir(slug))
    for (const { dir } of sessionDirs) if (await fs.stat(dir).then(() => true, () => false)) worktreeDirs.push(dir)
    // 会话记录按 cwd 编码：repo 类会话用主仓库，其余用各自的 worktree
    const cwds = new Set([cfg.repoPath, ...sessionDirs.map((d) => d.dir)])
    const projectsDir = join(homedir(), '.claude', 'projects')
    return { repoPath: cfg.repoPath, worktreeDirs, claudeDirs: [...cwds].map((c) => join(projectsDir, encodeProjectDir(c))) }
  }

  /** 归档预检（只读）：worktree、未提交改动、大小、压缩包位置与剩余空间（空间不足抛错）。 */
  async archivePreview(slug: string, packed?: readonly string[], removals?: readonly string[]): Promise<ArchivePreview> {
    validateSlug(slug)
    const cfg = await this.h.store.get(slug)
    if (!cfg) throw new Error(`项目 ${slug} 不存在`)
    if (cfg.archived) throw new Error(`项目 ${cfg.name} 已经归档`)
    return previewArchive(cfg, { ...this.archiveOps(cfg, 'archive'), onProgress: undefined }, packed, removals)
  }

  /**
   * 归档（D-69）：有忙碌会话时先确认（skipConfirm 跳过）→ 停止项目 → 打包数据目录 → 删除 worktree → 标记 archived。
   * 整个过程在 windowState.serial 内串行（与打开 / 关闭 / 删除项目互斥）。打包失败时项目保持「已关闭、未归档」并抛错。
   */
  async archiveProject(windowId: WindowId | undefined, slug: string, opts: { skipConfirm?: boolean; plan?: ResolvedPlan; discard?: readonly string[] } = {}): Promise<ArchiveResult | { cancelled: true }> {
    validateSlug(slug)
    if (!opts.skipConfirm && !(await this.confirmBusy(windowId, slug, '归档'))) return { cancelled: true }
    try {
      return await this.h.windowState.serial(async () => {
        const cfg = await this.h.store.get(slug)
        if (!cfg) throw new Error(`项目 ${slug} 不存在`)
        if (cfg.archived) throw new Error(`项目 ${cfg.name} 已经归档`)
        // 子仓库里有没确认过的内容：连项目都不停（TK-665）
        const unconfirmed = unconfirmedRisks(await archiveRisks(cfg, this.h.deps.paths.projectDir(slug), this.h.deps.gitDeps, opts.plan?.include.map((i) => i.path), opts.plan?.cleanup.map((i) => i.path)), opts.discard)
        if (unconfirmed.length > 0) throw new Error(subRepoRiskError(unconfirmed))
        this.archiveProgress(slug, 'archive', 'closing')
        const { failed: unstopped } = await this.closeNowUnlocked(slug)
        this.removeSessionSettings(cfg)
        const ops = { ...this.archiveOps(cfg, 'archive'), ...(opts.discard ? { discard: opts.discard } : {}) }
        // 归档记录写进事件日志（随数据一起打包，恢复后时间线里能看到）
        await new EventLog(ops.projectDir)
          .append({
            actor: APP_EVENT_ACTOR,
            kind: 'session_status',
            text: `项目归档：压缩包写入 ${ops.archiveDir}，删除全部 worktree（未提交改动打包进压缩包，恢复时放回）${opts.plan ? `；按归档清单额外打包 ${opts.plan.include.length} 项、清理 ${opts.plan.cleanup.length} 项` : ''}`
          })
          .catch((e: unknown) => console.error('[归档] 写入事件失败：', errMsg(e)))
        const r = await archiveProjectData(cfg, ops, opts.plan)
        await this.setArchivedFlag(slug, true)
        const failedText = r.info.failed.length > 0 ? `；删除失败：${r.info.failed.map((f) => `${f.path}（${f.reason}）`).join('、')}` : ''
        console.log(`[项目] 已归档项目 ${slug}：压缩包 ${r.info.archivePath}，删除 ${r.removed.length} 个 worktree，释放约 ${formatBytes(r.info.freedBytes)}${failedText}`)
        return {
          slug,
          archivePath: r.info.archivePath,
          freedBytes: r.info.freedBytes,
          removed: r.removed,
          failed: r.info.failed,
          unstopped,
          ...(r.info.extras ? { extras: r.info.extras } : {}),
          ...(r.info.cleaned ? { cleaned: r.info.cleaned } : {})
        }
      })
    } finally {
      this.h.deps.host.broadcast(IPC_PUSH.projectsChanged)
      this.h.overview.changed()
    }
  }

  /** 恢复（D-69）：解包数据、重建 worktree、清除 archived 标记；不打开项目。 */
  async unarchiveProject(slug: string): Promise<UnarchiveResult> {
    validateSlug(slug)
    try {
      return await this.h.windowState.serial(async () => {
        const cfg = await this.h.store.get(slug)
        if (!cfg) throw new Error(`项目 ${slug} 不存在`)
        if (!cfg.archived) throw new Error(`项目 ${cfg.name} 没有归档`)
        return this.restoreNow(cfg)
      })
    } finally {
      this.h.deps.host.broadcast(IPC_PUSH.projectsChanged)
      this.h.overview.changed()
    }
  }

  /**
   * 恢复并打开（TK-523）：先恢复（解包数据、重建 worktree、放回未提交改动），成功后打开项目让团队继续执行；
   * 恢复失败抛出原因、不打开（项目保持已归档）。openAs：'reopen' 聚焦已有窗口或新开窗口（总览入口）；'switch' 在发起窗口里切换（侧栏入口）。
   * 恢复成功但打开失败时不抛错：结果带 opened:false 与 openError（项目已恢复，可手动打开）。
   */
  async restoreAndOpen(windowId: WindowId, slug: string, openAs: 'reopen' | 'switch'): Promise<UnarchiveResult> {
    const r = await this.unarchiveProject(slug)
    try {
      if (openAs === 'switch') await this.switchProject(windowId, slug)
      else await this.reopenProject(slug)
      return { ...r, opened: true }
    } catch (e) {
      console.error(`[项目] 恢复 ${slug} 后打开失败：`, errMsg(e))
      return { ...r, opened: false, openError: errMsg(e) }
    }
  }

  /** 恢复的本体（调用方已在 windowState.serial 内）；旧式归档（没有 archive.json）只清标记。 */
  private async restoreNow(cfg: ProjectConfig): Promise<UnarchiveResult> {
    const ops = this.archiveOps(cfg, 'unarchive')
    const info = await readArchiveInfo(ops.projectDir)
    if (!info) {
      await this.setArchivedFlag(cfg.slug, false)
      console.log(`[项目] 已取消归档项目 ${cfg.slug}（旧式归档，无压缩包）`)
      return { slug: cfg.slug, restoredArchivePath: '', worktrees: [] }
    }
    const r = await restoreProjectData(cfg, {
      projectDir: ops.projectDir,
      ...(ops.onProgress ? { onProgress: ops.onProgress } : {}),
      ...(ops.tar ? { tar: ops.tar } : {}),
      setup: (role, dir) => this.h.setup.run(cfg, { role }, dir)
    })
    await this.setArchivedFlag(cfg.slug, false)
    const skipped = r.worktrees.filter((w) => w.status === 'skipped')
    const kept = r.worktrees.filter((w) => w.changes === 'kept')
    const applied = r.worktrees.filter((w) => w.changes === 'applied')
    const keptText = kept.length > 0 ? `；未提交改动没能放回，已保留：${kept.map((w) => `${w.label}（${w.keptAt ?? '保留失败'}：${w.changesReason ?? ''}）`).join('、')}` : ''
    const extraFailed = (r.extras ?? []).filter((x) => x.status === 'failed')
    const extraText = (r.extras ?? []).length > 0 ? `；额外打包项放回 ${(r.extras ?? []).length - extraFailed.length} 项${extraFailed.length > 0 ? `，失败：${extraFailed.map((x) => `${x.path}（${x.reason ?? ''}）`).join('、')}` : ''}` : ''
    const text = `项目已从归档恢复（归档于 ${info.archivedAt}，当时释放约 ${formatBytes(info.freedBytes)}）：重建 ${r.worktrees.filter((w) => w.status === 'created').length} 个 worktree${skipped.length > 0 ? `，跳过 ${skipped.map((w) => `${w.label}（${w.reason ?? ''}）`).join('、')}` : ''}${applied.length > 0 ? `；已放回未提交改动：${applied.map((w) => w.label).join('、')}` : ''}${keptText}${extraText}；压缩包保留为 ${r.restoredArchivePath}`
    await new EventLog(ops.projectDir).append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text }).catch((e: unknown) => console.error('[归档] 写入事件失败：', errMsg(e)))
    console.log(`[项目] ${cfg.slug}：${text}`)
    return { slug: cfg.slug, ...r }
  }

  /** 归档 / 恢复（D-69 起都走释放空间的新流程）。skipConfirm：agent 操控（TK-358）已由用户在确认弹窗里允许，不再弹「有 agent 正在工作」的二次确认 */
  async setProjectArchived(windowId: WindowId | undefined, slug: string, archived: boolean, opts: { skipConfirm?: boolean } = {}): Promise<ProjectCloseResult> {
    if (!archived) {
      await this.unarchiveProject(slug)
      return { ok: true, failed: [] }
    }
    const r = await this.archiveProject(windowId, slug, opts)
    if ('cancelled' in r) return { ok: false, cancelled: true }
    return { ok: true, failed: r.unstopped }
  }

  /** 删除项目时勾选删除 worktree 会丢的子仓库内容（TK-665，界面逐项确认用） */
  async deletePreview(slug: string): Promise<SubRepoRisk[]> {
    validateSlug(slug)
    const cfg = await this.h.store.get(slug)
    if (!cfg) throw new Error(`项目 ${slug} 不存在`)
    return cleanupRisks(cfg, this.h.deps.paths.projectDir(slug), this.h.deps.gitDeps)
  }

  /**
   * 删除项目：先关闭，再按选项删除 worktree / 已合入的 task 分支，最后删除 `<数据目录>/projects/<slug>/`。
   * 名称确认由界面完成，这里再校验一次 confirmName。主仓库目录与主工作分支绝不触碰。
   */
  /** 归档、删除后会话不会再用原来的参数重启：删掉带密钥的设置文件（settingsFile.ts）。 */
  private removeSessionSettings(cfg: ProjectConfig): void {
    const dir = sessionSettingsDir(this.h.deps.paths.dataDir)
    for (const s of cfg.sessions) removeSettingsFile(sessionSettingsPath(dir, this.h.deps.paths.sessionName(cfg.slug, s.role)))
  }

  async deleteProject(windowId: WindowId, slug: string, confirmName: string, opts: ProjectDeleteOptions): Promise<ProjectDeleteResult> {
    validateSlug(slug)
    const cfg = await this.h.store.get(slug)
    if (!cfg) throw new Error(`项目 ${slug} 不存在`)
    if (confirmName.trim() !== cfg.name.trim()) throw new Error('输入的项目名不一致，未删除')
    if (!(await this.confirmBusy(windowId, slug, '删除'))) return { ok: false, cancelled: true }
    if (opts.worktrees) {
      const unconfirmed = unconfirmedRisks(await cleanupRisks(cfg, this.h.deps.paths.projectDir(slug), this.h.deps.gitDeps), opts.discard)
      if (unconfirmed.length > 0) throw new Error(subRepoRiskError(unconfirmed))
    }
    const { failed } = await this.closeNow(slug)
    this.removeSessionSettings(cfg)
    closeTimeline(this.h.deps.paths.projectDir(slug))
    const report = await this.h.windowState.serial(() => cleanupProject(this.h.deps.paths.dataDir, cfg, opts, this.h.deps.gitDeps))
    const skipped = report.items.filter((i) => !i.ok)
    console.log(`[项目] 已删除项目 ${slug}：删除 ${report.items.length - skipped.length} 项，跳过 ${skipped.length} 项${skipped.length > 0 ? `（${skipped.map((i) => `${i.target}：${i.reason ?? ''}`).join('；')}）` : ''}`)
    this.h.deps.host.broadcast(IPC_PUSH.projectsChanged)
    this.h.overview.changed()
    return { ok: true, report, failed }
  }
}
