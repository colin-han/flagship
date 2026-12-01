import { lstat, mkdir, realpath, rmdir, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { normalizeArtifactDir, type ArtifactDirCheck } from '../../shared/artifacts'

/**
 * Artifact 目录的校验与创建（TK-351）：目录只能是集成目录（repoPath）里的相对子目录；不存在则自动创建（mkdir，不写占位文件、不提交）。
 * 解析符号链接后仍必须在集成目录之内、不能是集成目录本身、不能落进 .git；不满足则拒绝，已创建的空目录回滚删除。
 */

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const code = (e: unknown): string | undefined => (typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string' ? e.code : undefined)

/** 相对路径 rel 是否严格位于仓库内（不含仓库根本身）。 */
function strictlyInside(rel: string): boolean {
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** 已解析（无符号链接）的绝对路径是否可作为 Artifact 目录：在仓库内、不是仓库根、不在 .git 里。返回 undefined = 通过。 */
function resolvedProblem(repo: string, real: string): string | undefined {
  const rel = relative(repo, real)
  if (!strictlyInside(rel)) return 'Artifact 目录解析后不在集成目录之内（可能是指向仓库外的符号链接）'
  if (rel.split(sep)[0] === '.git') return 'Artifact 目录不能在 .git 里'
  return undefined
}

interface Plan {
  /** 集成目录里要用的目标（未解析） */
  target: string
  /** 已存在的最深祖先 */
  existing: string
  /** existing 之下还不存在的路径段（从浅到深） */
  missing: string[]
}

type PlanResult = { ok: true; plan: Plan; repo: string; real: string; exists: boolean } | { ok: false; error: string }

/** 只读规划：找出已存在的祖先、解析后的落点，并做全部校验（不创建任何东西）。 */
async function planArtifactDir(repoPath: string, rawDir: string): Promise<PlanResult> {
  const norm = normalizeArtifactDir(rawDir)
  if ('error' in norm) return { ok: false, error: norm.error }
  const repo = await realpath(repoPath).catch((e: unknown) => {
    throw new Error(`集成目录不可用：${errText(e)}`)
  })
  const target = join(repoPath, norm.dir)
  const missing: string[] = []
  let cur = target
  for (;;) {
    const st = await lstat(cur).then(
      () => true,
      (e: unknown) => {
        if (code(e) === 'ENOENT') return false
        if (code(e) === 'ENOTDIR') throw new Error(`路径中有一级不是目录：${norm.dir}`)
        throw e
      }
    )
    if (st) break
    missing.unshift(basename(cur))
    const parent = dirname(cur)
    if (parent === cur) return { ok: false, error: `无法定位目录 ${norm.dir}` }
    cur = parent
  }
  const existing = cur
  const existingReal = await realpath(existing).catch(() => undefined)
  if (existingReal === undefined) return { ok: false, error: 'Artifact 目录的已存在部分无法解析（可能是失效的符号链接）' }
  if (existingReal !== repo && !strictlyInside(relative(repo, existingReal))) {
    return { ok: false, error: 'Artifact 目录经符号链接指向了集成目录之外' }
  }
  const exists = missing.length === 0
  if (exists) {
    const st = await stat(target)
    if (!st.isDirectory()) return { ok: false, error: `${norm.dir} 已存在，但不是目录` }
  }
  const real = exists ? await realpath(target) : join(existingReal, ...missing)
  const problem = resolvedProblem(repo, real)
  if (problem) return { ok: false, error: problem }
  return { ok: true, plan: { target, existing, missing }, repo, real, exists }
}

/** 只检查、不创建：供设置页保存前提示用。 */
export async function inspectArtifactDir(repoPath: string, rawDir: string): Promise<ArtifactDirCheck> {
  const norm = normalizeArtifactDir(rawDir)
  if ('error' in norm) return { ok: false, error: norm.error }
  try {
    const r = await planArtifactDir(repoPath, rawDir)
    if (!r.ok) return { ok: false, error: r.error }
    return { ok: true, exists: r.exists, path: norm.dir }
  } catch (e) {
    return { ok: false, error: errText(e) }
  }
}

export type EnsuredArtifactDir = { ok: true; exists: boolean; path: string; rollback: () => Promise<void> } | { ok: false; error: string }

/**
 * 保存前创建目录：不存在则逐级 mkdir，创建后再确认落点合法；失败时删除本次新建的空目录。
 * 返回的 rollback 在之后的保存失败时调用，删除本次新建的目录（已存在则为空操作）。
 */
export async function ensureArtifactDir(repoPath: string, rawDir: string): Promise<EnsuredArtifactDir> {
  const path = normalizeArtifactDir(rawDir)
  if ('error' in path) return { ok: false, error: path.error }
  try {
    const r = await planArtifactDir(repoPath, rawDir)
    if (!r.ok) return { ok: false, error: r.error }
    const created: string[] = []
    const rollback = async (): Promise<void> => {
      for (const d of [...created].reverse()) await rmdir(d).catch(() => undefined)
      created.length = 0
    }
    if (r.exists) return { ok: true, exists: true, path: path.dir, rollback }
    let cur = r.plan.existing
    try {
      for (const seg of r.plan.missing) {
        cur = join(cur, seg)
        await mkdir(cur)
        created.push(cur)
      }
      // 创建期间目录可能被替换成符号链接：创建后按真实落点再确认一次
      const real = await realpath(r.plan.target)
      const problem = resolvedProblem(r.repo, real)
      if (problem) throw new Error(problem)
    } catch (e) {
      await rollback()
      return { ok: false, error: `创建 Artifact 目录失败：${errText(e)}` }
    }
    return { ok: true, exists: false, path: path.dir, rollback }
  } catch (e) {
    return { ok: false, error: errText(e) }
  }
}
