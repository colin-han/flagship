import { createHash } from 'node:crypto'
import { unmountProjectSubRepos } from './subRepoMounts'
import { execBounded, gitTimeout } from '../proc/boundedExec'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { FULL_TEST_DIR_NAME, isMonitor, MERGE_DIR_NAME } from '../../shared/roles'
import { ownedMergeDir } from '../review/mergeDir'
import { ownedFullTestDir } from '../fullTest/fullTestDir'
import { ownedParentDirs } from '../review/parentDirs'
import { recordExec } from '../execStats'
import type { ProjectConfig } from '../../shared/types'
import type { ResolvedPlan } from './archivePlan'
import type { GitDeps } from './gitStatus'
import { scanNestedRisks } from './nestedRisk'
import { lostRisks, nestedRiskError, nestedRiskTitle, unconfirmedRisks, type NestedRisk } from '../../shared/nestedRisk'
import { closeTimeline, sealTimeline, TIMELINE_FILE, TIMELINE_MARKER } from '../store/timeline/timelineStore'
import {
  archiveFileName,
  detachedRefName,
  EXTRA_ROOT,
  SAVED_CHANGES_ROOT,
  extraArchivedPath,
  restoredName,
  savedChangesDir,
  type ArchiveExtra,
  type ArchiveInfo,
  type ArchiveManifest,
  type ArchiveManifestWorktree,
  type ArchivePhase,
  type ArchiveSavedChanges,
  type ArchivePreview,
  type ArchiveWorktreeInfo,
  type UnarchiveExtraResult,
  type UnarchiveWorktreeResult
} from '../../shared/projectArchive'

/**
 * 项目归档：释放磁盘空间（D-69，docs/requirements/project-archive.md）。
 * - 归档：把各 worktree 的未提交改动存进数据目录的 worktrees/<会话名>/（TK-521）→ 写清单 → 打包项目数据目录（tar.gz，先写 .partial，校验后改名）→ 删除各会话的 worktree
 *   → 数据目录只留 project.json 与 archive.json。打包或校验失败时什么都不删。
 * - 归档前沟通（§11）给了清单时：额外打包项复制到数据目录的 extra/ 下一起打包（清单 version 3 记原路径），校验通过后先删清理项、再删 worktree。
 * - 恢复：解包、校验 → 放回数据（不覆盖 project.json）→ 按清单在原路径、原分支重建 worktree 并放回未提交改动（失败则保留 patch，不让恢复失败）
 *   → 额外打包项放回原路径（已存在的文件不覆盖，失败只报告）→ 删 archive.json，压缩包改名 *.restored.tar.gz。
 * 主仓库目录、分支、提交与 ~/.claude/projects/ 会话记录一律不动；detached 且不在任何分支上的提交先建保护 ref。
 * 调用方负责：归档前关闭项目、标记 / 清除 archived、串行化同一项目的归档 / 恢复。
 */

/** 归档可能有几个 GB */
const TAR_TIMEOUT_MS = 30 * 60_000

export const MANIFEST_FILE = 'manifest.json'
export const ARCHIVE_INFO_FILE = 'archive.json'
export const PROJECT_FILE = 'project.json'
export { SAVED_CHANGES_ROOT } from '../../shared/projectArchive'
/** 恢复时没能放回的未提交改动保留在数据目录的这个目录下（`<会话名>/`） */
export const KEPT_CHANGES_DIR = 'restored-changes'
const CHANGES_PATCH = 'changes.patch'
const CHANGES_FILES = 'files'

