import { existsSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { FULL_TEST_DIR_NAME, TRIAL_DIR_NAME, VERIFY_DIR_NAME } from '../../shared/roles'
import type { ProjectConfig } from '../../shared/types'
import type { GitResult } from '../artifacts/artifactGit'
import { changesDependencies } from '../review/parentDirs'
import { writeFileAtomic } from '../store/atomicFile'

/**
 * app 跑测试的目录：全量测试用 `<worktreeRoot>/full-test`，合并前验证用 `<worktreeRoot>/verify`，试跑检查命令用 `<worktreeRoot>/check-trial`。
 * 只检出要测的提交（detached），合并、同步都不用它们。
 * 数据目录里的登记文件表示它是 app 建的；没有登记而目录已经存在，就是别人的，不碰。
 */
export interface TestDirKind {
  name: string
  label: string
  /** 数据目录里的登记文件 */
  file: string
}
export const FULL_TEST_DIR: TestDirKind = { name: FULL_TEST_DIR_NAME, label: '全量测试目录', file: 'full-test-dir.json' }
export const VERIFY_DIR: TestDirKind = { name: VERIFY_DIR_NAME, label: '合并前验证目录', file: 'verify-dir.json' }
export const TRIAL_DIR: TestDirKind = { name: TRIAL_DIR_NAME, label: '试跑目录', file: 'check-trial-dir.json' }

interface Entry {
  /** 依赖是按哪个提交装的；没有 = 还没初始化完 */
  setupAt?: string
  /** app 上次让它停在哪个提交 */
  at?: string
  /** 正要切过去的提交：切到一半退出时，停在哪个都认得 */
  to?: string
}

export interface FullTestDirDeps {
  /** 不填 = 全量测试目录 */
  kind?: TestDirKind
  /** 项目数据目录 */
  dir: string
  mainBranch: () => string
  /** 有会话占用这个名字 */
  taken: () => boolean
  path: () => Promise<string>
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  exists: (path: string) => Promise<boolean>
  /** 目录不存在就从主工作分支建出来，只检出提交 */
  create: () => Promise<unknown>
  /** 执行项目的 worktree 初始化；失败返回原因 */
  setup: (dir: string, signal: AbortSignal) => Promise<string | undefined>
}

/** app 建的测试目录（清理、归档用）；没有建过的不列。 */
export function ownedTestDirs(projectDir: string, cfg: Pick<ProjectConfig, 'worktreeRoot' | 'sessions'>): Array<{ role: string; dir: string }> {
  return [FULL_TEST_DIR, VERIFY_DIR, TRIAL_DIR]
    .filter((k) => !cfg.sessions.some((s) => s.role === k.name) && existsSync(join(projectDir, k.file)))
    .map((k) => ({ role: k.name, dir: join(cfg.worktreeRoot, k.name) }))
}

export class FullTestDir {
  /** 这次运行前就有的未跟踪文件：之后多出来的由 app 清掉 */
  private untracked: Set<string> | undefined

  constructor(private readonly d: FullTestDirDeps) {}

  private get kind(): TestDirKind {
    return this.d.kind ?? FULL_TEST_DIR
  }

  /** app 建过的目录；没有返回 undefined。 */
  async locate(): Promise<string | undefined> {
    const dir = await this.d.path()
    return (await this.read()) !== undefined && (await this.d.exists(dir)) ? dir : undefined
  }

  /** 建好、停在 commit 上，依赖变了就重新初始化。codeOnly = 只看代码、不执行，不初始化。用不了时抛出原因。 */
  async prepare(commit: string, signal: AbortSignal, codeOnly = false): Promise<string> {
    if (this.d.taken()) throw new Error(`已有会话叫 ${this.kind.name}，${this.kind.label}不能用这个名字`)
    const dir = await this.d.path()
    let entry = await this.read()
    const there = await this.d.exists(dir)
    if (there && entry === undefined) throw new Error(`${dir} 已被占用`)
    if (!there || entry === undefined) await this.save((entry = {}))
    await this.d.create()
    await this.moveTo(dir, commit, entry)
    if (codeOnly) {
      // 依赖还是原来那个提交的，下次要执行时再比
      await this.save({ at: commit, ...(entry.setupAt !== undefined ? { setupAt: entry.setupAt } : {}) })
      return dir
    }
    // 比不出来（提交已被清理）就当作变了
    const stale = entry.setupAt === undefined || (entry.setupAt !== commit && (await this.changed(dir, entry.setupAt, commit).then(changesDependencies, () => true)))
    // 先记成没初始化：中途退出后下次重装
    await this.save(stale ? { at: commit } : { at: commit, setupAt: entry.setupAt })
    if (stale) {
      const failed = await this.d.setup(dir, signal)
      signal.throwIfAborted()
      if (failed !== undefined) throw new Error(`初始化失败：${failed}`)
      await this.save({ at: commit, setupAt: commit })
    }
    this.untracked = new Set(await this.listUntracked(dir))
    return dir
  }

  /** 丢掉测试留在目录里的改动。开始前确认过目录干净，所以改动都来自测试命令。 */
  async clean(): Promise<void> {
    const dir = await this.locate()
    const at = (await this.read())?.at
    if (dir === undefined || at === undefined || (await this.out(dir, ['rev-parse', 'HEAD'])) !== at || (await this.out(dir, ['branch', '--show-current'])) !== '') return
    // 命令被强制结束会留下索引锁；这个目录只有 app 在用
    await unlink(await this.out(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index.lock'])).catch(() => undefined)
    if ((await this.dirty(dir)) !== '') await this.out(dir, ['reset', '--hard', '--quiet', 'HEAD'])
    const before = this.untracked
    if (before) for (const f of await this.listUntracked(dir)) if (!before.has(f)) await unlink(join(dir, f)).catch(() => undefined)
    this.untracked = undefined
  }

  /** 会丢东西时抛出原因，目录不动。 */
  private async moveTo(dir: string, commit: string, entry: Entry): Promise<void> {
    const dirty = await this.dirty(dir)
    if (dirty !== '') throw new Error(`${dir} 有未提交的改动：${dirty.split('\n').slice(0, 5).join('、')}`)
    const head = await this.out(dir, ['rev-parse', 'HEAD'])
    const branch = await this.out(dir, ['branch', '--show-current'])
    if (head === commit && branch === '') return
    if (branch === '' && head !== entry.at && head !== entry.to && (await this.d.git(dir, ['merge-base', '--is-ancestor', head, `refs/heads/${this.d.mainBranch()}`])).code !== 0) throw new Error(`${dir} 有不在任何分支上的提交`)
    await this.save({ ...entry, to: commit })
    await this.out(dir, ['switch', '--quiet', '--detach', commit])
  }

  private changed = async (dir: string, from: string, to: string): Promise<string[]> => (await this.out(dir, ['diff', '--name-only', '--no-renames', '-z', from, to])).split('\0').filter((f) => f !== '')
  private dirty = (dir: string): Promise<string> => this.out(dir, ['-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=no'])
  private listUntracked = async (dir: string): Promise<string[]> => (await this.out(dir, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter((f) => f !== '')

  private async out(dir: string, args: readonly string[]): Promise<string> {
    const r = await this.d.git(dir, args)
    if (r.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith('-') && !a.includes('=')) ?? ''} 失败：${r.stderr.trim() || r.stdout.trim()}`)
    return r.stdout.trim()
  }

  private get file(): string {
    return join(this.d.dir, this.kind.file)
  }

  private async read(): Promise<Entry | undefined> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
    try {
      return JSON.parse(text) as Entry
    } catch {
      return {}
    }
  }

  private save(e: Entry): Promise<void> {
    return writeFileAtomic(this.file, `${JSON.stringify(e)}\n`)
  }
}
