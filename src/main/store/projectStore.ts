import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { AppPaths } from '../paths'
import { normalizeExtraPrompts } from '../../shared/extraPrompts'
import type { ProjectConfig, SessionConfig } from '../../shared/types'
import { withLock, writeFileAtomic } from './atomicFile'

const SLUG_RE = /^[a-z][a-z0-9-]{1,30}$/

export function validateSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new Error(`项目标识 "${slug}" 不合法：需以小写字母开头，仅含小写字母、数字、连字符，长度 2-31`)
  }
}

/** worktreeSetup 校验：命令非空单行，timeoutSec（若有）为 1-86400 的整数。 */
export function validateWorktreeSetup(setup: ProjectConfig['worktreeSetup']): void {
  if (setup === undefined) return
  if (typeof setup.command !== 'string' || setup.command.trim() === '') throw new Error('worktree 初始化命令不能为空')
  if (/[\r\n\0]/.test(setup.command)) throw new Error('worktree 初始化命令必须是单行')
  const t = setup.timeoutSec
  if (t !== undefined && (!Number.isInteger(t) || t < 1 || t > 86_400)) throw new Error('worktree 初始化超时必须是 1-86400 之间的整数（秒）')
}

export function defaultSessions(): SessionConfig[] {
  return [
    { role: 'triage', model: 'haiku', cwd: 'repo', envProfile: 'claude-official' },
    { role: 'architect', model: 'opus', cwd: 'worktree', envProfile: 'claude-official' },
    { role: 'worker-1', model: 'sonnet', cwd: 'worktree', envProfile: 'claude-official' },
    { role: 'reviewer', model: 'sonnet', cwd: 'integration', envProfile: 'claude-official' },
    { role: 'task-manager', model: 'haiku', cwd: 'repo', envProfile: 'claude-official' }
  ]
}

/** 已有项目打开时必须补齐的默认会话（旧项目创建时还没有这些角色）。 */
export const REQUIRED_DEFAULT_ROLES: readonly string[] = ['task-manager']

/** dev 版用 `-worktrees-dev`，避免与正式版共用 agent worktree。 */
export function defaultWorktreeRoot(repoPath: string, isDev = false): string {
  return join(dirname(repoPath), `${basename(repoPath)}-worktrees${isDev ? '-dev' : ''}`)
}

export class ProjectStore {
  constructor(private readonly paths: AppPaths) {}

  private configFile(slug: string): string {
    return join(this.paths.projectDir(slug), 'project.json')
  }

  async list(): Promise<ProjectConfig[]> {
    const root = join(this.paths.dataDir, 'projects')
    let entries: { name: string; isDirectory(): boolean }[]
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const slugs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
    const configs: ProjectConfig[] = []
    for (const slug of slugs) {
      const cfg = await this.get(slug)
      if (cfg) configs.push(cfg)
    }
    return configs
  }

  async get(slug: string): Promise<ProjectConfig | undefined> {
    const file = this.configFile(slug)
    let raw: string
    try {
      raw = await readFile(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw err
    }
    try {
      return JSON.parse(raw) as ProjectConfig
    } catch (err) {
      throw new Error(`解析项目配置文件失败 ${file}：${(err as Error).message}`, { cause: err })
    }
  }

  async save(cfg: ProjectConfig): Promise<void> {
    validateSlug(cfg.slug)
    await withLock(this.lockFile(cfg.slug), () => this.write(cfg))
  }

  /** 在锁内读-改-写项目配置（避免并发修改互相覆盖）；fn 返回新配置，slug 不得改变。 */
  async update(slug: string, fn: (cfg: ProjectConfig) => ProjectConfig): Promise<ProjectConfig> {
    validateSlug(slug)
    return withLock(this.lockFile(slug), async () => {
      const prev = await this.get(slug)
      if (!prev) throw new Error(`项目 ${slug} 不存在`)
      const next = fn(structuredClone(prev))
      if (next.slug !== slug) throw new Error(`不能修改项目标识（${slug} → ${next.slug}）`)
      await this.write(next)
      return next
    })
  }

  private lockFile(slug: string): string {
    return join(this.paths.projectDir(slug), 'project.lock')
  }

  private write(cfg: ProjectConfig): Promise<void> {
    validateWorktreeSetup(cfg.worktreeSetup)
    normalizeExtraPrompts(cfg.extraPrompts)
    return writeFileAtomic(this.configFile(cfg.slug), `${JSON.stringify(cfg, null, 2)}\n`)
  }
}
