import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { AppPaths } from '../paths'
import type { ProjectConfig, SessionConfig } from '../../shared/types'
import { withLock, writeFileAtomic } from './atomicFile'

const SLUG_RE = /^[a-z][a-z0-9-]{1,30}$/

export function validateSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new Error(`项目标识 "${slug}" 不合法：需以小写字母开头，仅含小写字母、数字、连字符，长度 2-31`)
  }
}

export function defaultSessions(): SessionConfig[] {
  return [
    { role: 'triage', model: 'haiku', cwd: 'repo', envProfile: 'claude-official' },
    { role: 'architect', model: 'opus', cwd: 'worktree', envProfile: 'claude-official' },
    { role: 'worker-1', model: 'sonnet', cwd: 'worktree', envProfile: 'claude-official' },
    { role: 'reviewer', model: 'sonnet', cwd: 'integration', envProfile: 'claude-official' }
  ]
}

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
    const dir = this.paths.projectDir(cfg.slug)
    await withLock(join(dir, 'project.lock'), () =>
      writeFileAtomic(this.configFile(cfg.slug), `${JSON.stringify(cfg, null, 2)}\n`)
    )
  }
}