async function git(cwd: string, args: string[]): Promise<string> {
  recordExec(`git:${args[0] ?? ''}`)
  const { stdout } = await execBounded('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout: gitTimeout(args) })
  return stdout
}

function errText(e: unknown): string {
  if (e && typeof e === 'object' && 'stderr' in e && typeof e.stderr === 'string' && e.stderr.trim()) return e.stderr.trim()
  return e instanceof Error ? e.message : String(e)
}

async function realpathOr(p: string): Promise<string> {
  try {
    return await fs.realpath(p)
  } catch {
    return path.resolve(p)
  }
}

const exists = (p: string): Promise<boolean> =>
  fs.lstat(p).then(
    () => true,
    () => false
  )

/** 打包 / 列出 / 解包（系统 tar；macOS 为 bsdtar）。可注入以测试失败路径。 */
export interface TarOps {
  /** 把 srcDir 的内容（不含 Flagship 自己的锁文件与数据库附属文件，见 archiveEntries）打包为 gzip 压缩的 outFile */
  create(srcDir: string, outFile: string, skip?: ReadonlySet<string>): Promise<void>
  /** 列出压缩包里的条目（路径，目录以 / 结尾） */
  list(file: string): Promise<string[]>
  /** literal：压缩包里没有 macOS 元数据条目，`._*` 都是真实文件（archive.json 的 literal） */
  extract(file: string, destDir: string, opts?: { literal?: boolean }): Promise<void>
}

/** macOS 的 bsdtar 默认把 `._*` 当作元数据条目，同名的真实文件会被静默丢掉 */
const MAC = process.platform === 'darwin'
const LITERAL_CREATE = MAC ? ['--no-mac-metadata'] : []
const LITERAL_READ = MAC ? ['--options', 'tar:!mac-ext'] : []

export const systemTar: TarOps = {
  async create(srcDir, outFile, skip) {
    recordExec('tar:create')
    // 按文件清单打包：`--exclude` 的模式对所有层级生效，会连用户内容里的同名文件一起丢掉（TK-675）
    const list = `${outFile}.list`
    await fs.writeFile(list, (await archiveEntries(srcDir, skip)).entries.map((e) => `${e}\0`).join(''))
    try {
      await execBounded('tar', [...LITERAL_CREATE, '-czf', outFile, '-C', srcDir, '--no-recursion', '--null', '-T', list], { maxBuffer: 64 * 1024 * 1024, timeout: TAR_TIMEOUT_MS })
    } finally {
      await fs.rm(list, { force: true })
    }
  },
  async list(file) {
    recordExec('tar:list')
    const { stdout } = await execBounded('tar', [...LITERAL_READ, '-tzf', file], { maxBuffer: 256 * 1024 * 1024, timeout: TAR_TIMEOUT_MS })
    return stdout.split(/\r?\n/).filter((l) => l !== '')
  },
  async extract(file, destDir, opts) {
    recordExec('tar:extract')
    await execBounded('tar', [...(opts?.literal ? LITERAL_READ : []), '-xzf', file, '-C', destDir], { maxBuffer: 64 * 1024 * 1024, timeout: TAR_TIMEOUT_MS })
  }
}

/** 目录大小（字节，`du -sk`）；不存在 / 失败返回 0。 */
export async function duBytes(dir: string): Promise<number> {
  try {
    recordExec('du')
    const { stdout } = await execBounded('du', ['-sk', dir], { maxBuffer: 1024 * 1024 })
    const kb = Number(stdout.trim().split(/\s+/)[0])
    return Number.isFinite(kb) ? kb * 1024 : 0
  } catch {
    return 0
  }
}

/** 目标卷剩余空间（字节）：取 dir 或其最近的已存在祖先目录所在卷。 */
export async function volumeFreeBytes(dir: string): Promise<number> {
  let p = path.resolve(dir)
  while (!(await exists(p))) {
    const up = path.dirname(p)
    if (up === p) break
    p = up
  }
  const s = await fs.statfs(p)
  return Number(s.bavail) * Number(s.bsize)
}

export interface ArchiveOps {
  /** 项目数据目录 `<数据目录>/projects/<slug>/` */
  projectDir: string
  /** 压缩包目录（设置 archiveDir，空 = `<数据目录>/archives/`） */
  archiveDir: string
  appVersion: string
  sessionName(role: string): string
  label(role: string): string
  now?: () => Date
  onProgress?: (phase: ArchivePhase, item?: string) => void
  tar?: TarOps
  dirBytes?: (dir: string) => Promise<number>
  freeBytes?: (dir: string) => Promise<number>
  /** 删除 worktree（缺省 `git worktree remove --force --force`）；测试注入失败 */
  removeWorktree?: (repoPath: string, dir: string) => Promise<void>
  /** 子仓库检查用的 git（缺省真实 git） */
  gitDeps?: GitDeps
  /** 用户确认「不要了」的子仓库风险标识（TK-665） */
  discard?: readonly string[]
}

interface WorktreeEntry {
  dir: string
  head?: string
  branch?: string
}

async function listWorktrees(repoPath: string): Promise<WorktreeEntry[]> {
  const out = await git(repoPath, ['worktree', 'list', '--porcelain'])
  const entries: WorktreeEntry[] = []
  for (const block of out.split(/\r?\n\r?\n/)) {
    const e: Partial<WorktreeEntry> = {}
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) e.dir = line.slice('worktree '.length)
      else if (line.startsWith('HEAD ')) e.head = line.slice('HEAD '.length)
      else if (line.startsWith('branch refs/heads/')) e.branch = line.slice('branch refs/heads/'.length)
    }
    if (e.dir) entries.push({ ...e, dir: await realpathOr(e.dir) } as WorktreeEntry)
  }
  return entries
}

/** 本项目会话的 worktree：worktree 类会话为 `<worktreeRoot>/<role>`，integration 类为 `<worktreeRoot>/integration`（同一目录合并）；repo 类会话用主仓库，不归档。另加 app 建的合并目录、全量测试目录和父任务目录。 */
export function sessionWorktreeDirs(cfg: Pick<ProjectConfig, 'worktreeRoot' | 'sessions'>, projectDir: string): Array<{ role: string; dir: string }> {
  const out: Array<{ role: string; dir: string }> = []
  const seen = new Set<string>()
  for (const s of cfg.sessions) {
    const dir = s.cwd === 'worktree' ? path.join(cfg.worktreeRoot, s.role) : s.cwd === 'integration' ? path.join(cfg.worktreeRoot, 'integration') : undefined
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    out.push({ role: s.role, dir })
  }
  const merge = ownedMergeDir(projectDir, cfg)
  if (merge !== undefined) out.push({ role: MERGE_DIR_NAME, dir: merge })
  const full = ownedFullTestDir(projectDir, cfg)
  if (full !== undefined) out.push({ role: FULL_TEST_DIR_NAME, dir: full })
  out.push(...ownedParentDirs(projectDir, cfg))
  return out
}

interface ScannedWorktree {
  role: string
  dir: string
  exists: boolean
  branch?: string
  head?: string
  dirtyFiles: number
}

