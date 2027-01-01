import {
  GitSetupError,
  assertRepoAndBranch as realAssertRepoAndBranch,
  createBranch as realCreateBranch,
  ensureWorktree as realEnsureWorktree,
  resolveSessionCwd as realResolveSessionCwd
} from '../git/gitService'
import type { SetupResult, WorktreeSetupService } from '../git/worktreeSetup'
import { assertRoleAllowed } from '../../shared/roles'
import type { AppPaths } from '../paths'
import { ensureTrusted as realEnsureTrusted } from '../session/trust'
import type { BoardStore } from '../store/boardStore'
import { type ProjectStore, validateSlug } from '../store/projectStore'
import type { CreateProjectOptions } from '../../shared/ipc'
import type { ProjectConfig } from '../../shared/types'
import { type ProjectSeed, validateSeed } from '../../shared/setupDraft'
import { rm } from 'node:fs/promises'
import { promptVarsFor, renderPrompt, writePromptFiles } from './prompts'
import { APP_ACTOR } from './triageBridge'
import type { MainBranchSetup } from './mainBranchSetup'
import { fillMissingIdentities } from '../../shared/workerIdentity'

export { APP_ACTOR }

export const REQUIREMENT_DISCUSSION_ID = 'D-1'

export interface CreateProjectDeps {
  paths: AppPaths
  store: ProjectStore
  boardFor: (cfg: ProjectConfig) => Pick<BoardStore, 'listDiscussions' | 'createDiscussion' | 'subscribe'> & Partial<Pick<BoardStore, 'createTask'>>
  sessionsFor: (cfg: ProjectConfig) => { reconcile(setupResults?: Record<string, SetupResult>): Promise<void> }
  /** worktree 创建后的钩子脚本；缺省时不执行 */
  setup?: WorktreeSetupService
  git?: {
    assertRepoAndBranch: typeof realAssertRepoAndBranch
    createBranch?: typeof realCreateBranch
    resolveSessionCwd: typeof realResolveSessionCwd
    ensureWorktree: typeof realEnsureWorktree
  }
  ensureTrusted?: (dir: string) => Promise<void>
  /** 查远端有没有主工作分支；缺省时只看本地 */
  mainBranch?: MainBranchSetup
}

/** 主进程内部的创建选项：在界面可传的选项之外，带建项目助手的草案（D-96 / TK-472）。 */
export interface CreateProjectInternalOptions extends CreateProjectOptions {
  /** 首批内容：D-1 正文与首批话题 / 任务；只在全新项目上写入，写入失败整体回滚 */
  seed?: ProjectSeed
}

/** 首批内容的作者：用户在预览里确认过的内容，记为用户创建 */
export const SEED_ACTOR = 'user'

export function sessionNamesOf(paths: AppPaths, cfg: ProjectConfig): Record<string, string> {
  return Object.fromEntries(cfg.sessions.map((s) => [s.role, paths.sessionName(cfg.slug, s.role)]))
}

/**
 * 创建（或补全）项目：先做全部校验与 worktree 准备，任一失败则不写任何项目文件；
 * 然后保存配置、写角色提示词、确保 D-1 存在，最后对账启动会话。重复调用是幂等的。
 */
