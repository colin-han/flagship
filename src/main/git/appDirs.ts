import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FULL_TEST_DIR_NAME, MERGE_DIR_NAME, TRIAL_DIR_NAME, VERIFY_DIR_NAME, parentDirName } from '../../shared/roles'
import type { ProjectConfig } from '../../shared/types'
import type { GitResult } from '../artifacts/artifactGit'

/**
 * app 管理的目录（docs/requirements/domain-models.md「模型 5」）：合并目录、全量测试目录、验证目录、试跑目录、父任务目录。
 * 都是 `<worktreeRoot>` 下的 git worktree。归属登记、重名判断、列目录、建立、会不会丢东西、要不要重装依赖只在这里判断；
 * 各目录自己的做法（搬迁、清理、何时删）在 review/mergeDir.ts、fullTest/fullTestDir.ts、review/parentDirs.ts。
 *
 * 数据目录里的登记文件表示目录是 app 建的；没有登记而路径已存在，就是别人的，不碰。
 */
export interface AppDirKind {
  name: string
  label: string
  /** 数据目录里的登记文件 */
  file: string
}
export const MERGE_DIR: AppDirKind = { name: MERGE_DIR_NAME, label: '合并目录', file: 'merge-dir.json' }
export const FULL_TEST_DIR: AppDirKind = { name: FULL_TEST_DIR_NAME, label: '全量测试目录', file: 'full-test-dir.json' }
export const VERIFY_DIR: AppDirKind = { name: VERIFY_DIR_NAME, label: '合并前验证目录', file: 'verify-dir.json' }
export const TRIAL_DIR: AppDirKind = { name: TRIAL_DIR_NAME, label: '试跑目录', file: 'check-trial-dir.json' }
/** 父任务目录每个父任务一个，共用一个登记文件：`{ 任务号: { gone?, … } }` */
export const PARENT_DIRS_FILE = 'parent-dirs.json'

export type AppDirGroup = 'merge' | 'test' | 'parent'
export interface AppDir {
  role: string
  dir: string
}

type Git = (cwd: string, args: readonly string[]) => Promise<GitResult>

/** 有会话占用这个目录名（文件系统可能不分大小写）。 */
export const nameTaken = (cfg: Pick<ProjectConfig, 'sessions'>, name: string): boolean => cfg.sessions.some((s) => s.role.toLowerCase() === name.toLowerCase())

function parentIds(file: string, gone: boolean): string[] {
  try {
    return Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, { gone?: boolean }>)
      .filter(([, e]) => gone || !e.gone)
      .map(([id]) => id)
  } catch {
    return []
  }
}

/**
 * app 建过的目录（归档、清理、费用统计都从这里拿）。
 * gone：连同已经删掉的父任务目录；groups：只要其中几类。
 */
export function ownedAppDirs(projectDir: string, cfg: Pick<ProjectConfig, 'worktreeRoot' | 'sessions'>, o: { gone?: boolean; groups?: readonly AppDirGroup[] } = {}): AppDir[] {
  const groups = o.groups ?? ['merge', 'test', 'parent']
  const at = (name: string): AppDir => ({ role: name, dir: join(cfg.worktreeRoot, name) })
  const fixed = [...(groups.includes('merge') ? [MERGE_DIR] : []), ...(groups.includes('test') ? [FULL_TEST_DIR, VERIFY_DIR, TRIAL_DIR] : [])]
  const out = fixed.filter((k) => !nameTaken(cfg, k.name) && existsSync(join(projectDir, k.file))).map((k) => at(k.name))
  if (groups.includes('parent')) out.push(...parentIds(join(projectDir, PARENT_DIRS_FILE), o.gone === true).map((id) => at(parentDirName(id))))
  return out
}

/** 执行 git，失败就抛出。 */
export async function gitOut(git: Git, dir: string, args: readonly string[]): Promise<string> {
  const r = await git(dir, args)
  if (r.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith('-') && !a.includes('=')) ?? ''} 失败：${r.stderr.trim() || r.stdout.trim()}`)
  return r.stdout.trim()
}

const nulList = (s: string): string[] => s.split('\0').filter((f) => f !== '')

/**
 * 从 branch 的最新提交建出 dir，只检出提交。借用会话 worktree 的创建（能处理没建完、登记残留等情形），
 * 它要一个分支，建完就放开并删掉。返回是否新建。
 */
export async function createDetached(o: { git: Git; ensure: (repo: string, dir: string, opts: { branch: string; createFrom: string; requireBranch: false }) => Promise<'created' | 'reused'>; repo: string; dir: string; parking: string; branch: string }): Promise<boolean> {
  const created = (await o.ensure(o.repo, o.dir, { branch: o.parking, createFrom: o.branch, requireBranch: false })) === 'created'
  if ((await o.git(o.dir, ['branch', '--show-current'])).stdout.trim() === o.parking) await o.git(o.dir, ['switch', '--quiet', '--detach'])
  // -d：只删内容已经在当前提交里的
  if ((await o.git(o.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${o.parking}`])).code === 0) await o.git(o.dir, ['branch', '-d', o.parking])
  return created
}

/** 目录里未提交的改动（porcelain 各行）；untracked = false 时不看未跟踪文件。 */
export async function dirtyFiles(git: Git, dir: string, untracked: boolean): Promise<string> {
  return gitOut(git, dir, ['-c', 'core.quotePath=false', 'status', '--porcelain', ...(untracked ? [] : ['--untracked-files=no'])])
}

/** 目录停在的提交别处还有没有：在分支上、是 app 让它停的（known）、或已经在 branches 之一里。 */
export async function headSaved(git: Git, dir: string, known: readonly (string | undefined)[], branches: readonly string[]): Promise<boolean> {
  if ((await gitOut(git, dir, ['branch', '--show-current'])) !== '') return true
  const head = await gitOut(git, dir, ['rev-parse', 'HEAD'])
  if (known.includes(head)) return true
  for (const b of branches) if ((await git(dir, ['merge-base', '--is-ancestor', head, `refs/heads/${b}`])).code === 0) return true
  return false
}

/**
 * 这些文件变了，装好的依赖就可能过时。按相对仓库根目录的路径匹配；要支持新的工具就往里加一条。
 * 依赖清单与锁文件（任意目录），以及装依赖时打的补丁（patches/）。
 */
const DEPENDENCY_PATHS: readonly RegExp[] = [
  /(^|\/)(package\.json|[^/]*[.-]lock(\.json|\.yaml|b)?|go\.(mod|sum)|requirements[^/]*\.txt|pyproject\.toml|Pipfile|Gemfile|composer\.json|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?)$/,
  /(^|\/)patches\//
]
export const changesDependencies = (files: readonly string[]): boolean => files.some((f) => DEPENDENCY_PATHS.some((p) => p.test(f)))

/**
 * 依赖要不要重装：没装成功过（setupAt 为空），或从装依赖的提交 setupAt 到 to 改了依赖。
 * 比不出来（提交已被清理）就当作变了。
 */
export async function depsStale(git: Git, dir: string, setupAt: string | undefined, to: string): Promise<boolean> {
  if (setupAt === undefined) return true
  if (setupAt === to) return false
  return gitOut(git, dir, ['diff', '--name-only', '--no-renames', '-z', setupAt, to]).then((s) => changesDependencies(nulList(s)), () => true)
}
