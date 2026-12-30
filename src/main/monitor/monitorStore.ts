import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MonitorConfig, MonitorFileKind, MonitorHistoryEntry } from '../../shared/monitor'
import { withLock, writeFileAtomic } from '../store/atomicFile'
import { backupBeforeMigration } from '../migrations/modelProviderRename'
import { assignMonitorIdentities, nextMonitorId } from '../../shared/monitorIdentity'

export type { MonitorConfig, MonitorFileKind, MonitorHistoryEntry }

export const MONITOR_DEFAULTS = { debounceSec: 30, minIntervalSec: 120, maxBatchLines: 500 } as const

export interface MonitorFiles {
  config: MonitorConfig
  script: string
  instructions: string
}

const FILE_OF: Record<MonitorFileKind, string> = { script: 'watch.sh', instructions: 'instructions.md' }

export interface MonitorUpdate {
  script?: string
  instructions?: string
  enabled?: boolean
  debounceSec?: number
  minIntervalSec?: number
  maxBatchLines?: number
}

export interface MonitorUpdateResult {
  config: MonitorConfig
  scriptChanged: boolean
  instructionsChanged: boolean
  /** 人读的改动摘要（含 diff 摘要），用于时间线 */
  summary: string[]
}

const stamp = (d: Date): string => d.toISOString().replace(/[-:.]/g, '')

/** 行级 diff 摘要：`+a/-b 行`，附最多 3 行变化内容。 */
export function diffSummary(before: string, after: string): string {
  const count = (text: string): Map<string, number> => {
    const m = new Map<string, number>()
    for (const l of text.split('\n')) m.set(l, (m.get(l) ?? 0) + 1)
    return m
  }
  const a = count(before)
  const b = count(after)
  const added: string[] = []
  const removed: string[] = []
  for (const [l, n] of b) for (let i = (a.get(l) ?? 0); i < n; i++) added.push(l)
  for (const [l, n] of a) for (let i = (b.get(l) ?? 0); i < n; i++) removed.push(l)
  const show = (ls: string[], sign: string): string[] => ls.filter((l) => l.trim() !== '').slice(0, 3).map((l) => `${sign} ${l.trim().slice(0, 80)}`)
  const lines = [...show(removed, '-'), ...show(added, '+')]
  return `+${added.length}/-${removed.length} 行${lines.length > 0 ? `：${lines.join(' ｜ ')}` : ''}`
}

/**
 * `projects/<slug>/monitors/<name>/` 的文件存取：watch.sh、instructions.md、monitor.json，
 * 每次改动把旧版本留在 history/（带时间戳），供回退与对比。所有写入在 `monitors.lock` 内串行。
 */
export class MonitorStore {
  private readonly root: string
  private readonly lockFile: string

  constructor(
    projectDir: string,
    private readonly clock: () => Date = () => new Date()
  ) {
    this.root = join(projectDir, 'monitors')
    this.lockFile = join(projectDir, 'monitors.lock')
  }

  dir(name: string): string {
    return join(this.root, name)
  }
  scriptPath(name: string): string {
    return join(this.dir(name), FILE_OF.script)
  }
  instructionsPath(name: string): string {
    return join(this.dir(name), FILE_OF.instructions)
  }

