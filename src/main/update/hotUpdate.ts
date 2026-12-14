import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../store/atomicFile'

/** 热更新（D-24 / TK-181）：只改 src/renderer/** 的发布不重新打包 app，把构建出的 renderer 放进 overlay，各窗口从它加载。 */

export const OVERLAY_ROOT = 'renderer-overlay'
export const OVERLAY_STATE_FILE = 'current.json'
const RENDERER_PREFIX = 'src/renderer/'

/** overlay 记录：基于哪个 app 构建（base）生成、对应哪个发布提交与版本号。 */
export interface OverlayState {
  /** 生成 overlay 时运行的 app 构建提交；与当前 app 构建不一致即作废 */
  base: string
  /** overlay 对应的发布提交（"有效版本"的提交） */
  commit: string
  version: string
  at: string
}

export interface ResolvedOverlay extends OverlayState {
  /** overlay 目录（含 index.html） */
  dir: string
}

export type HotDecision = { hot: true; version: string } | { hot: false; reason: string }

export const overlayRoot = (dataDir: string): string => join(dataDir, OVERLAY_ROOT)
export const overlayDirFor = (dataDir: string, commit: string): string => join(overlayRoot(dataDir), commit)

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (typeof v === 'object' && v !== null) {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, canonical(x)]))
  }
  return v
}

/** package.json 除 version 外是否完全一致；任一份解析失败视为有改动。 */
export function onlyVersionChanged(oldText: string, newText: string): boolean {
  try {
    const a = JSON.parse(oldText) as Record<string, unknown>
    const b = JSON.parse(newText) as Record<string, unknown>
    delete a['version']
    delete b['version']
    return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
  } catch {
    return false
  }
}

/** package.json 里的版本号；取不到返回 undefined。 */
export function versionOf(packageJson: string): string | undefined {
  try {
    const v = (JSON.parse(packageJson) as { version?: unknown }).version
    return typeof v === 'string' && v !== '' ? v : undefined
  } catch {
    return undefined
  }
}

/** 改动文件所在区域的简写：src/<子目录>、packages/<包>（workspace 包，D-108）或顶层路径，用于"含 src/main 改动"。 */
function areaOf(file: string): string {
  const parts = file.split('/')
  return (parts[0] === 'src' || parts[0] === 'packages') && parts.length > 2 ? `${parts[0]}/${parts[1]}` : (parts[0] ?? file)
}

/**
 * 能否热更新：改动全部在 src/renderer/** 内，外加 package.json 只改了 version；否则返回原因（走完整安装）。
 * oldPackageJson / newPackageJson 仅在 package.json 有改动时需要。
 */
export function decideHotUpdate(opts: { files: readonly string[]; oldPackageJson?: string; newPackageJson?: string }): HotDecision {
  const others = opts.files.filter((f) => !f.startsWith(RENDERER_PREFIX) && f !== 'package.json')
  if (others.length > 0) {
    const areas = [...new Set(others.map(areaOf))].sort()
    return { hot: false, reason: `含 ${areas.slice(0, 3).join('、')}${areas.length > 3 ? ' 等' : ''} 改动` }
  }
  let version: string | undefined
  if (opts.files.includes('package.json')) {
    if (opts.oldPackageJson === undefined || opts.newPackageJson === undefined) return { hot: false, reason: '无法读取 package.json 的新旧内容' }
    if (!onlyVersionChanged(opts.oldPackageJson, opts.newPackageJson)) return { hot: false, reason: 'package.json 改动不止版本号' }
    version = versionOf(opts.newPackageJson)
  } else if (opts.newPackageJson !== undefined) {
    version = versionOf(opts.newPackageJson)
  }
  if (opts.files.length === 0) return { hot: false, reason: '没有可识别的文件改动' }
  return { hot: true, version: version ?? 'unknown' }
}

/** 读 overlay 记录（同步：窗口创建时用）；不存在或损坏返回 undefined。 */
export function readOverlayState(dataDir: string): OverlayState | undefined {
  try {
    const v = JSON.parse(readFileSync(join(overlayRoot(dataDir), OVERLAY_STATE_FILE), 'utf8')) as Partial<OverlayState>
    if (typeof v.base === 'string' && typeof v.commit === 'string' && typeof v.version === 'string' && typeof v.at === 'string') return { base: v.base, commit: v.commit, version: v.version, at: v.at }
  } catch {
    // 不存在或损坏：没有 overlay
  }
  return undefined
}

/** 当前可用的 overlay：基于当前 app 构建生成，且目录里有 index.html；否则 undefined（用 app 包自带的 renderer）。 */
export function resolveOverlay(dataDir: string, build: string): ResolvedOverlay | undefined {
  if (build === '' || build === 'unknown') return undefined
  const st = readOverlayState(dataDir)
  if (!st || st.base !== build) return undefined
  const dir = overlayDirFor(dataDir, st.commit)
  return existsSync(join(dir, 'index.html')) ? { ...st, dir } : undefined
}

/** 有效版本的提交：有可用 overlay 取它的提交，否则是 app 构建提交。 */
export function effectiveCommit(dataDir: string, build: string): string {
  return resolveOverlay(dataDir, build)?.commit ?? build
}

/**
 * 发布 overlay：把构建产物目录原子地改名为 `<dataDir>/renderer-overlay/<提交>/`，再写记录，最后清掉其他提交的旧目录。
 * 记录最后写：中途失败时记录仍指向旧的完整 overlay（或没有）。
 */
export async function publishOverlay(dataDir: string, builtDir: string, state: OverlayState): Promise<void> {
  const root = overlayRoot(dataDir)
  await mkdir(root, { recursive: true })
  const dest = overlayDirFor(dataDir, state.commit)
  await rm(dest, { recursive: true, force: true })
  await rename(builtDir, dest)
  await writeFileAtomic(join(root, OVERLAY_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`)
  for (const name of await readdir(root).catch(() => [])) {
    if (name !== OVERLAY_STATE_FILE && name !== state.commit) await rm(join(root, name), { recursive: true, force: true })
  }
}

/** 清除全部 overlay（完整安装成功、overlay 加载失败、记录作废时调用）。 */
export async function clearOverlays(dataDir: string): Promise<void> {
  await rm(overlayRoot(dataDir), { recursive: true, force: true })
}

/** 临时构建输出目录（同一文件系统内，便于原子 rename）；不预先创建。 */
export const overlayTmpDir = (dataDir: string, commit: string): string => join(overlayRoot(dataDir), `.tmp-${commit}`)
