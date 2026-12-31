import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ProjectConfig } from '../../shared/types'
import { parentDirName } from '../../shared/roles'
import type { GitResult } from '../artifacts/artifactGit'
import { writeFileAtomic } from '../store/atomicFile'
import { asObject, readDataFile } from '../store/dataFile'

/**
 * 父任务目录（docs/requirements/subtasks.md §6「父任务目录」）：每个进行中的父任务一个 `<worktreeRoot>/parent-TK-n`，
 * 同步主线在里面做，不占用合并目录。
 *
 * 目录只检出提交（detached），不占住父任务分支：验收和解决冲突的 worker 要在自己的目录里检出它。
 * 数据目录里的 `parent-dirs.json` 记着哪些目录是 app 建的；没有记录而路径已存在，就是别人的，不碰。
 *
 * 不会并发调用：都在合并队列里逐个执行。
 */
export const PARENT_DIRS_FILE = 'parent-dirs.json'

/** 目录被占用而删不掉时，隔这么久再试。 */
const REMOVE_RETRY_MS = 5 * 60_000

/** 这些文件变了，装好的依赖就可能过时。 */
const DEPENDENCY_FILES = /^(package\.json|.*[.-]lock(\.json|\.yaml|b)?|go\.(mod|sum)|requirements.*\.txt|pyproject\.toml|Pipfile|Gemfile|composer\.json|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?)$/
export const changesDependencies = (files: readonly string[]): boolean => files.some((f) => DEPENDENCY_FILES.test(basename(f)))

interface Entry {
  /** 初始化时检出的提交；没有 = 还没初始化完 */
  setupAt?: string
  /** app 上次让它停在哪个提交 */
  at?: string
  /** 有改动、不能删，已经告诉过用户 */
  kept?: true
  /** 目录已经删了；留着记录，重算费用时还能找到以前的用量 */
  gone?: true
}
type Entries = Record<string, Entry>

