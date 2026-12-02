import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { recordExec } from '../execStats'
import type { ProjectConfig } from '../../shared/types'
import {
  archiveFileName,
  detachedRefName,
  restoredName,
  type ArchiveInfo,
  type ArchiveManifest,
  type ArchiveManifestWorktree,
  type ArchivePhase,
  type ArchivePreview,
  type ArchiveWorktreeInfo,
  type UnarchiveWorktreeResult
} from '../../shared/projectArchive'

/**
 * 项目归档：释放磁盘空间（D-69，docs/requirements/project-archive.md）。
 * - 归档：写清单 → 打包项目数据目录（tar.gz，先写 .partial，校验后改名）→ 删除各会话的 worktree（未提交改动直接丢弃）
 *   → 数据目录只留 project.json 与 archive.json。打包或校验失败时什么都不删。
 * - 恢复：解包、校验 → 放回数据（不覆盖 project.json）→ 按清单在原路径、原分支重建 worktree → 删 archive.json，压缩包改名 *.restored.tar.gz。
 * 主仓库目录、分支、提交与 ~/.claude/projects/ 会话记录一律不动；detached 且不在任何分支上的提交先建保护 ref。
 * 调用方负责：归档前关闭项目、标记 / 清除 archived、串行化同一项目的归档 / 恢复。
 */

const execFileAsync = promisify(execFile)

export const MANIFEST_FILE = 'manifest.json'
export const ARCHIVE_INFO_FILE = 'archive.json'
export const PROJECT_FILE = 'project.json'

async function git(cwd: string, args: string[]): Promise<string> {
  recordExec(`git:${args[0] ?? ''}`)
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 })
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
  /** 把 srcDir 的内容（不含 *.lock）打包为 gzip 压缩的 outFile */
  create(srcDir: string, outFile: string): Promise<void>
  /** 列出压缩包里的条目（路径，目录以 / 结尾） */
  list(file: string): Promise<string[]>
  extract(file: string, destDir: string): Promise<void>
}

export const systemTar: TarOps = {
  async create(srcDir, outFile) {
    recordExec('tar:create')
    await execFileAsync('tar', ['-czf', outFile, '--exclude', '*.lock', '-C', srcDir, '.'], { maxBuffer: 64 * 1024 * 1024 })
  },
  async list(file) {
    recordExec('tar:list')
    const { stdout } = await execFileAsync('tar', ['-tzf', file], { maxBuffer: 256 * 1024 * 1024 })
    return stdout.split(/\r?\n/).filter((l) => l !== '')
  },
  async extract(file, destDir) {
    recordExec('tar:extract')
    await execFileAsync('tar', ['-xzf', file, '-C', destDir], { maxBuffer: 64 * 1024 * 1024 })
  }
}