  async names(): Promise<string[]> {
    try {
      return (await readdir(this.root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
  }

  async exists(name: string): Promise<boolean> {
    return (await this.names()).includes(name)
  }

  async get(name: string): Promise<MonitorFiles> {
    try {
      const [config, script, instructions] = await Promise.all([
        readFile(join(this.dir(name), 'monitor.json'), 'utf8').then((t) => JSON.parse(t) as MonitorConfig),
        readFile(this.scriptPath(name), 'utf8'),
        readFile(this.instructionsPath(name), 'utf8')
      ])
      return { config, script, instructions }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`monitor ${name} 不存在`, { cause: err })
      throw err
    }
  }

  async list(opts: { includeArchived?: boolean } = {}): Promise<Array<{ name: string } & MonitorFiles>> {
    const all = await Promise.all((await this.names()).map(async (name) => ({ name, ...(await this.get(name)) })))
    return all.filter((w) => opts.includeArchived === true || !w.config.archived)
  }

  private async saveConfig(name: string, config: MonitorConfig): Promise<void> {
    await writeFileAtomic(join(this.dir(name), 'monitor.json'), `${JSON.stringify(config, null, 2)}\n`)
  }

  /** 新建（目录已存在——含已归档——时拒绝）；approved=false，待用户批准。 */
  async create(
    name: string,
    input: { script: string; instructions: string; createdBy: string; monitorId?: number; displayName?: string; debounceSec?: number; minIntervalSec?: number; maxBatchLines?: number; approved?: boolean }
  ): Promise<MonitorConfig> {
    return withLock(this.lockFile, async () => {
      if (await this.exists(name)) throw new Error(`monitor ${name} 已存在（含已归档的）`)
      const now = this.clock().toISOString()
      const config: MonitorConfig = {
        ...(input.monitorId !== undefined ? { monitorId: input.monitorId } : {}),
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        enabled: true,
        approved: input.approved ?? false,
        debounceSec: input.debounceSec ?? MONITOR_DEFAULTS.debounceSec,
        minIntervalSec: input.minIntervalSec ?? MONITOR_DEFAULTS.minIntervalSec,
        maxBatchLines: input.maxBatchLines ?? MONITOR_DEFAULTS.maxBatchLines,
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now
      }
      checkThrottle(config)
      await mkdir(join(this.dir(name), 'history'), { recursive: true })
      await writeFileAtomic(this.scriptPath(name), input.script.endsWith('\n') ? input.script : `${input.script}\n`)
      await writeFileAtomic(this.instructionsPath(name), input.instructions.endsWith('\n') ? input.instructions : `${input.instructions}\n`)
      await this.saveConfig(name, config)
      return config
    })
  }

  /**
   * Monitor 编号迁移（D-56，TK-293）：给没有 monitorId 的 Monitor（含已归档）按创建时间分配 M-n，现有名字作为显示名。
   * 幂等；改写 monitor.json 前先备份为 `monitor.json.bak-<时间>`。返回迁移说明（空 = 无需迁移）。
   */
  async migrateIdentities(): Promise<string[]> {
    return withLock(this.lockFile, async () => {
      const all = await Promise.all((await this.names()).map(async (name) => ({ name, config: (await this.get(name)).config })))
      const plan = assignMonitorIdentities(all)
      const notes: string[] = []
      for (const [name, id] of plan) {
        const cur = all.find((x) => x.name === name)?.config as MonitorConfig
        backupBeforeMigration(join(this.dir(name), 'monitor.json'), this.clock())
        await this.saveConfig(name, { ...cur, monitorId: id.monitorId, displayName: id.displayName })
        notes.push(`${name} → M-${id.monitorId}`)
      }
      return notes
    })
  }

  /** 下一个可分配的 Monitor 编号（含已归档，不复用）。 */
  async nextMonitorId(): Promise<number> {
    return nextMonitorId(await Promise.all((await this.names()).map(async (name) => ({ config: (await this.get(name)).config }))))
  }

  /** 改显示名（不检查引用、不要求唯一；已归档的也允许改，便于整理）。返回新旧显示名。 */
  async rename(name: string, displayName: string): Promise<{ config: MonitorConfig; before: string }> {
    return withLock(this.lockFile, async () => {
      const cur = await this.get(name)
      const before = cur.config.displayName ?? name
      if (before === displayName) return { config: cur.config, before }
      const config = { ...cur.config, displayName, updatedAt: this.clock().toISOString() }
      await this.saveConfig(name, config)
      return { config, before }
    })
  }

  /** 记下已告诉用户的迁移说明（不算配置改动，不影响批准）；和上次相同返回 false。 */
  async setWorkdirNote(name: string, note: string): Promise<boolean> {
    return withLock(this.lockFile, async () => {
      const cur = await this.get(name)
      if (cur.config.workdirNote === note) return false
      await this.saveConfig(name, { ...cur.config, workdirNote: note })
      return true
    })
  }

  /** 改脚本 / 处理要求 / 启停 / 节流参数；脚本与处理要求的旧版本写入 history。 */
  async update(name: string, patch: MonitorUpdate): Promise<MonitorUpdateResult> {
    return withLock(this.lockFile, async () => {
      const cur = await this.get(name)
      if (cur.config.archived) throw new Error(`monitor ${name} 已归档，不能修改`)
      const summary: string[] = []
      const next: MonitorConfig = { ...cur.config }
      const now = this.clock()
      const result = { scriptChanged: false, instructionsChanged: false }
      const writeText = async (kind: MonitorFileKind, before: string, after: string | undefined, label: string): Promise<boolean> => {
        if (after === undefined) return false
        const text = after.endsWith('\n') ? after : `${after}\n`
        if (text === before) return false
        await writeFile(join(this.dir(name), 'history', `${FILE_OF[kind]}.${stamp(now)}`), before)
        await writeFileAtomic(join(this.dir(name), FILE_OF[kind]), text)
        summary.push(`${label} ${diffSummary(before, text)}`)
        return true
      }
      result.scriptChanged = await writeText('script', cur.script, patch.script, '脚本')
      result.instructionsChanged = await writeText('instructions', cur.instructions, patch.instructions, '处理要求')
      const setNum = (key: 'debounceSec' | 'minIntervalSec' | 'maxBatchLines', label: string): void => {
        const v = patch[key]
        if (v !== undefined && v !== next[key]) {
          summary.push(`${label} ${next[key]} → ${v}`)
          next[key] = v
        }
      }
      setNum('debounceSec', 'debounceSec')
      setNum('minIntervalSec', 'minIntervalSec')
      setNum('maxBatchLines', 'maxBatchLines')
      checkThrottle(next)
      // 安全：脚本是会被执行的代码，任何改动都使既有批准失效（agent 经 monitor_update 改脚本不能绕过用户审核）；处理要求只是文本，不影响批准
      if (result.scriptChanged && next.approved) {
        next.approved = false
        summary.push('脚本已变更，批准失效，需用户重新批准后才会运行')
      }
      if (patch.enabled !== undefined && patch.enabled !== next.enabled) {
        next.enabled = patch.enabled
        summary.push(patch.enabled ? '启用' : '停用')
      }
      if (summary.length > 0) {
        next.updatedAt = now.toISOString()
        await this.saveConfig(name, next)
      }
      return { config: next, ...result, summary }
    })
  }

  async approve(name: string): Promise<MonitorConfig> {
    return withLock(this.lockFile, async () => {
      const cur = await this.get(name)
      if (cur.config.archived) throw new Error(`monitor ${name} 已归档，不能批准`)
      if (cur.config.approved) return cur.config
      const config = { ...cur.config, approved: true, updatedAt: this.clock().toISOString() }
      await this.saveConfig(name, config)
      return config
    })
  }

  /** 归档：停用并标记 archived，文件保留。 */
  async archive(name: string): Promise<MonitorConfig> {
    return withLock(this.lockFile, async () => {
      const cur = await this.get(name)
      if (cur.config.archived) return cur.config
      const config = { ...cur.config, enabled: false, archived: true, updatedAt: this.clock().toISOString() }
      await this.saveConfig(name, config)
      return config
    })
  }

  async history(name: string): Promise<MonitorHistoryEntry[]> {
    let files: string[]
    try {
      files = await readdir(join(this.dir(name), 'history'))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const out: MonitorHistoryEntry[] = []
    for (const f of files) {
      const m = /^(watch\.sh|instructions\.md)\.(\d{8}T\d+Z)$/.exec(f)
      if (m) out.push({ kind: m[1] === 'watch.sh' ? 'script' : 'instructions', version: m[2] })
    }
    return out.sort((a, b) => b.version.localeCompare(a.version))
  }

  async readHistory(name: string, kind: MonitorFileKind, version: string): Promise<string> {
    if (!/^\d{8}T\d+Z$/.test(version)) throw new Error(`版本号不合法：${version}`)
    try {
      return await readFile(join(this.dir(name), 'history', `${FILE_OF[kind]}.${version}`), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`没有 ${name} 的 ${FILE_OF[kind]} 历史版本 ${version}`, { cause: err })
      throw err
    }
  }
}

function checkThrottle(c: Pick<MonitorConfig, 'debounceSec' | 'minIntervalSec' | 'maxBatchLines'>): void {
  const bad = (k: string, min: number): never => {
    throw new Error(`${k} 必须是不小于 ${min} 的整数`)
  }
  if (!Number.isInteger(c.debounceSec) || c.debounceSec < 1) bad('debounceSec', 1)
  if (!Number.isInteger(c.minIntervalSec) || c.minIntervalSec < 0) bad('minIntervalSec', 0)
  if (!Number.isInteger(c.maxBatchLines) || c.maxBatchLines < 1) bad('maxBatchLines', 1)
}
