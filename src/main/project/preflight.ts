import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  appendIgnoreEntries,
  claudeMdTemplate,
  evaluatePreflight,
  COMPLETION_COMMIT_MESSAGE,
  INITIAL_COMMIT_MESSAGE,
  missingIgnoreEntries,
  wantedIgnoreEntries,
  type PreflightFacts,
  type PreflightFixId,
  type PreflightInput,
  type PreflightItem,
  type PreflightProviderProbe
} from '../../shared/projectPreflight'
import { createBranch } from '../git/gitService'

const run = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  return (await run('git', args, { cwd })).stdout
}

/** 提交失败的统一错误：git 没配置身份时给出修复提示（不吞 stderr）。 */
function commitError(what: string, e: unknown, hint: string): Error {
  const err = e as { stderr?: string; message?: string }
  const detail = (err.stderr ?? err.message ?? String(e)).trim()
  const identity = /tell me who you are|user\.(name|email)|empty ident/i.test(detail)
  return new Error(
    identity
      ? `${what}失败：git 没有配置提交身份。请先运行 git config --global user.name "你的名字" 与 git config --global user.email "你的邮箱"，然后再点一次修复（${hint}）`
      : `${what}失败：${detail}`,
    { cause: e }
  )
}

/** 空提交：git 没配置身份等原因失败时给出清楚的提示（不吞 stderr）。 */
async function commitEmpty(cwd: string): Promise<void> {
  try {
    await git(cwd, ['commit', '--allow-empty', '-m', INITIAL_COMMIT_MESSAGE])
  } catch (e) {
    throw commitError('初始提交', e, '仓库已初始化，会接着补上初始提交')
  }
}

/** 只提交指定文件（pathspec 限定，不带上工作区里其他改动或暂存），返回短 sha；失败时文件保留在工作区。 */
async function commitFiles(cwd: string, files: string[]): Promise<string> {
  try {
    await git(cwd, ['add', '--', ...files])
    await git(cwd, ['commit', '-m', COMPLETION_COMMIT_MESSAGE, '--', ...files])
  } catch (e) {
    throw commitError(`提交 ${files.join('、')}`, e, `文件已写入工作区，配置身份后可自行提交，或再点一次修复`)
  }
  return (await git(cwd, ['rev-parse', '--short', 'HEAD'])).trim()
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
  /** claude CLI 是否可用 / 各 modelProvider 的凭据是否有效（调用方可缓存） */
  claude: () => Promise<PreflightFacts['claude']>
  /** 只读检查仓库是否已被 Claude Code 信任，不信任时抛错（错误信息即修复提示）；不提供则不检查 */
  trust?: (repoRoot: string) => Promise<void>
}

export type { PreflightProviderProbe as ProviderProbe }

/** 凭据探测会发一次真实请求：同一 provider 的结果缓存 5 分钟，输入路径时反复预检不重复探测。 */
const PROBE_CACHE_MS = 5 * 60_000

/**
 * 按 modelProvider 逐个探测凭据（并发，保留顺序）。`probe` 抛错（如找不到 claude 可执行文件）原样抛出，
 * 由 collectFacts 记为"claude CLI 不可用"；返回 ok: false 才是该 provider 的凭据无效。
 */
