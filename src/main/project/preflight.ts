import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  appendIgnoreEntries,
  claudeMdTemplate,
  evaluatePreflight,
  missingIgnoreEntries,
  wantedIgnoreEntries,
  type PreflightFacts,
  type PreflightFixId,
  type PreflightInput,
  type PreflightItem
} from '../../shared/projectPreflight'
import { createBranch } from '../git/gitService'

const run = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  return (await run('git', args, { cwd })).stdout
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

/** worktree 根目录在仓库内时，返回相对仓库根的路径。 */
export function relativeInside(repoRoot: string, dir: string): string | undefined {
  const rel = path.relative(repoRoot, dir)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return undefined
  return rel.split(path.sep).join('/')
}

export interface PreflightDeps {
  /** 已存在项目里使用同一仓库路径的（排除自己） */
  usedBy: (repoPath: string) => Promise<Array<{ slug: string; name: string }>>
  /** claude CLI 是否可用 / 已登录（调用方可缓存） */
  claude: () => Promise<PreflightFacts['claude']>
  /** 只读检查仓库是否已被 Claude Code 信任，不信任时抛错（错误信息即修复提示）；不提供则不检查 */
  trust?: (repoRoot: string) => Promise<void>
}

/** 只读收集事实；任何一步失败都按"不满足"处理，不抛错。 */
export async function collectFacts(input: PreflightInput, deps: PreflightDeps): Promise<PreflightFacts> {
  const repoPath = input.repoPath
  const [claude, usedBy] = await Promise.all([deps.claude().catch((e: unknown) => ({ available: false, detail: e instanceof Error ? e.message : String(e) })), deps.usedBy(repoPath).catch(() => [])])
  const base: PreflightFacts = { pathExists: false, isRepo: false, hasCommits: false, dirtyCount: 0, branches: [], hasClaudeMd: false, usedBy, claude }
  if (!(await exists(repoPath))) return base
  base.pathExists = true
  let root: string
  try {
    root = (await git(repoPath, ['rev-parse', '--show-toplevel'])).trim()
  } catch {
    return base
  }
  base.isRepo = true
  const repoReal = await fs.realpath(root).catch(() => root)
  if (deps.trust) {
    base.trust = await deps.trust(root).then(
      () => ({ ok: true }),
      (e: unknown) => ({ ok: false, detail: e instanceof Error ? e.message : String(e) })
    )
  }
  try {
    await git(repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    base.hasCommits = true
  } catch {
    return { ...base, hasClaudeMd: await exists(path.join(root, 'CLAUDE.md')), gitignoreText: await fs.readFile(path.join(root, '.gitignore'), 'utf8').catch(() => undefined) }
  }
  const [status, branches, current] = await Promise.all([
    git(repoPath, ['status', '--porcelain']).catch(() => ''),
    git(repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).catch(() => ''),
    git(repoPath, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')
  ])
  base.dirtyCount = status.split('\n').filter((l) => l.trim() !== '').length
  base.branches = branches.split('\n').map((l) => l.trim()).filter(Boolean)
  if (current.trim()) base.currentBranch = current.trim()
  base.hasClaudeMd = await exists(path.join(root, 'CLAUDE.md'))
  base.gitignoreText = await fs.readFile(path.join(root, '.gitignore'), 'utf8').catch(() => undefined)
  const rel = relativeInside(repoReal, await fs.realpath(input.worktreeRoot).catch(() => path.resolve(input.worktreeRoot)))
  if (rel) base.worktreeRootInRepo = rel
  return base
}

export async function runPreflight(input: PreflightInput, deps: PreflightDeps): Promise<PreflightItem[]> {
  return evaluatePreflight(await collectFacts(input, deps), input)
}

export interface FixOptions {
  /** 创建分支的基线（缺省取预检建议的基线） */
  base?: string
  /** 项目名（CLAUDE.md 模板标题） */
  name: string
}

/**
 * 执行用户勾选的修复：只在预检仍判定"缺"时才改动（幂等），不提交、不推送；
 * 返回逐项结果（给界面显示）。分支基线 / 改动内容全部在这里重新计算，不信任界面传来的路径。
 */
export async function applyFixes(input: PreflightInput, fixes: PreflightFixId[], opts: FixOptions, deps: PreflightDeps): Promise<string[]> {
  const facts = await collectFacts(input, deps)
  if (!facts.isRepo) throw new Error('不是 git 仓库，无法补全')
  const root = (await git(input.repoPath, ['rev-parse', '--show-toplevel'])).trim()
  const done: string[] = []
  const base = opts.base?.trim() || (facts.currentBranch && facts.branches.includes(facts.currentBranch) ? facts.currentBranch : facts.branches[0])
  for (const id of new Set(fixes)) {
    if (id === 'createMainBranch' || id === 'createReleaseBranch') {
      const branch = id === 'createMainBranch' ? input.mainBranch : (input.releaseBranch?.trim() ?? '')
      if (!branch || facts.branches.includes(branch)) continue
      if (!base) throw new Error('没有可作为基线的分支，请先提交一次')
      await createBranch(input.repoPath, branch, base)
      done.push(`已从 ${base} 创建分支 ${branch}`)
    } else if (id === 'gitignore') {
      const missing = missingIgnoreEntries(facts.gitignoreText, wantedIgnoreEntries(facts.worktreeRootInRepo))
      if (missing.length === 0) continue
      await fs.writeFile(path.join(root, '.gitignore'), appendIgnoreEntries(facts.gitignoreText, missing), 'utf8')
      done.push(`已更新 .gitignore：${missing.join('、')}（未提交）`)
    } else {
      if (facts.hasClaudeMd) continue
      await fs.writeFile(path.join(root, 'CLAUDE.md'), claudeMdTemplate(opts.name), { encoding: 'utf8', flag: 'wx' })
      done.push('已生成 CLAUDE.md 最小模板（未提交，请补充内容后自行提交）')
    }
  }
  return done
}
