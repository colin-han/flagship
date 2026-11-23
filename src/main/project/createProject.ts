import {
  GitSetupError,
  assertRepoAndBranch as realAssertRepoAndBranch,
  createBranch as realCreateBranch,
  ensureWorktree as realEnsureWorktree,
  resolveSessionCwd as realResolveSessionCwd
} from '../git/gitService'
import type { SetupResult, WorktreeSetupService } from '../git/worktreeSetup'
import type { AppPaths } from '../paths'
import { ensureTrusted as realEnsureTrusted } from '../session/trust'
import type { BoardStore } from '../store/boardStore'
import { type ProjectStore, validateSlug } from '../store/projectStore'
import type { CreateProjectOptions } from '../../shared/ipc'
import type { ProjectConfig } from '../../shared/types'
import { promptVarsFor, renderPrompt, writePromptFiles } from './prompts'
import { APP_ACTOR } from './triageBridge'
import { fillMissingIdentities } from '../../shared/workerIdentity'

export { APP_ACTOR }

export const REQUIREMENT_DISCUSSION_ID = 'D-1'

export interface CreateProjectDeps {
  paths: AppPaths
  store: ProjectStore
  boardFor: (cfg: ProjectConfig) => Pick<BoardStore, 'listDiscussions' | 'createDiscussion' | 'subscribe'>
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
}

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
  opts: CreateProjectOptions = {}
): Promise<void> {
  const git = deps.git ?? {
    assertRepoAndBranch: realAssertRepoAndBranch,
    createBranch: realCreateBranch,
    resolveSessionCwd: realResolveSessionCwd,
    ensureWorktree: realEnsureWorktree
  }
  const ensureTrusted = deps.ensureTrusted ?? ((dir: string) => realEnsureTrusted(dir))
  // 新项目直接分配 worker 编号与显示名（D-56）：architect → W-0，worker-N → W-N；写入 nextWorkerId，读取时不再走旧项目迁移
  const ids = fillMissingIdentities(rawInput)
  const input: ProjectConfig = { ...rawInput, sessions: ids.sessions, nextWorkerId: ids.nextWorkerId }

  validateSlug(input.slug)
  const prev = await deps.store.get(input.slug)
  if (prev && (prev.repoPath !== input.repoPath || prev.mainBranch !== input.mainBranch)) {
    throw new Error(
      `项目 ${input.slug} 已存在（仓库 ${prev.repoPath}，主工作分支 ${prev.mainBranch}），不能改为仓库 ${input.repoPath}、主工作分支 ${input.mainBranch}；请换一个项目标识`
    )
  }
  const sessionNames = sessionNamesOf(deps.paths, input)
  const promptVars = promptVarsFor(input, sessionNames)
  // 先渲染一遍提示词：未知角色/Model Provider 在写任何文件之前失败。
  for (const s of input.sessions) renderPrompt(s.role, promptVars)
  let branchToCreate = false
  try {
    await git.assertRepoAndBranch(input.repoPath, input.mainBranch)
  } catch (e) {
    // 仅当用户已确认（提供了基线分支）时才继续；否则把 BRANCH_MISSING 抛给界面去询问。
    if (!(e instanceof GitSetupError && e.code === 'BRANCH_MISSING' && opts.createMainBranchFrom)) throw e
    branchToCreate = true
  }
  // worktree 继承主仓库信任（R5），只需检查仓库本身。
  await ensureTrusted(input.repoPath)
  // 所有不改变状态的校验都已通过，此时才创建分支。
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
        // agent 自己的 worktree 可能已切到任务分支；集成目录必须仍在主工作分支上。
        requireBranch: s.cwd !== 'worktree'
      })
    }
  }

  await deps.store.save(input)
  const projectDir = deps.paths.projectDir(input.slug)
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
      body: input.goal
    })
  }
  // subscribe 幂等；每次都补一次，覆盖"创建后订阅前中断"的情况。
  const architect = sessionNames['architect']
  if (architect) await board.subscribe(REQUIREMENT_DISCUSSION_ID, architect)

  await deps.sessionsFor(input).reconcile(setupResults)
}
