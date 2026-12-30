import { existsSync } from 'node:fs'
import { readFile, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectConfig } from '../../shared/types'
import { MERGE_DIR_NAME } from '../../shared/roles'
import type { GitResult } from '../artifacts/artifactGit'
import { parseWorktreeList } from '../git/integrationDir'
import { taskOfReviewBranch } from '../git/reviewLanding'
import { writeFileAtomic } from '../store/atomicFile'

/**
 * app 自动合并用的合并目录（docs/requirements/lead-slot.md §5「合并目录」）：`<worktreeRoot>/merge`。
 * 以前借用 reviewer 会话的目录；第一次要用时把它整个搬过来，搬不了就继续用原来的，下次再试。
 *
 * 数据目录里的 `merge-dir.json` 表示 `merge` 是 app 建的：没有它而目录已经存在，就是别人的，不碰。
 * 搬或建之前先写 `pending`，初始化完才写 `ready`，所以中途退出后能接着做。
 */
export const MERGE_DIR_FILE = 'merge-dir.json'

type Phase = 'pending' | 'ready'
const LEGACY = 'reviewer'

export interface MergeDirDeps {
  /** 项目数据目录 */
  dir: string
  /** 打开了「app 自动合并」，而且没有会话占用这个名字 */
  wanted: () => boolean
  repo: () => string
  /** 某个名字对应的 worktree 路径 */
  pathOf: (name: string) => Promise<string>
  git: (cwd: string, args: readonly string[]) => Promise<GitResult>
  exists: (path: string) => Promise<boolean>
  /** 有进程在用这个目录（或查不了）时的说明 */
  inUse: (dir: string) => Promise<string | undefined>
  /** 目录不存在就创建并初始化；返回是否新建 */
  ensure: (name: string) => Promise<boolean>
  /** 对已有的合并目录重新执行 worktree 初始化；失败只记日志 */
  setup: (dir: string) => Promise<void>
  log: (m: string) => void
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const real = (p: string): Promise<string> => realpath(p).catch(() => p)

/** 能不能用 `merge` 这个名字：已有会话恰好叫它的项目继续用原来的目录。 */
export const mergeNameFree = (cfg: Pick<ProjectConfig, 'sessions'>): boolean => !cfg.sessions.some((s) => s.role === MERGE_DIR_NAME)

/** app 建的合并目录（清理、归档用）；没有建过返回 undefined。 */
export function ownedMergeDir(projectDir: string, cfg: Pick<ProjectConfig, 'worktreeRoot' | 'sessions'>): string | undefined {
  return mergeNameFree(cfg) && existsSync(join(projectDir, MERGE_DIR_FILE)) ? join(cfg.worktreeRoot, MERGE_DIR_NAME) : undefined
}

export class MergeDirectory {
  private told: string | undefined

  constructor(private readonly d: MergeDirDeps) {}

  /** 现在的位置，不搬也不建；可能还不存在。 */
  async locate(): Promise<string> {
    const [legacy, target] = [await this.d.pathOf(LEGACY), await this.d.pathOf(MERGE_DIR_NAME)]
    const phase = await this.phase()
    if (phase !== undefined) await this.repair(legacy, target)
    if (!this.d.wanted()) return legacy
    if (await this.d.exists(target)) return phase !== undefined ? target : legacy
    return (await this.d.exists(legacy)) ? legacy : target
  }

  /** 开始一次合并、同步或压力段之前调用（这时没有别的在用）：能搬就搬，没有就建。 */
  async prepare(): Promise<string> {
    const legacy = await this.d.pathOf(LEGACY)
    const useLegacy = async (why?: string): Promise<string> => {
      if (why !== undefined && why !== this.told) this.d.log(`[app 合并] 继续用 ${legacy}：${why}`)
      this.told = why
      if (!(await this.d.exists(legacy))) await this.d.ensure(LEGACY)
      return legacy
    }
    if (!this.d.wanted()) return useLegacy()
    const target = await this.d.pathOf(MERGE_DIR_NAME)
    if (await this.d.exists(target)) {
      if ((await this.phase()) === undefined) return useLegacy(`${target} 已被占用`)
      await this.repair(legacy, target)
    } else if (await this.d.exists(legacy)) {
      const why = await this.move(legacy, target).catch(errText)
      if (why !== undefined) return useLegacy(why)
      this.d.log(`[app 合并] 合并目录已从 ${legacy} 搬到 ${target}`)
    } else await this.save('pending')
    if ((await this.phase()) !== 'ready') {
      try {
        // 搬过来的依赖里可能写死了旧路径，也要重新初始化
        if (!(await this.d.ensure(MERGE_DIR_NAME))) await this.d.setup(target)
      } catch (e) {
        if (await this.d.exists(legacy)) return useLegacy(errText(e))
        throw e
      }
      await this.save('ready')
    }
    this.told = undefined
    return target
  }

  /** 搬不了时返回原因；原目录保持能用。 */
  private async move(legacy: string, target: string): Promise<string | undefined> {
    const st = await this.d.git(legacy, ['status', '--porcelain'])
    if (st.code !== 0) return `读不了 ${legacy} 的状态：${st.stderr.trim()}`
    if (st.stdout.trim() !== '') return '目录里有未提交的改动'
    const branch = (await this.d.git(legacy, ['branch', '--show-current'])).stdout.trim()
    if (taskOfReviewBranch(branch) !== undefined) return `还停在临时分支 ${branch} 上`
    const busy = await this.d.inUse(legacy)
    if (busy !== undefined) return busy
    const before = await this.phase()
    await this.save('pending')
    // 放开停靠分支：以后重建 reviewer 目录时要检出它
    const detached = await this.d.git(legacy, ['switch', '--quiet', '--detach'])
    const r = detached.code === 0 ? await this.d.git(this.d.repo(), ['worktree', 'move', legacy, target]) : detached
    if (r.code === 0) return undefined
    if (!(await this.d.exists(legacy)) && (await this.d.exists(target))) {
      await this.repair(legacy, target)
      return undefined
    }
    if (before === undefined) await rm(this.file, { force: true })
    return `搬到 ${target} 失败：${r.stderr.trim() || r.stdout.trim()}`
  }

  /** `git worktree move` 先改目录名、后改登记：两步之间退出时，按目录的实际位置补上登记。 */
  private async repair(legacy: string, target: string): Promise<void> {
    if ((await this.d.exists(legacy)) || !(await this.d.exists(target))) return
    const at = await real(target)
    const list = parseWorktreeList((await this.d.git(this.d.repo(), ['worktree', 'list', '--porcelain'])).stdout)
    for (const w of list) if ((await real(w.dir)) === at) return
    const r = await this.d.git(this.d.repo(), ['worktree', 'repair', target])
    this.d.log(`[app 合并] 补上合并目录 ${target} 的登记${r.code === 0 ? '' : `失败：${r.stderr.trim()}`}`)
  }

  private get file(): string {
    return join(this.d.dir, MERGE_DIR_FILE)
  }

  private async phase(): Promise<Phase | undefined> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
    return text.includes('"ready"') ? 'ready' : 'pending'
  }

  private save(phase: Phase): Promise<void> {
    return writeFileAtomic(this.file, `${JSON.stringify({ phase })}\n`)
  }
}