/** 目录大小（字节，`du -sk`）；不存在 / 失败返回 0。 */
export async function duBytes(dir: string): Promise<number> {
  try {
    recordExec('du')
    const { stdout } = await execFileAsync('du', ['-sk', dir], { maxBuffer: 1024 * 1024 })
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

/** 本项目会话的 worktree：worktree 类会话为 `<worktreeRoot>/<role>`，integration 类为 `<worktreeRoot>/integration`（同一目录合并）；repo 类会话用主仓库，不归档。 */
export function sessionWorktreeDirs(cfg: Pick<ProjectConfig, 'worktreeRoot' | 'sessions'>): Array<{ role: string; dir: string }> {
  const out: Array<{ role: string; dir: string }> = []
  const seen = new Set<string>()
  for (const s of cfg.sessions) {
    const dir = s.cwd === 'worktree' ? path.join(cfg.worktreeRoot, s.role) : s.cwd === 'integration' ? path.join(cfg.worktreeRoot, 'integration') : undefined
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    out.push({ role: s.role, dir })
  }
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
async function scanWorktrees(cfg: ProjectConfig): Promise<ScannedWorktree[]> {
  // 主仓库已不可用（被移走 / 删除）时没有可删的 worktree：照常归档数据
  const entries = await listWorktrees(cfg.repoPath).catch((e: unknown) => {
    console.warn(`[归档] 读取 ${cfg.repoPath} 的 worktree 列表失败，跳过 worktree：${errText(e)}`)
    return [] as WorktreeEntry[]
  })
  const mainDir = entries[0]?.dir
  const repoReal = await realpathOr(cfg.repoPath)
  const out: ScannedWorktree[] = []
  for (const { role, dir } of sessionWorktreeDirs(cfg)) {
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

/** 递归统计要打包的文件数（不含 *.lock 与清单本身；符号链接算一个条目）。 */
async function countFiles(dir: string, top = true): Promise<number> {
  let n = 0
  for (const d of await fs.readdir(dir, { withFileTypes: true })) {
    if (d.name.endsWith('.lock')) continue
    if (top && d.name === MANIFEST_FILE) continue
    if (d.isDirectory()) n += await countFiles(path.join(dir, d.name), false)
    else n += 1
  }
  return n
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
export async function previewArchive(cfg: ProjectConfig, ops: ArchiveOps): Promise<ArchivePreview> {
  const dirBytes = ops.dirBytes ?? duBytes
  const scanned = await scanWorktrees(cfg)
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
  return {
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

/** 生成清单（纯函数）。 */
export function buildManifest(
  cfg: Pick<ProjectConfig, 'slug' | 'repoPath' | 'mainBranch'>,
  worktrees: ArchiveManifestWorktree[],
  files: number,
  at: Date,
  appVersion: string
): ArchiveManifest {
  return { version: 1, slug: cfg.slug, archivedAt: at.toISOString(), appVersion, repoPath: cfg.repoPath, mainBranch: cfg.mainBranch, worktrees, files }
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
export async function archiveProjectData(cfg: ProjectConfig, ops: ArchiveOps): Promise<ArchiveDataResult> {
  const tar = ops.tar ?? systemTar
  const dirBytes = ops.dirBytes ?? duBytes
  const at = (ops.now ?? (() => new Date()))()
  const progress = ops.onProgress ?? (() => undefined)
  if (await exists(path.join(ops.projectDir, ARCHIVE_INFO_FILE))) throw new Error(`项目 ${cfg.slug} 已经归档`)

  progress('scanning')
  const scanned = (await scanWorktrees(cfg)).filter((w) => w.exists && w.head)
  const sizes = new Map<string, number>()
  for (const w of scanned) sizes.set(w.dir, await dirBytes(w.dir))
  const dataBytes = await dirBytes(ops.projectDir)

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
  const files = await countFiles(ops.projectDir)
  const manifest = buildManifest(cfg, worktrees, files, at, ops.appVersion)
  await fs.mkdir(ops.archiveDir, { recursive: true })
  const finalPath = path.join(ops.archiveDir, archiveFileName(cfg.slug, at))
  const partial = path.join(ops.archiveDir, `.${path.basename(finalPath)}.partial`)
  const rollback = async (): Promise<void> => {
    await fs.rm(partial, { force: true }).catch(() => undefined)
    await fs.rm(manifestPath, { force: true }).catch(() => undefined)
    for (const ref of createdRefs) await git(cfg.repoPath, ['update-ref', '-d', ref]).catch(() => undefined)
  }
  try {
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    progress('packing', finalPath)
    await tar.create(ops.projectDir, partial)
    progress('verifying')
    const listed = tarFiles(await tar.list(partial))
    if (!listed.hasManifest || listed.files !== files) throw new Error(`压缩包校验失败：应有 ${files} 个文件和清单，实际 ${listed.files} 个文件${listed.hasManifest ? '' : '、缺少清单'}`)
    if (await exists(finalPath)) throw new Error(`压缩包 ${finalPath} 已存在`)
    await fs.rename(partial, finalPath)
  } catch (e) {
    await rollback()
    throw new Error(`打包项目数据失败，未删除任何 worktree 或数据：${errText(e)}`, { cause: e })
  }

  // 从这里开始数据都已在压缩包里：删除失败只记录，不中断
  const remove = ops.removeWorktree ?? ((repo: string, dir: string) => git(repo, ['worktree', 'remove', '--force', '--force', dir]).then(() => undefined))
  const removed: string[] = []
  const failed: ArchiveInfo['failed'] = []
  for (const w of worktrees) {
    progress('removing-worktrees', w.path)
    try {
      await remove(cfg.repoPath, w.path)
      removed.push(w.path)
    } catch (e) {
      failed.push({ path: w.path, reason: errText(e) })
    }
  }

  progress('cleaning')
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
    discarded: worktrees.filter((w) => w.dirtyFiles > 0).map((w) => ({ label: w.label, files: w.dirtyFiles })),
    failed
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
    await tar.extract(info.archivePath, tmp)
    let manifest: ArchiveManifest
    try {
      manifest = JSON.parse(await fs.readFile(path.join(tmp, MANIFEST_FILE), 'utf8')) as ArchiveManifest
    } catch (e) {
      throw new Error(`压缩包里的清单 ${MANIFEST_FILE} 无法读取：${errText(e)}`, { cause: e })
    }
    if (manifest.version !== 1 || manifest.slug !== cfg.slug) throw new Error(`清单不匹配：version ${String(manifest.version)}、slug ${manifest.slug}（期望 ${cfg.slug}）`)
    const files = await countFiles(tmp)
    if (files !== manifest.files) throw new Error(`解包后的文件数 ${files} 与清单记录的 ${manifest.files} 不一致`)

    progress('restoring-data')
    for (const d of await fs.readdir(tmp)) {
      if (d === MANIFEST_FILE || d === PROJECT_FILE || d === ARCHIVE_INFO_FILE) continue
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
      if (r.status === 'created' && ops.setup) {
        progress('setup', w.path)
        const s = await ops.setup(w.role, w.path).catch((e: unknown) => ({ ok: false, error: errText(e) }))
        if (s && !s.ok) item.setupError = s.error ?? '失败'
      }
      if (r.status !== 'skipped' && w.detachedRef) await git(cfg.repoPath, ['update-ref', '-d', w.detachedRef]).catch(() => undefined)
      results.push(item)
    }

    await fs.rm(path.join(ops.projectDir, ARCHIVE_INFO_FILE), { force: true })
    const restoredArchivePath = restoredName(info.archivePath)
    await fs.rename(info.archivePath, restoredArchivePath)
    progress('done')
    return { restoredArchivePath, worktrees: results }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
  }
}