/** 逐个检查会话的 worktree：必须是该仓库登记的非主 worktree 才算存在（主仓库目录绝不纳入）。 */
async function scanWorktrees(cfg: ProjectConfig, projectDir: string): Promise<ScannedWorktree[]> {
  // 主仓库已不可用（被移走 / 删除）时没有可删的 worktree：照常归档数据
  const entries = await listWorktrees(cfg.repoPath).catch((e: unknown) => {
    console.warn(`[归档] 读取 ${cfg.repoPath} 的 worktree 列表失败，跳过 worktree：${errText(e)}`)
    return [] as WorktreeEntry[]
  })
  const mainDir = entries[0]?.dir
  const repoReal = await realpathOr(cfg.repoPath)
  const out: ScannedWorktree[] = []
  // 改到主工作目录的 Monitor 可能还留着有改动的原 worktree（TK-660）：还在的一起归档
  const leftover: Array<{ role: string; dir: string }> = []
  for (const s of cfg.sessions.filter((x) => isMonitor(x) && x.cwd !== 'worktree')) {
    const dir = path.join(cfg.worktreeRoot, s.role)
    if (await exists(dir)) leftover.push({ role: s.role, dir })
  }
  for (const { role, dir } of [...sessionWorktreeDirs(cfg, projectDir), ...leftover]) {
    const real = (await exists(dir)) ? await realpathOr(dir) : undefined
    const entry = real && real !== mainDir && real !== repoReal ? entries.find((e) => e.dir === real) : undefined
    if (!entry) {
      out.push({ role, dir, exists: false, dirtyFiles: 0 })
      continue
    }
    let dirtyFiles: number
    try {
      const st = (await git(entry.dir, ['status', '--porcelain'])).trim()
      dirtyFiles = st === '' ? 0 : st.split(/\r?\n/).length
    } catch {
      dirtyFiles = 0
    }
    out.push({ role, dir, exists: true, ...(entry.branch ? { branch: entry.branch } : {}), ...(entry.head ? { head: entry.head } : {}), dirtyFiles })
  }
  return out
}

/** 要删除的 worktree 里子仓库会丢的内容 */
export async function archiveRisks(cfg: ProjectConfig, projectDir: string, gitDeps?: GitDeps, packed: readonly string[] = [], removals: readonly string[] = []): Promise<NestedRisk[]> {
  const dirs = (await scanWorktrees(cfg, projectDir)).filter((w) => w.exists).map((w) => w.dir)
  return scanNestedRisks(cfg.repoPath, dirs, { packed, removals, dataDir: projectDir, ...(gitDeps ? { deps: gitDeps } : {}) })
}

/** 时间线数据库的附属文件：归档前内容已并入主文件 */
const SQLITE_SIDE_FILES: readonly string[] = [`${TIMELINE_FILE}-wal`, `${TIMELINE_FILE}-shm`]

const timelineWritten = async (dir: string): Promise<boolean> => {
  const st = await fs.stat(path.join(dir, `${TIMELINE_FILE}-wal`)).catch(() => undefined)
  return st !== undefined && st.size > 0
}

/** 放用户内容的顶层目录：里面的东西一律原样打包 */
const VERBATIM_DIRS: readonly string[] = [EXTRA_ROOT, SAVED_CHANGES_ROOT, KEPT_CHANGES_DIR, 'attachments', 'monitors']

/**
 * 数据目录里要打包的条目（`./` 开头）与其中的文件数（不含清单本身；符号链接算一个文件）。打包与校验用同一份规则。
 * 只跳过 Flagship 自己的：锁（`*.lock`，可能是目录）和顶层的消息数据库附属文件。
 */
async function archiveEntries(root: string, skip: ReadonlySet<string> = new Set()): Promise<{ entries: string[]; files: number }> {
  const entries = ['.']
  let files = 0
  // skip 里是确认「不要了」的套接字、管道（真实路径，与风险检查一致）：打包与计数都不算（TK-682）
  const realRoot = await fs.realpath(root)
  const walk = async (rel: string, verbatim: boolean): Promise<void> => {
    for (const d of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
      const top = rel === ''
      const inUserDir = verbatim || (top && VERBATIM_DIRS.includes(d.name))
      if (!inUserDir && d.name.endsWith('.lock')) continue
      if (top && SQLITE_SIDE_FILES.includes(d.name)) continue
      if (skip.has(path.join(realRoot, rel, d.name))) continue
      const child = top ? d.name : `${rel}/${d.name}`
      entries.push(`./${child}`)
      if (d.isDirectory()) await walk(child, inUserDir)
      else if (!(top && d.name === MANIFEST_FILE)) files += 1
    }
  }
  await walk('', false)
  return { entries, files }
}

const countFiles = async (dir: string, skip?: ReadonlySet<string>): Promise<number> => (await archiveEntries(dir, skip)).files

/** 目录树（或单个文件）里的一项：绝对路径与指纹行（路径、权限、大小、修改时间、链接目标） */
interface TreeEntry {
  abs: string
  line: string
}

async function treeEntries(root: string): Promise<TreeEntry[]> {
  const entries: TreeEntry[] = []
  const walk = async (p: string): Promise<void> => {
    const st = await fs.lstat(p).catch(() => undefined)
    if (!st) return
    const rel = path.relative(root, p)
    if (st.isDirectory()) {
      entries.push({ abs: p, line: `${rel}/ ${st.mode}` })
      for (const name of (await fs.readdir(p)).sort()) await walk(path.join(p, name))
    } else entries.push({ abs: p, line: `${rel} ${st.mode} ${st.size} ${st.mtimeMs} ${st.isSymbolicLink() ? await fs.readlink(p) : ''}` })
  }
  await walk(root)
  return entries
}

/** 指纹：去掉 gone 里（本次归档已经删掉）的项；它们的删除是归档自己做的，不算「又变了」（TK-676） */
function signatureOf(entries: readonly TreeEntry[], gone: readonly string[]): string {
  const kept = entries.filter((e) => !gone.some((g) => e.abs === g || e.abs.startsWith(`${g}${path.sep}`)))
  return createHash('sha256').update(kept.map((e) => e.line).join('\n')).digest('hex')
}