export async function probeProviders(
  providers: string[],
  probe: (name: string) => Promise<{ ok: boolean; detail?: string }>,
  cache: Map<string, { at: number; value: PreflightProviderProbe }> = new Map(),
  now: () => number = Date.now
): Promise<PreflightProviderProbe[]> {
  return Promise.all(
    providers.map(async (name) => {
      const c = cache.get(name)
      if (c && now() - c.at < PROBE_CACHE_MS) return c.value
      const r = await probe(name)
      const value: PreflightProviderProbe = { name, ok: r.ok, ...(r.detail ? { detail: r.detail } : {}) }
      cache.set(name, { at: now(), value })
      return value
    })
  )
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
  if ((await fs.stat(path.join(root, '.git')).catch(() => undefined))?.isFile()) base.gitIsFile = true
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

/**
 * 建项目助手换仓库目录前的校验（TK-481）：与预检同一套事实与措辞，只看仓库本身（是 git 仓库而非 worktree、有提交），
 * level=error 的算「不通过」，warn（已被别的项目使用、工作区不干净等）只作提示。不探测 claude 凭据（不发网络请求）。
 * 是否被 Claude Code 信任不在这里拦（TK-490）：助手是只读会话，未信任的仓库照样可以读、写草案，只是不能创建，见 {@link checkSetupTrust}。
 */
export async function checkSetupRepo(repoPath: string, deps: Pick<PreflightDeps, 'usedBy' | 'trust'>): Promise<{ errors: string[]; warnings: string[] }> {
  const input: PreflightInput = { repoPath, mainBranch: 'main', worktreeRoot: path.join(repoPath, '..', '.flagship-probe') }
  const facts = await collectFacts(input, { ...deps, claude: async () => ({ available: true }) })
  const items = evaluatePreflight(facts, input).filter((i) => ['repo', 'commits', 'duplicate'].includes(i.id))
  const text = (i: PreflightItem): string => (i.detail ? `${i.title}：${i.detail}` : i.title)
  return { errors: items.filter((i) => i.level === 'error').map(text), warnings: items.filter((i) => i.level === 'warn').map(text) }
}

/**
 * 建项目助手的信任检查（TK-490）：复用预检里的 trust 项（同一套事实与措辞）。仓库不是 git 仓库 / 读不到时返回 undefined（交给仓库校验去报）。
 */
export async function checkSetupTrust(repoPath: string, deps: Pick<PreflightDeps, 'usedBy' | 'trust'>): Promise<{ trusted: boolean; detail?: string } | undefined> {
  const input: PreflightInput = { repoPath, mainBranch: 'main', worktreeRoot: path.join(repoPath, '..', '.flagship-probe') }
  const facts = await collectFacts(input, { ...deps, claude: async () => ({ available: true }) })
  const item = evaluatePreflight(facts, input).find((i) => i.id === 'trust')
  if (!item) return undefined
  return item.level === 'ok' ? { trusted: true } : { trusted: false, ...(item.detail ? { detail: item.detail } : {}) }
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
 * 执行用户勾选的修复：只在预检仍判定"缺"时才改动（幂等），不推送；
 * `.gitignore` / CLAUDE.md 写入后自动提交（只提交这两个文件，TK-403）。返回逐项结果（给界面显示）。
 * 分支基线 / 改动内容全部在这里重新计算，不信任界面传来的路径。
 * 本批含初始化仓库 / 初始提交时，做完后重新评估预检，把此时才出现的补全项（.gitignore、CLAUDE.md、分支）按默认勾选一并执行（最多一轮）。
 */
export async function applyFixes(input: PreflightInput, fixes: PreflightFixId[], opts: FixOptions, deps: PreflightDeps): Promise<string[]> {
  const wanted = new Set(fixes)
  let facts = await collectFacts(input, deps)
  const done: string[] = []
  let initialized = false
  // 初始化仓库 / 初始提交先于其余修复：做完重新收集事实，后面的修复基于新事实
  if (!facts.isRepo) {
    if (!facts.pathExists) throw new Error('路径不存在，无法补全')
    if (!wanted.has('initRepo')) throw new Error('不是 git 仓库，无法补全')
    const branch = input.mainBranch.trim() || 'main'
    await git(input.repoPath, ['init', '-b', branch])
    done.push(`已初始化 git 仓库（分支 ${branch}）`)
    await commitEmpty(input.repoPath)
    done.push(`已创建空的初始提交（${INITIAL_COMMIT_MESSAGE}），目录里原有的文件未提交`)
    facts = await collectFacts(input, deps)
    initialized = true
  } else if (!facts.hasCommits && (wanted.has('initialCommit') || wanted.has('initRepo'))) {
    // 空仓库（含上一次 initRepo 提交失败留下的半截状态）：补初始提交
    await commitEmpty(input.repoPath)
    done.push(`已创建空的初始提交（${INITIAL_COMMIT_MESSAGE}），目录里原有的文件未提交`)
    facts = await collectFacts(input, deps)
    initialized = true
  }
  if (!facts.isRepo) throw new Error('不是 git 仓库，无法补全')
  if (initialized) {
    // 初始化前拿不到 .gitignore / CLAUDE.md / 分支等事实：现在评估一次，新出现的可修复项（默认全部勾选）并入本批
    for (const item of evaluatePreflight(facts, input)) if (item.fix) wanted.add(item.fix.id)
  }
  const root = (await git(input.repoPath, ['rev-parse', '--show-toplevel'])).trim()
  const base = opts.base?.trim() || (facts.currentBranch && facts.branches.includes(facts.currentBranch) ? facts.currentBranch : facts.branches[0])

  // 先写文件并提交，再创建分支：从当前分支切出的主工作分支 / 发布分支也包含这次提交
  const written: Array<{ file: string; line: string }> = []
  const skippedCommit: string[] = []
  const write = async (file: string, line: string, content: string, flag: 'w' | 'wx'): Promise<void> => {
    // 文件原本就有未提交的改动（用户自己的）：照常追加内容，但不替用户提交
    const dirty = (await git(root, ['status', '--porcelain', '--', file]).catch(() => '')).trim() !== ''
    await fs.writeFile(path.join(root, file), content, { encoding: 'utf8', flag })
    if (dirty) skippedCommit.push(file)
    written.push({ file, line })
    if (dirty) done.push(`${line}（${file} 原本就有未提交的改动，未自动提交，请自行检查后提交）`)
  }
  if (wanted.has('gitignore')) {
    const missing = missingIgnoreEntries(facts.gitignoreText, wantedIgnoreEntries(facts.worktreeRootInRepo))
    if (missing.length > 0) await write('.gitignore', `已更新 .gitignore：${missing.join('、')}`, appendIgnoreEntries(facts.gitignoreText, missing), 'w')
  }
  if (wanted.has('claudeMd') && !facts.hasClaudeMd) await write('CLAUDE.md', '已生成 CLAUDE.md 最小模板（请补充内容）', claudeMdTemplate(opts.name), 'wx')
  const toCommit = written.map((w) => w.file).filter((f) => !skippedCommit.includes(f))
  if (toCommit.length > 0) {
    const sha = await commitFiles(root, toCommit)
    for (const w of written) if (toCommit.includes(w.file)) done.push(`${w.line}（已提交 ${sha}）`)
  }

  for (const id of ['createMainBranch', 'createReleaseBranch'] as const) {
    if (!wanted.has(id)) continue
    const branch = id === 'createMainBranch' ? input.mainBranch : (input.releaseBranch?.trim() ?? '')
    if (!branch || facts.branches.includes(branch)) continue
    if (!base) throw new Error('没有可作为基线的分支，请先提交一次')
    await createBranch(input.repoPath, branch, base)
    done.push(`已从 ${base} 创建分支 ${branch}`)
  }
  return done
}