export interface ParentDirsDeps {
  /** 项目数据目录 */
  dir: string
  repo: () => string
  /** 有会话占用这个名字 */
  taken: (name: string) => boolean
  pathOf: (name: string) => Promise<string>
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  exists: (path: string) => Promise<boolean>
  /** 里面的子仓库有删掉就会丢的内容（或查不了）时的说明 */
  nestedRisk: (dir: string) => Promise<string | undefined>
  /** 有进程在用这个目录（或查不了）时的说明 */
  inUse: (dir: string) => Promise<string | undefined>
  /** 目录不存在就从 branch 的最新提交建出来（检出提交，不检出分支）；返回是否新建 */
  create: (name: string, branch: string) => Promise<boolean>
  /** 执行项目的 worktree 初始化；失败返回原因 */
  setup: (name: string, dir: string, signal: AbortSignal) => Promise<string | undefined>
  notifyUser: (taskId: string, text: string) => Promise<void>
  now: () => number
  log: (m: string) => void
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const parse = (text: string): Entries => {
  try {
    return JSON.parse(text) as Entries
  } catch {
    return {}
  }
}

/** app 建的父任务目录（归档、清理、费用统计用）；gone：连同已经删掉的。 */
export function ownedParentDirs(projectDir: string, cfg: Pick<ProjectConfig, 'worktreeRoot'>, gone = false): { role: string; dir: string }[] {
  const file = join(projectDir, PARENT_DIRS_FILE)
  if (!existsSync(file)) return []
  const entries = Object.entries(parse(readFileSync(file, 'utf8')))
  return entries.filter(([, e]) => gone || !e.gone).map(([id]) => ({ role: parentDirName(id), dir: join(cfg.worktreeRoot, parentDirName(id)) }))
}

/**
 * 从 branch 的最新提交建出 dir，只检出提交。借用会话 worktree 的创建（能处理没建完、登记残留等情形），
 * 它要一个分支，建完就放开并删掉。返回是否新建。
 */
export async function createDetached(o: { git: ParentDirsDeps['git']; ensure: (repo: string, dir: string, opts: { branch: string; createFrom: string; requireBranch: false }) => Promise<'created' | 'reused'>; repo: string; dir: string; parking: string; branch: string }): Promise<boolean> {
  const created = (await o.ensure(o.repo, o.dir, { branch: o.parking, createFrom: o.branch, requireBranch: false })) === 'created'
  if ((await o.git(o.dir, ['branch', '--show-current'])).stdout.trim() === o.parking) await o.git(o.dir, ['switch', '--quiet', '--detach'])
  // -d：只删内容已经在当前提交里的
  if ((await o.git(o.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${o.parking}`])).code === 0) await o.git(o.dir, ['branch', '-d', o.parking])
  return created
}

export class ParentDirs {
  private entries: Entries = {}
  private loaded = false
  private readonly retryAt = new Map<string, number>()

  constructor(private readonly d: ParentDirsDeps) {}

  /** 有目录的父任务。 */
  async list(): Promise<string[]> {
    if (!this.loaded) {
      this.entries = ((await readDataFile(join(this.d.dir, PARENT_DIRS_FILE), asObject)) ?? {}) as Entries
      this.loaded = true
    }
    return Object.keys(this.entries).filter((id) => !this.entries[id].gone)
  }

  /** 目录已经可以用。 */
  async ready(taskId: string): Promise<boolean> {
    await this.list()
    return this.entries[taskId]?.setupAt !== undefined && (await this.d.exists(await this.d.pathOf(parentDirName(taskId))))
  }

  /** 建好、初始化好，并停在 branch 的最新提交上。用不了时抛出原因。 */
  async prepare(taskId: string, branch: string, signal: AbortSignal): Promise<string> {
    await this.list()
    const name = parentDirName(taskId)
    if (this.d.taken(name)) throw new Error(`已有会话叫 ${name}`)
    const dir = await this.d.pathOf(name)
    const known = this.entries[taskId] !== undefined && !this.entries[taskId].gone
    if (!known && (await this.d.exists(dir))) throw new Error(`${dir} 已被占用`)
    // 目录丢了要重建，依赖也要重装
    if (!known || !(await this.d.exists(dir))) await this.set(taskId, {})
    delete this.entries[taskId]?.kept
    await this.d.create(name, branch)
    const at = await this.moveTo(taskId, dir, branch)
    if (this.entries[taskId]?.setupAt === undefined) {
      const failed = await this.d.setup(name, dir, signal)
      if (failed !== undefined) throw new Error(`初始化失败：${failed}`)
      await this.set(taskId, { at, setupAt: at })
    }
    return dir
  }

  /** 合入了改依赖的提交后，在合好的内容上重新初始化。files 是这次合入的文件。 */
  async refresh(taskId: string, dir: string, files: readonly string[], signal: AbortSignal): Promise<void> {
    const since = this.entries[taskId]?.setupAt
    const at = this.entries[taskId]?.at
    // 比不出来（提交已被清理）就当作变了
    const earlier = since === undefined || since === at ? [] : await this.changed(dir, since).catch(() => undefined)
    if (earlier !== undefined && !changesDependencies([...files, ...earlier])) return
    const entry = { ...this.entries[taskId] }
    delete entry.setupAt
    // 先记成没初始化：中途退出或这次没合成，下次按那时的内容重装
    await this.set(taskId, entry)
    const failed = await this.d.setup(parentDirName(taskId), dir, signal)
    if (failed !== undefined) throw new Error(`初始化失败：${failed}`)
  }

  /** 刚在里面同步完：目录停在 branch 的最新提交，依赖也是这个提交的。 */
  async synced(taskId: string, commit: string): Promise<void> {
    if (this.entries[taskId] !== undefined) await this.set(taskId, { at: commit, setupAt: commit })
  }

  /** 父任务分支前进了：目录跟上。跟不上只记日志，下次使用前再更新。 */
  async follow(taskId: string, branch: string): Promise<void> {
    const dir = await this.d.pathOf(parentDirName(taskId))
    await this.moveTo(taskId, dir, branch).catch((e: unknown) => this.d.log(`[父任务目录] ${dir} 没有更新到 ${branch} 的最新提交：${errText(e)}`))
  }

  /** 还要再试着删的目录。 */
  get retrying(): boolean {
    return this.retryAt.size > 0
  }

  /** 父任务结束了：删掉目录。有改动就保留并告诉用户；有进程在用就过一会儿再试。 */
  async remove(taskId: string, branch: string | undefined, mainBranch: string): Promise<void> {
    if ((this.retryAt.get(taskId) ?? 0) > this.d.now()) return
    this.retryAt.delete(taskId)
    const name = parentDirName(taskId)
    const dir = await this.d.pathOf(name)
    if (!(await this.d.exists(dir))) return this.set(taskId, { gone: true })
    const why = (await this.unsaved(taskId, dir, [...(branch !== undefined ? [branch] : []), mainBranch])) ?? (await this.d.nestedRisk(dir))
    if (why !== undefined) {
      if (this.entries[taskId]?.kept) return
      await this.d.notifyUser(taskId, `父任务 ${taskId} 已结束，但它的目录 \`${dir}\` ${why}，所以没有删除。处理好之后可以自己删掉这个目录，或等下次打开项目时由 app 删除。`)
      return this.set(taskId, { ...this.entries[taskId], kept: true })
    }
    const busy = await this.d.inUse(dir)
    const r = busy === undefined ? await this.d.git(this.d.repo(), ['worktree', 'remove', dir]) : undefined
    if (r?.code === 0) {
      this.d.log(`[父任务目录] ${taskId} 已结束，删除 ${dir}`)
      return this.set(taskId, { gone: true })
    }
    this.d.log(`[父任务目录] 暂时不能删除 ${dir}：${busy ?? r?.stderr.trim() ?? ''}`)
    this.retryAt.set(taskId, this.d.now() + REMOVE_RETRY_MS)
  }

  /** 停到 branch 的最新提交上；会丢东西时抛出原因，目录不动。 */
  private async moveTo(taskId: string, dir: string, branch: string): Promise<string> {
    const tip = await this.out(dir, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`])
    const why = await this.unsaved(taskId, dir, [branch], false)
    if (why !== undefined) throw new Error(`目录${why}`)
    if ((await this.out(dir, ['rev-parse', 'HEAD'])) !== tip || (await this.out(dir, ['branch', '--show-current'])) !== '') await this.out(dir, ['switch', '--quiet', '--detach', tip])
    if (this.entries[taskId]?.at !== tip) await this.set(taskId, { ...this.entries[taskId], at: tip })
    return tip
  }

  /** 目录里有没有别处没有的内容。untracked：未跟踪的文件也算（切换提交不会动它们，删除会）。 */
  private async unsaved(taskId: string, dir: string, branches: readonly string[], untracked = true): Promise<string | undefined> {
    if ((await this.out(dir, ['status', '--porcelain', ...(untracked ? [] : ['--untracked-files=no'])])) !== '') return '有未提交的改动'
    if ((await this.out(dir, ['branch', '--show-current'])) !== '') return undefined
    const head = await this.out(dir, ['rev-parse', 'HEAD'])
    if (head === this.entries[taskId]?.at) return undefined
    for (const b of branches) if ((await this.d.git(dir, ['merge-base', '--is-ancestor', head, `refs/heads/${b}`])).code === 0) return undefined
    return '有不在任何分支上的提交'
  }

  private changed = async (dir: string, since: string): Promise<string[]> => (await this.out(dir, ['diff', '--name-only', '--no-renames', '-z', since, 'HEAD'])).split('\0').filter((f) => f !== '')

  private async out(dir: string, args: readonly string[]): Promise<string> {
    const r = await this.d.git(dir, args)
    if (r.code !== 0) throw new Error(`git ${args[0]} 失败：${r.stderr.trim() || r.stdout.trim()}`)
    return r.stdout.trim()
  }

  private async set(taskId: string, e: Entry): Promise<void> {
    this.entries[taskId] = e
    await writeFileAtomic(join(this.d.dir, PARENT_DIRS_FILE), `${JSON.stringify(this.entries, null, 2)}\n`)
  }
}
