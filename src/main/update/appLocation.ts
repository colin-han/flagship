import { accessSync, constants, existsSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'

/** app 当前运行位置的判定结果（界面据此显示警告 / 切换入口）。 */
export interface AppLocation {
  /** 当前运行的 .app 路径；未打包（dev）时为空串 */
  bundlePath: string
  /** 是否在"正式位置"：自更新只在正式位置启用 */
  official: boolean
  /** 非正式位置的原因（official 为 true 时为空） */
  reason?: 'dev' | 'worktree' | 'repo' | 'unwritable'
  /** 已安装的正式版本路径（/Applications 或 ~/Applications 下）；没有则为空 */
  installedPath?: string
}

/** .../Flagship.app/Contents/MacOS/Flagship → .../Flagship.app */
export function bundleOf(exePath: string): string {
  return dirname(dirname(dirname(exePath)))
}

function isWritableDir(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** 从 start 向上找是否位于某个 git 工作区内（存在 .git 文件或目录）。 */
function insideGitWorkTree(start: string, exists: (p: string) => boolean): boolean {
  let dir = start
  for (;;) {
    if (exists(join(dir, '.git'))) return true
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

/** 构建产物目录：`<...>-worktrees/<名>/dist/...`（旧布局）、`~/.flagship/worktrees/<名>/dist/...` 或任意 `dist/mac*` 下的 .app。 */
function inWorktreeDist(bundlePath: string): boolean {
  const parts = bundlePath.split(sep)
  const i = parts.lastIndexOf('dist')
  if (i < 1) return false
  return parts.slice(0, i).some((p) => p === 'worktrees' || p === 'worktrees-dev' || p.endsWith('-worktrees'))
}

export interface InspectDeps {
  /** 默认安装目录候选，按优先顺序；默认 /Applications、~/Applications */
  installDirs: string[]
  exists?: (p: string) => boolean
  writable?: (dir: string) => boolean
}

/** 已安装的正式版本：在候选安装目录里找同名 .app（排除当前运行的那个）。 */
export function findInstalledBundle(appName: string, deps: InspectDeps, exclude?: string): string | undefined {
  const exists = deps.exists ?? existsSync
  for (const dir of deps.installDirs) {
    const p = join(dir, appName)
    if (p !== exclude && exists(p)) return p
  }
  return undefined
}

/**
 * 判定运行位置。非正式位置：
 * - 未打包（dev）；
 * - 位于 worktree 的 dist/ 下，或任意 git 工作区内（直接运行构建产物）；
 * - 所在目录不可写（自更新无法替换自己）。
 */
export function inspectAppLocation(opts: { packaged: boolean; bundlePath: string }, deps: InspectDeps): AppLocation {
  const exists = deps.exists ?? existsSync
  const writable = deps.writable ?? isWritableDir
  if (!opts.packaged) return { bundlePath: '', official: false, reason: 'dev' }
  const { bundlePath } = opts
  const installedPath = findInstalledBundle(basename(bundlePath), deps, bundlePath)
  const base = { bundlePath, ...(installedPath ? { installedPath } : {}) }
  if (inWorktreeDist(bundlePath)) return { ...base, official: false, reason: 'worktree' }
  if (insideGitWorkTree(dirname(bundlePath), exists)) return { ...base, official: false, reason: 'repo' }
  if (!writable(dirname(bundlePath))) return { ...base, official: false, reason: 'unwritable' }
  return { ...base, official: true }
}

const REASON_TEXT: Record<NonNullable<AppLocation['reason']>, string> = {
  dev: '当前是开发模式',
  worktree: '当前运行的是 worktree 里的构建产物（dist/）',
  repo: '当前运行的是仓库目录里的构建产物',
  unwritable: '当前所在目录不可写，无法替换自身'
}

/** 界面横幅文案；official 时返回 undefined。dev 模式不提示。 */
export function describeLocation(loc: AppLocation): string | undefined {
  if (loc.official || loc.reason === 'dev' || !loc.reason) return undefined
  const tail = loc.installedPath
    ? `自动更新已停用。已安装的正式版本在 ${loc.installedPath}，可切换过去使用。`
    : '自动更新已停用。请先运行 scripts/install-local.sh 安装到 /Applications 或 ~/Applications。'
  return `${REASON_TEXT[loc.reason]}。${tail}`
}