export async function createProject(
  rawInput: ProjectConfig,
  deps: CreateProjectDeps,
  opts: CreateProjectInternalOptions = {}
): Promise<void> {
  const git = deps.git ?? {
    assertRepoAndBranch: realAssertRepoAndBranch,
    createBranch: realCreateBranch,
    resolveSessionCwd: realResolveSessionCwd,
    ensureWorktree: realEnsureWorktree
  }
  const ensureTrusted = deps.ensureTrusted ?? ((dir: string) => realEnsureTrusted(dir))
  // 新项目直接分配 worker 编号与显示名（D-56）：Architect → W-0，worker-N → W-N；写入 nextWorkerId，读取时不再走旧项目迁移
  const ids = fillMissingIdentities(rawInput)
  const input: ProjectConfig = { ...rawInput, sessions: ids.sessions, nextWorkerId: ids.nextWorkerId }

  validateSlug(input.slug)
  // 首批内容先整体校验（写任何文件之前），不合法直接失败
  if (opts.seed) validateSeed(opts.seed)
  const prev = await deps.store.get(input.slug)
  if (prev && (prev.repoPath !== input.repoPath || prev.mainBranch !== input.mainBranch)) {
    throw new Error(
      `项目 ${input.slug} 已存在（仓库 ${prev.repoPath}，主工作分支 ${prev.mainBranch}），不能改为仓库 ${input.repoPath}、主工作分支 ${input.mainBranch}；请换一个项目标识`
    )
  }
  if (!prev) for (const s of input.sessions) assertRoleAllowed(s.role)
  const sessionNames = sessionNamesOf(deps.paths, input)
  const promptVars = promptVarsFor(input, sessionNames)
  // 先渲染一遍提示词：未知角色/Model Provider 在写任何文件之前失败。
  for (const s of input.sessions) renderPrompt(s.role, promptVars)
  let missing: GitSetupError | undefined
  try {
    await git.assertRepoAndBranch(input.repoPath, input.mainBranch)
  } catch (e) {
    if (!(e instanceof GitSetupError && e.code === 'BRANCH_MISSING')) throw e
    missing = e
  }
  // 远端已有就直接用，不从别的分支新建；连不上、两边各有新提交等在这里停下。补全已有项目时不查。
  const plan = prev ? undefined : await deps.mainBranch?.plan()
  const branchToCreate = missing !== undefined && plan?.state !== 'use-remote'
  // 仅当用户已确认（提供了基线分支）时才新建；否则把 BRANCH_MISSING 抛给界面去询问。
  if (branchToCreate && !opts.createMainBranchFrom) throw missing
  // worktree 继承主仓库信任（R5），只需检查仓库本身。
  await ensureTrusted(input.repoPath)
  // 所有不改变状态的校验都已通过，此时才创建或更新分支。
  if (plan) await deps.mainBranch?.apply(plan)
  if (branchToCreate && opts.createMainBranchFrom) {
    await (git.createBranch ?? realCreateBranch)(input.repoPath, input.mainBranch, opts.createMainBranchFrom)
  }
  const setupResults: Record<string, SetupResult> = {}
  for (const s of input.sessions) {
    if (s.cwd === 'repo') continue
    const r = await git.resolveSessionCwd(input, s, { worktreeBranch: (role) => deps.paths.worktreeBranch(input.slug, role) })
    if (deps.setup) {
      const out = await deps.setup.ensure(git, input, s, r)
      if (out.setup) setupResults[s.role] = out.setup
    } else {
      await git.ensureWorktree(input.repoPath, r.dir, {
        branch: r.branch ?? input.mainBranch,
        createFrom: r.createFrom,
        // agent 自己的 worktree 可能已切到任务分支；主工作目录必须仍在主工作分支上。
        requireBranch: s.cwd !== 'worktree'
      })
    }
  }

  const projectDir = deps.paths.projectDir(input.slug)
  const architect = sessionNames['architect']
  try {
    await deps.store.save(input)
    await writePromptFiles(
      projectDir,
      input.sessions.map((s) => s.role),
      promptVars
    )

    const board = deps.boardFor(input)
    const existing = await board.listDiscussions()
    if (!existing.some((d) => d.id === REQUIREMENT_DISCUSSION_ID)) {
      await board.createDiscussion({
        title: 'requirement',
        needsUser: false,
        createdBy: APP_ACTOR,
        linkedDocs: ['docs/requirements/'],
        body: opts.seed?.requirement?.trim() || input.goal
      })
    }
    // subscribe 幂等；每次都补一次，覆盖"创建后订阅前中断"的情况。
    if (architect) await board.subscribe(REQUIREMENT_DISCUSSION_ID, architect)
    // 首批话题 / 任务（建项目助手，TK-472）：只写进全新项目，避免重复调用时重复写入
    if (opts.seed && !prev) await writeSeed(board, opts.seed, architect)
  } catch (e) {
    // 全新项目写到一半失败：删掉本次写出的项目数据目录（配置、提示词、看板），不留半截项目；已有项目不动
    if (!prev) await rm(projectDir, { recursive: true, force: true })
    throw e
  }

  await deps.sessionsFor(input).reconcile(setupResults)
}

async function writeSeed(board: ReturnType<CreateProjectDeps['boardFor']>, seed: ProjectSeed, architect: string | undefined): Promise<void> {
  if (seed.tasks.length > 0 && !board.createTask) throw new Error('看板不支持创建任务')
  for (const d of seed.discussions) {
    // 用户确认过的话题交给 Architect 跟进（订阅者 = Architect，没有则 = 用户）
    await board.createDiscussion({ title: d.title, body: d.body, needsUser: false, createdBy: SEED_ACTOR, ...(architect ? { subscribers: [architect] } : {}) })
  }
  for (const t of seed.tasks) {
    await board.createTask?.({ title: t.title, body: t.body, priority: t.priority, level: t.level, createdBy: SEED_ACTOR })
  }
}
