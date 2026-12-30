import { isWorkerTier, normalizeTier } from '../../shared/dispatchRules'
import { migrateProjectKind } from '../migrations/monitorRename'
import { normalizeIcon } from '../../shared/projectIcon'
import { readFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AppPaths } from '../paths'
import { normalizeExtraPrompts } from '../../shared/extraPrompts'
import { normalizeMergeChecks } from '../../shared/mergeChecks'
import type { ProjectConfig, SessionConfig } from '../../shared/types'
import { withLock, writeFileAtomic } from './atomicFile'
import { backupBeforeMigration, migrateProjectRaw } from '../migrations/modelProviderRename'
import { markStressMigrated, migrateProjectStress } from '../fullTest/stressMigration'
import { migrateWorkerIdentity } from '../../shared/workerIdentity'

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
    { role: 'triage', model: 'haiku', cwd: 'integration', modelProvider: 'claude-official' },
    { role: 'architect', model: 'opus', cwd: 'worktree', modelProvider: 'claude-official' },
    // 默认 5 个 worker（D-40 / TK-367）：1 个 H（opus）、2 个 M（sonnet）、2 个 L（haiku）；只写模型（档位另由模型推出），建好后不拉起（派单时唤醒）
    { role: 'worker-1', model: 'opus', cwd: 'worktree', modelProvider: 'claude-official' },
    { role: 'worker-2', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' },
    { role: 'worker-3', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' },
    { role: 'worker-4', model: 'haiku', cwd: 'worktree', modelProvider: 'claude-official' },
    { role: 'worker-5', model: 'haiku', cwd: 'worktree', modelProvider: 'claude-official' },
    // reviewer 在自己的 worktree 合并、验证，通过后由 app 快进主工作分支（TK-514）
    { role: 'reviewer', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' },
    { role: 'task-manager', model: 'haiku', cwd: 'integration', modelProvider: 'claude-official' }
  ]
}

/** 已有项目打开时必须补齐的默认会话（旧项目创建时还没有这些角色）。 */
export const REQUIRED_DEFAULT_ROLES: readonly string[] = ['task-manager']

/**
 * 默认 worktree 根目录：`~/.flagship/worktrees/<slug>`，与仓库目录解耦（不再落在仓库旁边）。
 * dev 版用 `~/.flagship/worktrees-dev/<slug>`，避免与正式版共用 agent worktree。
 */
export function defaultWorktreeRoot(slug: string, isDev = false, home = homedir()): string {
  return join(home, '.flagship', isDev ? 'worktrees-dev' : 'worktrees', slug)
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
      // env profile → Model Provider 改名迁移（TK-285）：先备份再原子改写，幂等
      const kindFixed = migrateProjectKind(JSON.parse(raw))
      const renamed = migrateProjectRaw(kindFixed.raw)
      // worker 编号 W-n + 显示名（D-56，TK-290）：有 nextWorkerId 即已迁移，之后只给缺编号的会话补号
      const identity = migrateWorkerIdentity(renamed.raw, { profileExists: (name) => this.profileExists(name) })
      // 压力段 → 全量测试（D-163）：命令原样带过来，每晚运行保持关闭
      const checks = migrateProjectStress(identity.raw)
      if (kindFixed.changed || renamed.changed || identity.changed || checks.changed) {
        if (checks.changed) await markStressMigrated(file)
        const backup = backupBeforeMigration(file)
        await writeFileAtomic(file, `${JSON.stringify(checks.raw, null, 2)}\n`)
        if (kindFixed.changed) console.log(`[迁移] ${file}：sessions[].kind 旧值 → 'monitor'（备份 ${backup}）`)
        if (renamed.changed) console.log(`[迁移] ${file}：sessions[].envProfile 已迁移为 modelProvider（备份 ${backup}）`)
        if (checks.changed) console.log(`[迁移] ${file}：压力段命令已改为全量测试命令（备份 ${backup}）`)
        if (identity.changed) {
          console.log(`[迁移] ${file}：worker 编号 / 显示名（D-56，备份 ${backup}）`)
          for (const n of identity.notes) console.log(`[迁移]   ${n}`)
        }
      }
      return this.sanitize(checks.raw as unknown as ProjectConfig, file)
    } catch (err) {
      throw new Error(`解析项目配置文件失败 ${file}：${(err as Error).message}`, { cause: err })
    }
  }

  /**
   * 读取时规整：
   * - icon 不合法（未知图标名 / 颜色）回退到默认图标并记 warn，不让一个坏字段挡住整个项目；
   * - worker 档位（D-40）：旧的 economy / standard / strong 迁成 L / M / H，认不出的去掉（回到按模型推断）；下次保存时写回。
   */
  private sanitize(cfg: ProjectConfig, file: string): ProjectConfig {
    const sessions = cfg.sessions.map((s) => {
      if (s.tier === undefined || isWorkerTier(s.tier)) return s
      const tier = normalizeTier(s.tier)
      const { tier: _old, ...rest } = s
      void _old
      return tier ? { ...rest, tier } : rest
    })
    const out = { ...cfg, sessions }
    if (out.icon === undefined) return out
    const { icon, warn } = normalizeIcon(out.icon)
    if (warn) console.warn(`[项目] ${file}：${warn}`)
    const { icon: _drop, ...rest } = out
    void _drop
    return icon ? { ...rest, icon } : rest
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

  /** 全局设置里是否有这个 Model Profile（迁移给没引用 Profile 的项目补 Claude Official 时用；读不到按不存在） */
  private profileExists(name: string): boolean {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(this.paths.dataDir, 'settings.json'), 'utf8'))
      const profiles = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['modelProfiles'] : undefined
      return typeof profiles === 'object' && profiles !== null && Object.prototype.hasOwnProperty.call(profiles, name)
    } catch {
      return false
    }
  }

  private lockFile(slug: string): string {
    return join(this.paths.projectDir(slug), 'project.lock')
  }

  private write(cfg: ProjectConfig): Promise<void> {
    if (cfg.icon !== undefined && normalizeIcon(cfg.icon).warn) throw new Error('项目图标不合法：图标名或颜色不在图标库 / 预设中')
    validateWorktreeSetup(cfg.worktreeSetup)
    normalizeExtraPrompts(cfg.extraPrompts)
    normalizeMergeChecks(cfg.mergeChecks)
    return writeFileAtomic(this.configFile(cfg.slug), `${JSON.stringify(cfg, null, 2)}\n`)
  }
}