/** 压缩包条目里的文件数（目录条目以 / 结尾，`./` 前缀去掉）；清单单独返回。 */
function tarFiles(entries: readonly string[]): { files: number; hasManifest: boolean } {
  let files = 0
  let hasManifest = false
  for (const raw of entries) {
    if (raw.endsWith('/')) continue
    const name = raw.replace(/^\.\//, '')
    if (name === '' || name === '.') continue
    if (name === MANIFEST_FILE) hasManifest = true
    else files += 1
  }
  return { files, hasManifest }
}

/** 预检（只读）：worktree 列表、未提交改动、大小、压缩包路径与目标卷剩余空间；空间不足时抛错。 */
export async function previewArchive(cfg: ProjectConfig, ops: ArchiveOps, packed: readonly string[] = [], removals: readonly string[] = []): Promise<ArchivePreview> {
  const dirBytes = ops.dirBytes ?? duBytes
  const scanned = await scanWorktrees(cfg, ops.projectDir)
  const worktrees: ArchiveWorktreeInfo[] = await Promise.all(
    scanned.map(async (w) => ({
      role: w.role,
      session: ops.sessionName(w.role),
      label: ops.label(w.role),
      path: w.dir,
      exists: w.exists,
      ...(w.branch ? { branch: w.branch } : {}),
      ...(w.head ? { head: w.head } : {}),
      dirtyFiles: w.dirtyFiles,
      bytes: w.exists ? await dirBytes(w.dir) : 0
    }))
  )
  const dataBytes = await dirBytes(ops.projectDir)
  const estimatedArchiveBytes = dataBytes
  const wtBytes = worktrees.reduce((s, w) => s + w.bytes, 0)
  const archivePath = path.join(ops.archiveDir, archiveFileName(cfg.slug, (ops.now ?? (() => new Date()))()))
  const freeBytes = await (ops.freeBytes ?? volumeFreeBytes)(ops.archiveDir)
  if (freeBytes < estimatedArchiveBytes) throw new Error(`压缩包目录 ${ops.archiveDir} 所在卷剩余空间不足：需要约 ${estimatedArchiveBytes} 字节，剩余 ${freeBytes} 字节`)
  const risks = lostRisks(await scanNestedRisks(cfg.repoPath, scanned.filter((w) => w.exists).map((w) => w.dir), { packed, removals, dataDir: ops.projectDir, ...(ops.gitDeps ? { deps: ops.gitDeps } : {}) }))
  return {
    ...(risks.length > 0 ? { risks } : {}),
    slug: cfg.slug,
    name: cfg.name,
    worktrees,
    dataBytes,
    estimatedArchiveBytes,
    estimatedFreedBytes: Math.max(0, wtBytes + dataBytes - estimatedArchiveBytes),
    archivePath,
    freeBytes
  }
}

/**
 * 把一个 worktree 的未提交改动存进 `<projectDir>/worktrees/<会话名>/`（TK-521）：
 * 已跟踪文件的改动（含暂存的）存成 `git diff --binary HEAD`；未跟踪且未被 .gitignore 忽略的文件按原相对路径原样复制；被忽略的文件不保存。
 */
async function saveWorktreeChanges(wtDir: string, session: string, projectDir: string, skip: ReadonlySet<string>): Promise<ArchiveSavedChanges | undefined> {
  const rel = savedChangesDir(session)
  const out = path.join(projectDir, rel)
  const saved: ArchiveSavedChanges = { files: [] }
  const patch = await git(wtDir, ['diff', '--binary', 'HEAD'])
  if (patch.trim() !== '') {
    await fs.mkdir(out, { recursive: true })
    await fs.writeFile(path.join(out, CHANGES_PATCH), patch)
    saved.patch = `${rel}/${CHANGES_PATCH}`
  }
  const untracked = (await git(wtDir, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter((f) => f !== '')
  for (const f of untracked) {
    const src = path.join(wtDir, f)
    if (skip.has(src) || !(await exists(src))) continue
    const dest = path.join(out, CHANGES_FILES, f)
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.cp(src, dest, { recursive: true, verbatimSymlinks: true })
    saved.files.push(f)
  }
  if (saved.files.length > 0) saved.filesDir = `${rel}/${CHANGES_FILES}`
  return saved.patch || saved.files.length > 0 ? saved : undefined
}

/** 生成清单（纯函数）。version 3（§11）：多了额外打包项与清理项。 */
export function buildManifest(
  cfg: Pick<ProjectConfig, 'slug' | 'repoPath' | 'mainBranch'>,
  worktrees: ArchiveManifestWorktree[],
  files: number,
  at: Date,
  appVersion: string,
  plan: { extras: ArchiveExtra[]; cleanup: Array<{ path: string; reason: string }> } = { extras: [], cleanup: [] }
): ArchiveManifest {
  return { version: 3, slug: cfg.slug, archivedAt: at.toISOString(), appVersion, repoPath: cfg.repoPath, mainBranch: cfg.mainBranch, worktrees, files, extras: plan.extras, cleanup: plan.cleanup }
}

/** 把额外打包项复制进数据目录的 extra/ 下（随数据一起打包）。 */
async function collectExtras(plan: ResolvedPlan | undefined, projectDir: string, progress: (phase: ArchivePhase, item?: string) => void, signatures: Map<string, TreeEntry[]>, skip: ReadonlySet<string>): Promise<ArchiveExtra[]> {
  const extras: ArchiveExtra[] = []
  if (!plan || plan.include.length === 0) return extras
  progress('collecting-extras')
  for (const [i, it] of plan.include.entries()) {
    progress('collecting-extras', it.path)
    const archived = extraArchivedPath(i, it.path)
    const dest = path.join(projectDir, archived)
    await fs.mkdir(path.dirname(dest), { recursive: true })
    signatures.set(it.path, await treeEntries(it.path))
    // 用户确认「不要了」的套接字、管道跳过（TK-676）；cp 遇到它们会失败
    await fs.cp(it.path, dest, { recursive: true, verbatimSymlinks: true, filter: (src) => !skip.has(src) })
    extras.push({ path: it.path, archived, kind: it.kind, reason: it.reason })
  }
  return extras
}

export interface ArchiveDataResult {
  manifest: ArchiveManifest
  info: ArchiveInfo
  removed: string[]
}

/**
 * 归档（调用方须已关闭项目）。打包或校验失败：删除 partial 与清单、撤销本次建的保护 ref，worktree 与数据都不动，抛错。
 * 个别 worktree 删除失败：继续删其余的，失败项记入 archive.json 的 failed。
 */
export async function archiveProjectData(cfg: ProjectConfig, ops: ArchiveOps, plan?: ResolvedPlan): Promise<ArchiveDataResult> {
  const tar = ops.tar ?? systemTar
  const dirBytes = ops.dirBytes ?? duBytes
  const at = (ops.now ?? (() => new Date()))()
  const progress = ops.onProgress ?? (() => undefined)
  if (await exists(path.join(ops.projectDir, ARCHIVE_INFO_FILE))) throw new Error(`项目 ${cfg.slug} 已经归档`)

  progress('scanning')
  const scanned = (await scanWorktrees(cfg, ops.projectDir)).filter((w) => w.exists && w.head)
  const sizes = new Map<string, number>()
  for (const w of scanned) sizes.set(w.dir, await dirBytes(w.dir))
  const dataBytes = await dirBytes(ops.projectDir)

  // 子仓库里有没确认过的内容：什么都不动（TK-665）
  const doomed = scanned.map((w) => w.dir)
  // 清理项也会删：不论在 worktree 还是主仓库目录里，里面的子仓库一样检查（TK-675）
  const removals = (plan?.cleanup ?? []).map((c) => c.path)
  const scanOpts = { doomed, removals, packed: (plan?.include ?? []).map((i) => i.path), dataDir: ops.projectDir, ...(ops.gitDeps ? { deps: ops.gitDeps } : {}) }
  const found = await scanNestedRisks(cfg.repoPath, doomed, scanOpts)
  const unconfirmed = unconfirmedRisks(found, ops.discard)
  if (unconfirmed.length > 0) throw new Error(nestedRiskError(unconfirmed))
  const risks = lostRisks(found)
  // 复查按「开始时见过的内容」比对：已打包的项在打包期间又改了，也算变了
  const seen = new Set(found.map((r) => r.id))
  // 打包清单里各额外项复制时的内容（复查用）
  const signatures = new Map<string, TreeEntry[]>()
  // 用户确认「不要了」的套接字、管道：复制时跳过（TK-676）
  const skipped = new Set(found.filter((r) => r.kind === 'special' && (ops.discard ?? []).includes(r.id)).map((r) => r.details[0] ?? ''))
  // 本次归档已经删掉的路径（清理项、worktree）：之后的复查不把它们的消失当作「又变了」
  const gone: string[] = []
  const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`)
  const assertUnchanged = async (dirs: readonly string[], cleanups: readonly string[]): Promise<void> => {
    const changed = (await scanNestedRisks(cfg.repoPath, dirs, { ...scanOpts, removals: cleanups })).filter((r) => !seen.has(r.id))
    if (changed.length > 0) throw new Error(`子仓库内容在归档期间变了，未删除：${changed.map(nestedRiskTitle).join('、')}`)
    // 打包清单里、接下来要删的内容：复制之后改过的不在压缩包里
    for (const [src, copied] of signatures) {
      if ([...dirs, ...cleanups].some((d) => overlaps(src, d)) && signatureOf(await treeEntries(src), gone) !== signatureOf(copied, gone)) throw new Error(`打包清单里的内容在复制之后又变了，未删除：${src}`)
    }
  }
  const discardedNested = risks.map(({ worktree, repo, kind, count, details }) => ({ worktree, repo, kind, count, details }))

  // detached HEAD 且提交不在任何分支上：建保护 ref，避免删除 worktree 后提交被 gc
  const createdRefs: string[] = []
  const worktrees: ArchiveManifestWorktree[] = []
  for (const w of scanned) {
    const session = ops.sessionName(w.role)
    let detachedRef: string | null = null
    if (!w.branch) {
      const onBranch = (await git(cfg.repoPath, ['for-each-ref', '--contains', w.head as string, '--format=%(refname)', 'refs/heads/'])).trim()
      if (onBranch === '') {
        detachedRef = detachedRefName(cfg.slug, session)
        await git(cfg.repoPath, ['update-ref', detachedRef, w.head as string])
        createdRefs.push(detachedRef)
      }
    }
    worktrees.push({ role: w.role, session, label: ops.label(w.role), path: w.dir, branch: w.branch ?? null, head: w.head as string, detachedRef, dirtyFiles: w.dirtyFiles })
  }

  const manifestPath = path.join(ops.projectDir, MANIFEST_FILE)
  const savedRoot = path.join(ops.projectDir, SAVED_CHANGES_ROOT)
  const extraRoot = path.join(ops.projectDir, EXTRA_ROOT)
  await fs.mkdir(ops.archiveDir, { recursive: true })
  const finalPath = path.join(ops.archiveDir, archiveFileName(cfg.slug, at))
  const partial = path.join(ops.archiveDir, `.${path.basename(finalPath)}.partial`)
  const rollback = async (): Promise<void> => {
    await fs.rm(partial, { force: true }).catch(() => undefined)
    await fs.rm(manifestPath, { force: true }).catch(() => undefined)
    await fs.rm(savedRoot, { recursive: true, force: true }).catch(() => undefined)
    await fs.rm(extraRoot, { recursive: true, force: true }).catch(() => undefined)
    for (const ref of createdRefs) await git(cfg.repoPath, ['update-ref', '-d', ref]).catch(() => undefined)
  }
  let manifest: ArchiveManifest
  let files: number
  try {
    // 未提交的改动随包保存（TK-521）：保存失败按打包失败处理，worktree 一个都不删
    progress('saving-changes')
    for (const w of worktrees) {
      if (w.dirtyFiles === 0) continue
      progress('saving-changes', w.label)
      const sc = await saveWorktreeChanges(w.path, w.session, ops.projectDir, skipped)
      if (sc) w.savedChanges = sc
    }
    // 归档前沟通的额外打包项（§11）：复制失败同样按打包失败处理
    const extras = await collectExtras(plan, ops.projectDir, progress, signatures, skipped)
    files = await countFiles(ops.projectDir, skipped)
    manifest = buildManifest(cfg, worktrees, files, at, ops.appVersion, { extras, cleanup: (plan?.cleanup ?? []).map((c) => ({ path: c.path, reason: c.reason })) })
    if (discardedNested.length > 0) manifest.discardedNested = discardedNested
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    progress('packing', finalPath)
    // 消息数据库并成一个完整的文件再打包；打包期间别处读它会重新产生附属文件，那里没有新内容，不打包（TK-559）
    sealTimeline(ops.projectDir)
    await tar.create(ops.projectDir, partial, skipped)
    if (await timelineWritten(ops.projectDir)) throw new Error('打包期间有新消息写入，请重试')
    if ((await countFiles(ops.projectDir, skipped)) !== files) throw new Error('打包期间数据目录里的文件有增减，请重试')
    progress('verifying')
    const listed = tarFiles(await tar.list(partial))
    if (!listed.hasManifest || listed.files !== files) throw new Error(`压缩包校验失败：应有 ${files} 个文件和清单，实际 ${listed.files} 个文件${listed.hasManifest ? '' : '、缺少清单'}`)
    if (await exists(finalPath)) throw new Error(`压缩包 ${finalPath} 已存在`)
    // 删任何东西之前复查（清理项里可能含子仓库）：打包期间内容变了就整个停下
    await assertUnchanged(doomed, removals)
    await fs.rename(partial, finalPath)
  } catch (e) {
    await rollback()
    throw new Error(`打包项目数据失败，未删除任何 worktree 或数据：${errText(e)}`, { cause: e })
  }

  // 从这里开始数据都已在压缩包里：删除失败只记录，不中断
  // 清理项（§11，app 已按白名单校验过：被忽略的路径 / 已打包的会话记录）：worktree 外的先删，里面的跟着所在 worktree
  const failed: ArchiveInfo['failed'] = []
  const cleaned: string[] = []
  const clean = async (items: ReadonlyArray<{ path: string }>): Promise<void> => {
    for (const c of items) {
      progress('cleaning-extra', c.path)
      try {
        await fs.rm(c.path, { recursive: true, force: true })
        cleaned.push(c.path)
        gone.push(c.path)
      } catch (e) {
        failed.push({ path: c.path, reason: errText(e) })
      }
    }
  }
  const roots = await Promise.all(worktrees.map((w) => fs.realpath(w.path).catch(() => w.path)))
  const inside = (root: string, p: string): boolean => p.startsWith(`${root}${path.sep}`)
  const cleanup = plan?.cleanup ?? []
  await clean(cleanup.filter((c) => !roots.some((root) => inside(root, c.path))))
  const remove = ops.removeWorktree ?? ((repo: string, dir: string) => git(repo, ['worktree', 'remove', '--force', '--force', dir]).then(() => undefined))
  const removed: string[] = []
  for (const [i, w] of worktrees.entries()) {
    progress('removing-worktrees', w.path)
    try {
      // 删别的目录期间内容可能又变了：动它之前再看一遍
      const own = cleanup.filter((c) => inside(roots[i] as string, c.path))
      await assertUnchanged([w.path], own.map((c) => c.path))
      await clean(own)
      await remove(cfg.repoPath, w.path)
      removed.push(w.path)
      gone.push(roots[i] as string)
    } catch (e) {
      failed.push({ path: w.path, reason: errText(e) })
    }
  }

  progress('cleaning')
  // app 挂的子仓库：随 worktree 删掉的清登记，仓库目录里的卸掉；没删掉的 worktree 里的不动（TK-667）
  await unmountProjectSubRepos(ops.projectDir, worktrees.map((w) => w.path))
  closeTimeline(ops.projectDir)
  await fs.rm(path.join(ops.projectDir, TIMELINE_MARKER), { force: true })
  for (const d of await fs.readdir(ops.projectDir)) {
    if (d === PROJECT_FILE || d.endsWith('.lock')) continue
    await fs.rm(path.join(ops.projectDir, d), { recursive: true, force: true }).catch((e: unknown) => failed.push({ path: path.join(ops.projectDir, d), reason: errText(e) }))
  }
  const archiveBytes = (await fs.stat(finalPath)).size
  const freedBytes = Math.max(0, removed.reduce((s, p) => s + (sizes.get(p) ?? 0), 0) + dataBytes - archiveBytes)
  const info: ArchiveInfo = {
    archivePath: finalPath,
    archivedAt: manifest.archivedAt,
    freedBytes,
    worktreeCount: worktrees.length,
    discarded: [],
    saved: worktrees.filter((w) => w.savedChanges).map((w) => ({ label: w.label, files: w.dirtyFiles })),
    failed,
    ...((manifest.extras ?? []).length > 0 ? { extras: (manifest.extras ?? []).length } : {}),
    ...(cleaned.length > 0 ? { cleaned } : {}),
    ...(discardedNested.length > 0 ? { discardedNested } : {}),
    literal: true
  }
  await fs.writeFile(path.join(ops.projectDir, ARCHIVE_INFO_FILE), `${JSON.stringify(info, null, 2)}\n`)
  progress('done')
  return { manifest, info, removed }
}

/** 读 archive.json；没有（未归档或旧式只隐藏的归档）返回 undefined。 */
export async function readArchiveInfo(projectDir: string): Promise<ArchiveInfo | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(projectDir, ARCHIVE_INFO_FILE), 'utf8')) as ArchiveInfo
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

export interface RestoreOps {
  projectDir: string
  now?: () => Date
  onProgress?: (phase: ArchivePhase, item?: string) => void
  tar?: TarOps
  /** 对新建的 worktree 跑项目的 worktreeSetup 钩子；未配置返回 undefined */
  setup?: (role: string, dir: string) => Promise<{ ok: boolean; error?: string } | undefined>
}

export interface RestoreDataResult {
  restoredArchivePath: string
  worktrees: UnarchiveWorktreeResult[]
  extras?: UnarchiveExtraResult[]
}

/** 统计 src 下（递归）在 dest 里已存在的文件数（恢复额外项时不覆盖它们）。 */
async function countExisting(src: string, dest: string): Promise<number> {
  const st = await fs.lstat(src)
  if (!st.isDirectory()) return (await exists(dest)) ? 1 : 0
  let n = 0
  for (const d of await fs.readdir(src)) n += await countExisting(path.join(src, d), path.join(dest, d))
  return n
}

/** 把额外打包项放回原路径（§11）：已存在的文件不覆盖；失败只报告，不让恢复失败。 */
async function restoreExtras(tmp: string, extras: readonly ArchiveExtra[]): Promise<UnarchiveExtraResult[]> {
  const out: UnarchiveExtraResult[] = []
  for (const x of extras) {
    try {
      const src = path.resolve(tmp, x.archived)
      if (!src.startsWith(`${path.resolve(tmp, EXTRA_ROOT)}${path.sep}`)) throw new Error(`压缩包内路径越界：${x.archived}`)
      if (!path.isAbsolute(x.path)) throw new Error('原路径不是绝对路径')
      const skippedExisting = await countExisting(src, x.path)
      await fs.mkdir(path.dirname(x.path), { recursive: true })
      await fs.cp(src, x.path, { recursive: true, force: false, errorOnExist: false, verbatimSymlinks: true })
      out.push({ path: x.path, status: 'restored', ...(skippedExisting > 0 ? { skippedExisting } : {}) })
    } catch (e) {
      out.push({ path: x.path, status: 'failed', reason: errText(e) })
    }
  }
  return out
}

async function commitExists(repoPath: string, rev: string): Promise<boolean> {
  try {
    await git(repoPath, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])
    return true
  } catch {
    return false
  }
}

async function branchExists(repoPath: string, branch: string): Promise<boolean> {
  return commitExists(repoPath, `refs/heads/${branch}`)
}

/** 按清单重建一个 worktree：原路径、原分支（分支丢失从 HEAD 建同名分支）；detached 的用保护 ref 或 HEAD 检出。 */
async function restoreWorktree(repoPath: string, w: ArchiveManifestWorktree, registered: readonly WorktreeEntry[]): Promise<{ status: UnarchiveWorktreeResult['status']; reason?: string }> {
  if (await exists(w.path)) {
    const real = await realpathOr(w.path)
    if (registered.some((e) => e.dir === real)) return { status: 'reused' }
    return { status: 'skipped', reason: '原路径已被占用（不是该仓库的 worktree），未覆盖' }
  }
  await fs.mkdir(path.dirname(w.path), { recursive: true })
  let args: string[]
  if (w.branch) {
    if (await branchExists(repoPath, w.branch)) args = ['worktree', 'add', w.path, w.branch]
    else if (await commitExists(repoPath, w.head)) args = ['worktree', 'add', '-b', w.branch, w.path, w.head]
    else return { status: 'skipped', reason: `分支 ${w.branch} 与提交 ${w.head.slice(0, 8)} 都已不存在` }
  } else {
    const rev = w.detachedRef && (await commitExists(repoPath, w.detachedRef)) ? w.detachedRef : w.head
    if (!(await commitExists(repoPath, rev))) return { status: 'skipped', reason: `提交 ${w.head.slice(0, 8)} 已不存在` }
    args = ['worktree', 'add', '--detach', w.path, rev]
  }
  try {
    await git(repoPath, args)
    return { status: 'created' }
  } catch (e) {
    return { status: 'skipped', reason: `git worktree add 失败：${errText(e)}` }
  }
}

/** 把保存的未提交改动留在数据目录的 restored-changes/<会话名>/，供用户手动处理。 */
async function keepChanges(tmp: string, projectDir: string, w: ArchiveManifestWorktree): Promise<string> {
  const dest = path.join(projectDir, KEPT_CHANGES_DIR, path.basename(savedChangesDir(w.session)))
  await fs.rm(dest, { recursive: true, force: true })
  await fs.mkdir(path.dirname(dest), { recursive: true })
  await fs.cp(path.join(tmp, savedChangesDir(w.session)), dest, { recursive: true, verbatimSymlinks: true })
  return dest
}

/**
 * 放回未提交的改动（TK-521）：新建的 worktree 上先 `git apply` patch，再把未跟踪文件放回原位。
 * 任何一步失败都不让恢复失败：改动原样保留在 restored-changes/<会话名>/，结果里写明位置与原因。
 */
async function restoreChanges(tmp: string, projectDir: string, w: ArchiveManifestWorktree, status: UnarchiveWorktreeResult['status'], item: UnarchiveWorktreeResult): Promise<void> {
  const sc = w.savedChanges
  if (!sc) return
  const keep = async (reason: string): Promise<void> => {
    item.changes = 'kept'
    item.changesReason = reason
    try {
      item.keptAt = await keepChanges(tmp, projectDir, w)
    } catch (e) {
      item.changesReason = `${reason}；保留改动也失败：${errText(e)}`
    }
  }
  if (status !== 'created') {
    await keep(status === 'reused' ? 'worktree 目录已存在，未覆盖' : 'worktree 没有重建')
    return
  }
  try {
    if (sc.patch) await git(w.path, ['apply', '--whitespace=nowarn', path.join(tmp, sc.patch)])
  } catch (e) {
    await keep(`git apply 失败：${errText(e)}`)
    return
  }
  try {
    const root = path.resolve(w.path)
    for (const f of sc.files) {
      const dest = path.resolve(root, f)
      if (!dest.startsWith(`${root}${path.sep}`)) throw new Error(`文件路径越界：${f}`)
      if (await exists(dest)) throw new Error(`${f} 已存在，未覆盖`)
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.cp(path.join(tmp, sc.filesDir ?? '', f), dest, { recursive: true, verbatimSymlinks: true })
    }
    item.changes = 'applied'
  } catch (e) {
    await keep(`放回未跟踪文件失败：${errText(e)}（patch 已应用，未跟踪文件保留在该目录的 ${CHANGES_FILES}/ 下）`)
  }
}

/**
 * 恢复（调用方负责清除 archived 标记）：解包到临时目录并校验清单 → 放回数据（不覆盖 project.json）→ 按清单重建 worktree
 * → 对新建的跑 worktreeSetup → 删保护 ref、archive.json，压缩包改名为 *.restored.tar.gz。
 * 压缩包缺失或校验失败时抛错，数据目录不变。
 */
export async function restoreProjectData(cfg: ProjectConfig, ops: RestoreOps): Promise<RestoreDataResult> {
  const tar = ops.tar ?? systemTar
  const progress = ops.onProgress ?? (() => undefined)
  const info = await readArchiveInfo(ops.projectDir)
  if (!info) throw new Error(`项目 ${cfg.slug} 没有归档信息（archive.json），无法恢复`)
  if (!(await exists(info.archivePath))) throw new Error(`压缩包不存在：${info.archivePath}（请把它放回该路径后再恢复）`)

  progress('extracting', info.archivePath)
  const stamp = (ops.now ?? (() => new Date()))().getTime()
  const tmp = path.join(path.dirname(info.archivePath), `.restore-${cfg.slug}-${stamp}`)
  await fs.rm(tmp, { recursive: true, force: true })
  await fs.mkdir(tmp, { recursive: true })
  try {
    await tar.extract(info.archivePath, tmp, info.literal ? { literal: true } : {})
    let manifest: ArchiveManifest
    try {
      manifest = JSON.parse(await fs.readFile(path.join(tmp, MANIFEST_FILE), 'utf8')) as ArchiveManifest
    } catch (e) {
      throw new Error(`压缩包里的清单 ${MANIFEST_FILE} 无法读取：${errText(e)}`, { cause: e })
    }
    if ((manifest.version !== 1 && manifest.version !== 2 && manifest.version !== 3) || manifest.slug !== cfg.slug) throw new Error(`清单不匹配：version ${String(manifest.version)}、slug ${manifest.slug}（期望 ${cfg.slug}）`)
    const files = await countFiles(tmp)
    if (files !== manifest.files) throw new Error(`解包后的文件数 ${files} 与清单记录的 ${manifest.files} 不一致`)

    progress('restoring-data')
    for (const d of await fs.readdir(tmp)) {
      if (d === MANIFEST_FILE || d === PROJECT_FILE || d === ARCHIVE_INFO_FILE || d === SAVED_CHANGES_ROOT || d === EXTRA_ROOT) continue
      const dest = path.join(ops.projectDir, d)
      await fs.rm(dest, { recursive: true, force: true })
      await fs.cp(path.join(tmp, d), dest, { recursive: true, verbatimSymlinks: true })
    }

    progress('restoring-worktrees')
    let registered: WorktreeEntry[] = []
    if (manifest.worktrees.length > 0) {
      await git(cfg.repoPath, ['worktree', 'prune']).catch(() => undefined)
      registered = await listWorktrees(cfg.repoPath).catch(() => [])
    }
    const results: UnarchiveWorktreeResult[] = []
    for (const w of manifest.worktrees) {
      progress('restoring-worktrees', w.path)
      const r = await restoreWorktree(cfg.repoPath, w, registered)
      const item: UnarchiveWorktreeResult = { label: w.label, path: w.path, status: r.status, ...(r.reason ? { reason: r.reason } : {}) }
      if (w.savedChanges) await restoreChanges(tmp, ops.projectDir, w, r.status, item)
      if (r.status === 'created' && ops.setup) {
        progress('setup', w.path)
        const s = await ops.setup(w.role, w.path).catch((e: unknown) => ({ ok: false, error: errText(e) }))
        if (s && !s.ok) item.setupError = s.error ?? '失败'
      }
      if (r.status !== 'skipped' && w.detachedRef) await git(cfg.repoPath, ['update-ref', '-d', w.detachedRef]).catch(() => undefined)
      results.push(item)
    }

    // 额外打包项放回原路径（§11）：在 worktree 重建之后（有的项在 worktree 里）
    const extras = manifest.extras ?? []
    let extraResults: UnarchiveExtraResult[] | undefined
    if (extras.length > 0) {
      progress('restoring-extras')
      extraResults = await restoreExtras(tmp, extras)
    }

    await fs.rm(path.join(ops.projectDir, ARCHIVE_INFO_FILE), { force: true })
    const restoredArchivePath = restoredName(info.archivePath)
    await fs.rename(info.archivePath, restoredArchivePath)
    progress('done')
    return { restoredArchivePath, worktrees: results, ...(extraResults ? { extras: extraResults } : {}) }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
  }
}
