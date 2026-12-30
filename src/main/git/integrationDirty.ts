import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DIRTY_DETAIL_LIMIT, DIRTY_KIND_LABEL, QUARANTINE_KEEP, type DirtyItem, type DirtyKind, type IntegrationDirtyDetail, type QuarantineBatch, type QuarantineManifest } from '../../shared/integrationDirty'
import type { GitResult } from '../artifacts/artifactGit'

/**
 * 主工作目录不干净的明细与隔离区（TK-487 / D-102）。
 * 外部常驻进程可能以主工作目录为 cwd 写出相对路径的文件，Flagship 无法预防，这里给出明细并允许用户把**未跟踪**文件移到隔离区：
 * `<git common dir>/flagship-quarantine/<时间戳>/` 下按原相对路径存放，旁边写 manifest.json，可恢复；已跟踪文件的改动永不自动处理。
 */

export type GitFn = (cwd: string, args: readonly string[]) => Promise<GitResult>

export const QUARANTINE_DIR = 'flagship-quarantine'
const MANIFEST = 'manifest.json'

const kindOf = (xy: string): DirtyKind => {
  if (xy === '??') return 'untracked'
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'conflict'
  if (xy.includes('R') || xy.includes('C')) return 'renamed'
  if (xy.includes('D')) return 'deleted'
  if (xy.includes('A')) return 'added'
  if (xy.includes('M') || xy.includes('T')) return 'modified'
  return 'other'
}

/** 解析 `git status --porcelain -z`（路径原样，不转义；重命名 / 复制后面多跟一个原路径）。 */
export function parsePorcelainZ(out: string): DirtyItem[] {
  const parts = out.split('\0')
  const items: DirtyItem[] = []
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i]
    if (rec.length < 4) continue
    const xy = rec.slice(0, 2)
    const path = rec.slice(3)
    const kind = kindOf(xy)
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const from = parts[++i]
      items.push({ path, ...(from ? { from } : {}), kind })
    } else {
      items.push({ path, kind })
    }
  }
  return items
}

const humanSize = (n: number): string => (n < 1024 ? `${n}B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)}KB` : `${(n / 1024 / 1024).toFixed(1)}MB`)

/** 明细的一行文字：`路径（状态，大小，修改时间）`。 */
export function formatDirtyItem(it: DirtyItem): string {
  const extra = [DIRTY_KIND_LABEL[it.kind], ...(it.size !== undefined ? [humanSize(it.size)] : []), ...(it.mtime ? [it.mtime.replace('T', ' ').slice(0, 19)] : [])]
  return `${it.from ? `${it.from} → ` : ''}${it.path}（${extra.join('，')}）`
}

/** 通知 / 告警里用的多行明细（带「还有 N 项」）。 */
export function formatDirtyDetail(d: Pick<IntegrationDirtyDetail, 'items' | 'extra' | 'total'>): string {
  const lines = d.items.map((it) => `- ${formatDirtyItem(it)}`)
  if (d.extra > 0) lines.push(`- 还有 ${d.extra} 项`)
  return lines.join('\n')
}

async function stat(dir: string, it: DirtyItem): Promise<DirtyItem> {
  if (it.kind === 'deleted') return it
  try {
    const s = await lstat(join(dir, it.path))
    return { ...it, ...(s.isFile() ? { size: s.size } : {}), mtime: s.mtime.toISOString() }
  } catch {
    return it
  }
}

