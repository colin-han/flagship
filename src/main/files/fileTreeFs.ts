import { access, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { DirEntry, DirListing, FileTreeStatus, GitChange, GitChangeKind } from '../../shared/fileRefs'
import { findNestedRepos } from '../git/gitStatus'
import { execBounded } from '../proc/boundedExec'
import { isInside, REPO_TREE_TIMEOUT_MS } from './projectFiles'
import { listSubRepos, subRepoOf } from './subRepos'

/**
 * 右栏「文件」页（TK-610）：目录内容直接读磁盘（一次只读一层，只不列 `.git`），git 只用来补充「被忽略」与未提交状态。
 * 路径一律相对主工作目录，真实路径越界的拒绝。这里对任何仓库都只读。
 */

/** 只读 git 命令；`check-ignore` 一个都没命中时退出码是 1，按空输出处理。 */
async function readGit(cwd: string, args: string[], input?: string): Promise<string> {
  try {
    return (await execBounded('git', args, { cwd, timeout: REPO_TREE_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, ...(input === undefined ? {} : { input }) })).stdout
  } catch (e) {
    if (args[0] === 'check-ignore' && (e as { code?: unknown }).code === 1) return ''
    throw e
  }
}

const isGitName = (name: string): boolean => name.toLowerCase() === '.git'
const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 每次 `ls-files` 最多带的路径数，避免命令行参数过长。 */
const LS_FILES_BATCH = 500

/**
 * `repo` 仓库里给定的路径（相对该仓库）哪些被忽略（已跟踪的文件不算）。
 * 两步：① `check-ignore --no-index` 只匹配规则，耗时不随索引大小增长（TK-611）；② 有命中时再用 `ls-files --cached`
 * 从命中里去掉已跟踪的。没有命中就不再启动第二次 git。
 */
export async function ignoredPaths(repoDir: string, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  const out = await readGit(repoDir, ['check-ignore', '-z', '--no-index', '--stdin'], paths.map((p) => `${p}\0`).join(''))
  const hits = out.split('\0').filter((p) => p !== '')
  if (hits.length === 0) return new Set()
  const tracked = new Set<string>()
  for (let i = 0; i < hits.length; i += LS_FILES_BATCH) {
    const listed = await readGit(repoDir, ['--literal-pathspecs', 'ls-files', '-z', '--cached', '--', ...hits.slice(i, i + LS_FILES_BATCH)])
    for (const p of listed.split('\0')) if (p !== '') tracked.add(p)
  }
  return new Set(hits.filter((p) => !tracked.has(p)))
}

/** 单个文件是否被它所在仓库忽略；判断失败按没忽略处理（主进程的绑定校验另有自己的检查）。 */
export async function isIgnoredFile(root: string, path: string): Promise<boolean> {
  const repo = await subRepoOf(root, path)
  const rel = repo === undefined ? path : path.slice(repo.length + 1)
  return ignoredPaths(repo === undefined ? root : join(root, repo), [rel]).then((s) => s.has(rel), () => false)
}

/** 校验目录参数并返回绝对路径；`viaLink` = 路径里经过了符号链接。 */
async function resolveDir(realRoot: string, dir: string): Promise<{ abs: string; viaLink: boolean }> {
  const seg = dir === '' ? [] : dir.split('/')
  if (dir.includes('\0') || seg.some((s) => s === '' || s === '.' || s === '..' || isGitName(s))) throw new Error(`目录不合法：${dir}`)
  const abs = join(realRoot, ...seg)
  const real = await realpath(abs)
  if (real !== realRoot && (!isInside(realRoot, real) || relative(realRoot, real).split(sep).some(isGitName))) throw new Error(`目录指向项目目录之外：${dir}`)
  return { abs, viaLink: real !== abs }
}

async function readEntry(realRoot: string, abs: string, name: string, type: { isDirectory(): boolean; isSymbolicLink(): boolean }): Promise<DirEntry> {
  const full = join(abs, name)
  const entry: DirEntry = { name, dir: type.isDirectory() }
  if (type.isSymbolicLink()) {
    const real = await realpath(full).catch(() => undefined)
    if (real === undefined) return { name, dir: false, link: 'broken' }
    if (!isInside(realRoot, real) || relative(realRoot, real).split(sep).some(isGitName)) return { name, dir: false, link: 'outside' }
    entry.dir = (await stat(real)).isDirectory()
    entry.link = entry.dir ? 'dir' : 'file'
  }
  if (entry.dir && (await exists(join(full, '.git')))) entry.repo = true
  return entry
}

async function listDir(root: string, realRoot: string, dir: string, nested: readonly string[]): Promise<DirListing> {
  try {
    const { abs, viaLink } = await resolveDir(realRoot, dir)
    const items = (await readdir(abs, { withFileTypes: true })).filter((d) => !isGitName(d.name))
    const entries = await Promise.all(items.map((d) => readEntry(realRoot, abs, d.name, d)))
    // 经符号链接到达的目录 git 不认（beyond a symbolic link），不判断忽略
    if (!viaLink) await markIgnored(root, dir, entries, nested).catch(() => undefined)
    return { dir, entries }
  } catch (e) {
    return { dir, error: errText(e) }
  }
}

/** 标出被忽略的条目。子仓库与只用来放子仓库的上级目录虽然常被主仓库忽略，但不算。 */
async function markIgnored(root: string, dir: string, entries: DirEntry[], nested: readonly string[]): Promise<void> {
  const owner = await subRepoOf(root, dir === '' ? '_' : `${dir}/_`)
  const inOwner = (name: string): string => {
    const full = dir === '' ? name : `${dir}/${name}`
    return owner === undefined ? full : full.slice(owner.length + 1)
  }
  const candidates = entries.filter((e) => {
    const full = dir === '' ? e.name : `${dir}/${e.name}`
    return !e.repo && !(e.dir && nested.some((r) => r.startsWith(`${full}/`)))
  })
  const ignored = await ignoredPaths(owner === undefined ? root : join(root, owner), candidates.map((e) => inOwner(e.name)))
  for (const e of candidates) if (ignored.has(inOwner(e.name))) e.ignored = true
}

/** 批量读若干个目录（各读一层）；某一个失败只影响它自己。 */
export async function listDirs(root: string, dirs: readonly string[]): Promise<DirListing[]> {
  const realRoot = await realpath(root)
  const nested = await findNestedRepos(realRoot)
  return Promise.all(dirs.map((d) => listDir(realRoot, realRoot, d, nested)))
}

const CONFLICTS = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

/** 解析 `git status --porcelain -z`；路径前面加上 `prefix`。嵌套仓库目录（结尾是 /）不算改动。 */
export function parseStatusZ(out: string, prefix = ''): GitChange[] {
  const parts = out.split('\0')
  const changes: GitChange[] = []
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i] as string
    if (item.length < 4) continue
    const xy = item.slice(0, 2)
    const path = item.slice(3)
    if (xy.includes('R') || xy.includes('C')) i++ // 下一段是原路径
    if (path.endsWith('/')) continue
    const kind: GitChangeKind = CONFLICTS.has(xy) ? 'C' : xy === '??' ? 'U' : xy.includes('D') ? 'D' : xy.includes('R') ? 'R' : xy.includes('A') || xy.includes('C') ? 'A' : 'M'
    changes.push({ path: `${prefix}${path}`, kind })
  }
  return changes
}

/** 主仓库和每个子仓库的未提交状态；各查各的，失败的记在 errors 里。 */
export async function treeStatus(root: string): Promise<FileTreeStatus> {
  const repos = await listSubRepos(root, readGit)
  const errors: FileTreeStatus['errors'] = []
  const changes = await Promise.all(
    ['', ...repos.map((r) => r.path)].map(async (repo) => {
      try {
        const dir = join(root, repo)
        // `.git` 损坏时 git 会向上找到外层仓库：要当作失败
        const top = (await readGit(dir, ['rev-parse', '--show-toplevel'])).trim()
        if (!isAbsolute(top) || (await realpath(top)) !== (await realpath(dir))) throw new Error('不是有效的 git 仓库')
        const out = await readGit(dir, ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all'])
        return parseStatusZ(out, repo === '' ? '' : `${repo}/`)
      } catch (e) {
        errors.push({ repo, error: errText(e) })
        return []
      }
    })
  )
  return { repos, changes: changes.flat(), errors }
}
