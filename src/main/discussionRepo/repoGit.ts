import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { kindOfFile } from '../../shared/artifacts'
import { invisibleCharsReason } from '../../shared/fileRefs'
import { normalizeRepoPath, repoBaseName, repoDirOf, topicMainForRepoPath, type RepoDocKind } from '../../shared/discussionRepo'
import type { ArtifactGitDeps } from '../artifacts/artifactGit'
import { normalizeTopicPath, TOPIC_FILE_MAX_BYTES, TOPIC_MAX_FILES, TOPIC_TOTAL_MAX_BYTES, type TopicFile } from '../store/discussionTopic'

/**
 * 讨论绑定的仓库文件（D-74）的 git 读取：版本以**主工作分支的提交**为准（`<主工作分支>:<路径>`），内容从集成目录（检出主工作分支的目录）读取。
 * - 单个文件：版本 = blob 哈希；
 * - 带资源的 html（主文件所在文件夹是专用文件夹：顶层只有这一个 md / html）：版本 = 文件夹内全部文件（路径 + blob）的哈希，前缀 `d:`。
 */

/** 文件夹里的一个资源文件 */
export interface FolderEntry {
  /** 相对文件夹的路径 */
  path: string
  blob: string
  size: number
}

export interface RepoFileState {
  /** 主工作分支上有没有这个文件 */
  exists: boolean
  /** 版本哈希；不存在为空串 */
  hash: string
  /** 带资源（专用文件夹）时：文件夹（相对仓库根）与其中全部文件（含主文件） */
  folder?: { dir: string; entries: FolderEntry[] }
}

const ok = (r: { code: number }): boolean => r.code === 0

/** 文件夹里算作文档资源的文件：不含以 `.` 开头的路径段、node_modules 与旧的 Artifact 讨论文件。 */
const isResource = (rel: string): boolean => !rel.split('/').some((p) => p.startsWith('.') || p === 'node_modules') && !rel.toLowerCase().endsWith('.discussion.json')

function folderHash(entries: readonly FolderEntry[]): string {
  const h = createHash('sha1')
  for (const e of [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) h.update(`${e.path}\0${e.blob}\n`)
  return `d:${h.digest('hex')}`
}

/**
 * 主文件所在文件夹是否「专用文件夹」并可整体作为主题：顶层只有这一个 md / html，没有符号链接 / 子模块，
 * 文件数量与大小在讨论主题的限制之内，资源路径都能放进 topic 目录。不满足返回 undefined（只能绑定单个文件）。
 */
async function dedicatedFolder(repo: string, branch: string, path: string, deps: ArtifactGitDeps): Promise<{ dir: string; entries: FolderEntry[] } | undefined> {
  const dir = repoDirOf(path)
  if (dir === '') return undefined
  const r = await deps.git(repo, ['ls-tree', '-r', '-l', '-z', `${branch}:${dir}`])
  if (!ok(r)) return undefined
  const entries: FolderEntry[] = []
  let total = 0
  for (const line of r.stdout.split('\0')) {
    if (line === '') continue
    const tab = line.indexOf('\t')
    const [mode, type, blob, size] = line.slice(0, tab).split(/\s+/)
    const rel = line.slice(tab + 1)
    if (!isResource(rel)) continue
    if (type !== 'blob' || mode === '120000' || blob === undefined) return undefined
    const bytes = Number(size)
    if (!Number.isFinite(bytes) || bytes > TOPIC_FILE_MAX_BYTES) return undefined
    total += bytes
    entries.push({ path: rel, blob, size: bytes })
  }
  const main = repoBaseName(path)
  const topDocs = entries.filter((e) => !e.path.includes('/') && kindOfFile(e.path) !== undefined)
  if (topDocs.length !== 1 || topDocs[0]?.path !== main) return undefined
  if (entries.length > TOPIC_MAX_FILES || total > TOPIC_TOTAL_MAX_BYTES) return undefined
  // 主文件在 topic 目录里改名为 index.html / index.slide.html：其余资源路径必须合法，且不与它重名
  const topicMain = topicMainForRepoPath(path)
  for (const e of entries) {
    if (e.path === main) continue
    try {
      if (normalizeTopicPath(e.path).toLowerCase() === topicMain) return undefined
    } catch {
      return undefined
    }
  }
  return { dir, entries }
}

/** 读取绑定文件在主工作分支上的版本。 */
export async function repoFileState(repo: string, branch: string, path: string, kind: RepoDocKind, deps: ArtifactGitDeps): Promise<RepoFileState> {
  const r = await deps.git(repo, ['rev-parse', '--verify', '-q', `${branch}:${path}`])
  const blob = r.stdout.trim()
  if (!ok(r) || blob === '') return { exists: false, hash: '' }
  const type = (await deps.git(repo, ['cat-file', '-t', blob])).stdout.trim()
  if (type !== 'blob') return { exists: false, hash: '' }
  if (kind === 'html') {
    const folder = await dedicatedFolder(repo, branch, path, deps)
    if (folder) return { exists: true, hash: folderHash(folder.entries), folder }
  }
  return { exists: true, hash: blob }
}

/** 最近一次修改这些路径的提交（主工作分支上，短提交号）；查不到返回 undefined。 */
export async function lastCommitOf(repo: string, branch: string, paths: readonly string[], deps: ArtifactGitDeps): Promise<string | undefined> {
  const r = await deps.git(repo, ['--literal-pathspecs', 'log', '-1', '--format=%h', branch, '--', ...paths])
  const sha = r.stdout.trim()
  return ok(r) && sha !== '' ? sha : undefined
}

/**
 * 集成目录现在能不能读 / 写这些路径：必须检出主工作分支、没有进行中的合并，且这些路径相对 HEAD 没有未提交的改动（含未跟踪文件）。
 * 可以返回 undefined，否则返回原因。
 */
export async function worktreeBlocked(repo: string, branch: string, paths: readonly string[], deps: ArtifactGitDeps): Promise<string | undefined> {
  const cur = (await deps.git(repo, ['branch', '--show-current'])).stdout.trim()
  if (cur !== branch) return `集成目录当前不在主工作分支 ${branch}（是 ${cur || '游离 HEAD'}）`
  const st = await deps.git(repo, ['--literal-pathspecs', 'status', '--porcelain', '--untracked-files=all', '--', ...paths])
  if (!ok(st)) return `读取集成目录状态失败：${st.stderr.trim()}`
  if (st.stdout.trim() !== '') return `集成目录里 ${paths.join('、')} 有未提交的改动：${st.stdout.trim().split('\n').slice(0, 3).join('；')}`
  return undefined
}

const insideRepo = (rel: string): boolean => rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)