const mustGit = async (git: GitFn, cwd: string, args: readonly string[]): Promise<string> => {
  const r = await git(cwd, args)
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} 失败：${r.stderr.trim() || r.stdout.trim()}`)
  return r.stdout
}

const KIND_ORDER: Record<DirtyKind, number> = { untracked: 0, conflict: 1, modified: 2, added: 3, renamed: 4, deleted: 5, other: 6 }

/** 主工作目录当前的不干净明细：未跟踪文件逐个列出（`-uall`），明细最多 20 项。 */
export async function collectDirtyDetail(git: GitFn, dir: string, mainBranch: string, exists: (p: string) => Promise<boolean> = (p) => lstat(p).then(() => true, () => false)): Promise<IntegrationDirtyDetail> {
  const all = parsePorcelainZ(await mustGit(git, dir, ['status', '--porcelain', '-z', '--untracked-files=all'])).sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.path.localeCompare(b.path))
  const branch = (await git(dir, ['branch', '--show-current'])).stdout.trim()
  const mergeHead = (await git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'])).stdout.trim()
  const merging = mergeHead !== '' && (await exists(mergeHead))
  const items = await Promise.all(all.slice(0, DIRTY_DETAIL_LIMIT).map((it) => stat(dir, it)))
  const untracked = all.filter((i) => i.kind === 'untracked').map((i) => i.path)
  const trackedCount = all.length - untracked.length
  let advice: string | undefined
  if (merging) advice = '正在合并（MERGE_HEAD）：由 reviewer 完成或中止合并，不提供自动处理'
  else if (branch !== mainBranch) advice = `当前不在主工作分支 ${mainBranch}（是 ${branch || '游离 HEAD'}）：请先切回主工作分支，不提供自动处理`
  else if (trackedCount > 0) advice = `有 ${trackedCount} 项已跟踪文件的改动：请在主工作目录里检查后自行提交或还原，不提供自动处理`
  const canQuarantine = untracked.length > 0 && !merging && branch === mainBranch
  return { dir, branch, mainBranch, merging, items, extra: Math.max(0, all.length - items.length), total: all.length, untrackedCount: untracked.length, trackedCount, canQuarantine, ...(advice ? { advice } : {}), untracked }
}

const pad = (n: number): string => String(n).padStart(2, '0')
/** 批次 id：本地时间戳 `YYYYMMDD-HHMMSS`（同秒冲突加序号）。 */
export const batchIdOf = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

export const quarantineRoot = (commonDir: string): string => join(commonDir, QUARANTINE_DIR)

const isManifest = (v: unknown): v is QuarantineManifest => {
  if (typeof v !== 'object' || v === null) return false
  const m = v as Record<string, unknown>
  return typeof m.id === 'string' && typeof m.movedAt === 'string' && typeof m.dir === 'string' && Array.isArray(m.entries)
}

/** 隔离区批次（新的在前）。 */
export async function listBatches(commonDir: string): Promise<QuarantineBatch[]> {
  const root = quarantineRoot(commonDir)
  let names: string[]
  try {
    names = await readdir(root)
  } catch {
    return []
  }
  const out: QuarantineBatch[] = []
  for (const name of names) {
    try {
      const m: unknown = JSON.parse(await readFile(join(root, name, MANIFEST), 'utf8'))
      if (isManifest(m)) out.push({ ...m, batchDir: join(root, name) })
    } catch {
      // 没有 manifest 的目录不是批次
    }
  }
  return out.sort((a, b) => b.id.localeCompare(a.id))
}

async function prune(commonDir: string): Promise<void> {
  const batches = await listBatches(commonDir)
  for (const b of batches.slice(QUARANTINE_KEEP)) await rm(b.batchDir, { recursive: true, force: true })
}

/**
 * 把主工作目录里的**未跟踪**文件移到隔离区。paths 缺省 = 当前全部未跟踪文件；只会移动此刻仍是未跟踪的文件
 * （已跟踪 / 已被忽略 / 已不存在的一律跳过），绝不动已跟踪文件。移动后写 manifest.json，并只保留最近 20 批。
 */
export async function quarantineUntracked(opts: { git: GitFn; dir: string; commonDir: string; actor: string; now: number; paths?: readonly string[] }): Promise<QuarantineBatch> {
  const current = parsePorcelainZ(await mustGit(opts.git, opts.dir, ['status', '--porcelain', '-z', '--untracked-files=all'])).filter((i) => i.kind === 'untracked').map((i) => i.path)
  const wanted = opts.paths ? new Set(opts.paths) : undefined
  const targets = current.filter((p) => !wanted || wanted.has(p))
  if (targets.length === 0) throw new Error('没有可移动的未跟踪文件（可能已被处理）')
  let id = batchIdOf(opts.now)
  const root = quarantineRoot(opts.commonDir)
  const taken = new Set((await readdir(root).catch(() => [])) as string[])
  for (let n = 2; taken.has(id); n++) id = `${batchIdOf(opts.now)}-${n}`
  const batchDir = join(root, id)
  const entries: QuarantineManifest['entries'] = []
  const moved: string[] = []
  try {
    for (const p of targets) {
      const from = join(opts.dir, p)
      const s = await lstat(from)
      const to = join(batchDir, 'files', p)
      await mkdir(dirname(to), { recursive: true })
      await rename(from, to)
      moved.push(p)
      entries.push({ path: p, size: s.isFile() ? s.size : 0, mtime: s.mtime.toISOString() })
    }
    const manifest: QuarantineManifest = { id, movedAt: new Date(opts.now).toISOString(), actor: opts.actor, dir: opts.dir, entries }
    await writeFile(join(batchDir, MANIFEST), JSON.stringify(manifest, null, 2), 'utf8')
    await prune(opts.commonDir)
    return { ...manifest, batchDir }
  } catch (e) {
    // 半途失败：已移走的放回原处，不留半截状态
    for (const p of moved.reverse()) await rename(join(batchDir, 'files', p), join(opts.dir, p)).catch(() => undefined)
    await rm(batchDir, { recursive: true, force: true }).catch(() => undefined)
    throw e
  }
}

/** 把一批文件放回原处；任何一个原处已有同名文件就整批拒绝（不覆盖、不部分恢复）。恢复后删除该批次。 */
export async function restoreBatch(commonDir: string, id: string): Promise<QuarantineBatch> {
  const batch = (await listBatches(commonDir)).find((b) => b.id === id)
  if (!batch) throw new Error(`隔离区里没有批次 ${id}`)
  const clash: string[] = []
  for (const e of batch.entries) {
    if (await lstat(join(batch.dir, e.path)).then(() => true, () => false)) clash.push(e.path)
  }
  if (clash.length > 0) throw new Error(`原处已有同名文件，未恢复（不覆盖）：${clash.slice(0, 5).join('、')}${clash.length > 5 ? ` 等 ${clash.length} 个` : ''}`)
  const done: string[] = []
  try {
    for (const e of batch.entries) {
      const to = join(batch.dir, e.path)
      await mkdir(dirname(to), { recursive: true })
      await rename(join(batch.batchDir, 'files', e.path), to)
      done.push(e.path)
    }
  } catch (err) {
    for (const p of done.reverse()) await rename(join(batch.dir, p), join(batch.batchDir, 'files', p)).catch(() => undefined)
    throw err
  }
  await rm(batch.batchDir, { recursive: true, force: true })
  return batch
}