/** 解析符号链接后路径仍必须在仓库内（已存在的最深一级祖先的真实路径在仓库真实路径之内）；通过返回 undefined。 */
export async function symlinkProblem(repo: string, path: string): Promise<string | undefined> {
  const root = await realpath(repo).catch(() => undefined)
  if (root === undefined) return `集成目录不可用：${repo}`
  let cur = join(repo, ...path.split('/'))
  for (;;) {
    const st = await lstat(cur).catch(() => undefined)
    if (st) break
    const parent = dirname(cur)
    if (parent === cur) return `无法定位路径 ${path}`
    cur = parent
  }
  const real = await realpath(cur).catch(() => undefined)
  if (real === undefined) return `路径 ${path} 无法解析（可能是失效的符号链接）`
  if (real !== root && !insideRepo(relative(root, real))) return `路径 ${path} 经符号链接指向了仓库之外`
  const st = await lstat(join(repo, ...path.split('/'))).catch(() => undefined)
  if (st?.isSymbolicLink()) return `路径 ${path} 是符号链接，不能绑定`
  if (st && !st.isFile()) return `路径 ${path} 不是普通文件`
  return undefined
}

/** 从集成目录读文件的原始字节（text 主题镜像用；调用前须确认 worktreeBlocked 通过）。 */
export async function readRepoBytes(repo: string, path: string): Promise<Buffer> {
  return readFile(join(repo, ...path.split('/')))
}

/**
 * 绑定一个已存在的文件前的内容检查（本机看板 D-7 / TK-36）：文件以主工作分支上的版本为准，内容从集成目录读——
 * 读不到集成目录里的这个文件时不检查（镜像时还会再检查一次）。
 * - 含不可见字符的文件（md / html 主文件 / 其余文本文件都算）不能绑定：它不能预览，也不能作为主题显示；
 * - sizeLimit：给了时大小取 blob 的字节数，超过直接拒绝、不读内容（文本文件的上限 1MB；md / html 没有这一条，行为不变）。
 * 返回不能绑定的原因（「文件超过 1MB…」/「文件含不可见字符…」），可以绑定返回 undefined。
 */
export async function textFileProblem(repo: string, branch: string, path: string, deps: ArtifactGitDeps, sizeLimit?: number): Promise<string | undefined> {
  if (sizeLimit !== undefined) {
    const blob = (await deps.git(repo, ['rev-parse', '--verify', '-q', `${branch}:${path}`])).stdout.trim()
    const size = Number((await deps.git(repo, ['cat-file', '-s', blob])).stdout.trim())
    if (size > sizeLimit) return `文件超过 ${sizeLimit / 1024 / 1024} MB（上限 ${sizeLimit / 1024 / 1024} MB）`
  }
  const data = await readFile(join(repo, ...path.split('/'))).catch(() => undefined)
  if (!data) return undefined
  const reason = invisibleCharsReason(data)
  return reason ? `文件含不可见字符（${reason}）` : undefined
}

/** 从集成目录读 md 文件全文（调用前须确认 worktreeBlocked 通过）。 */
export async function readRepoText(repo: string, path: string): Promise<string> {
  return readFile(join(repo, ...path.split('/')), 'utf8')
}

/**
 * 从集成目录读 html 文档，组织成 topic 目录的文件列表：主文件改名为 index.html / index.slide.html，专用文件夹里的资源保持相对路径。
 */
export async function readRepoHtml(repo: string, path: string, state: RepoFileState): Promise<TopicFile[]> {
  const main = repoBaseName(path)
  const topicMain = topicMainForRepoPath(path)
  if (!state.folder) return [{ path: topicMain, data: await readFile(join(repo, ...path.split('/'))) }]
  const out: TopicFile[] = []
  for (const e of state.folder.entries) {
    const abs = join(repo, ...state.folder.dir.split('/'), ...e.path.split('/'))
    const st = await lstat(abs)
    if (!st.isFile()) throw new Error(`${state.folder.dir}/${e.path} 不是普通文件`)
    out.push({ path: e.path === main ? topicMain : e.path, data: await readFile(abs) })
  }
  return out
}

/**
 * 主工作分支上被 git 跟踪、可以绑定讨论的文件（集成目录的索引，D-74 §4 / 本机看板 D-7）：md / html 文档与其余全部文本文件，
 * 图片和路径规则不合法的（以 . 开头的路径段、node_modules 之内……）滤掉。
 */
export async function listRepoDocs(repo: string, deps: ArtifactGitDeps): Promise<string[]> {
  const r = await deps.git(repo, ['ls-files', '-z'])
  if (!ok(r)) throw new Error(`git ls-files 失败：${r.stderr.trim()}`)
  return r.stdout
    .split('\0')
    .filter((p) => p !== '' && !('error' in normalizeRepoPath(p)))
    .sort()
}
