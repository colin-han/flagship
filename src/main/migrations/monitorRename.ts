import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { backupBeforeMigration } from './modelProviderRename'

/**
 * watcher → Monitor 改名的数据迁移（TK-293，D-56 补充）。幂等，改写前备份。
 * 迁移范围：
 * - project.json：`sessions[].kind: 'watcher'` → `'monitor'`；
 * - 项目数据目录：`watchers/` → `monitors/`、`watchers.lock` 随之去掉、每个 Monitor 目录里 `watcher.json` → `monitor.json`
 *   （新旧目录同时存在时以新目录为准，旧目录原样保留并返回说明）；
 * - events.jsonl：事件类型 `watcher_*` → `monitor_*`，`configTargets[].kind: 'watcher'` → `'monitor'`。
 * 会话名与 worktree 目录（如 `flagship-health-watcher`）不动。本文件与它的测试是仓库里唯一允许出现旧名 watcher 的地方。
 */

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** project.json 原始对象迁移（纯函数）。 */
export function migrateProjectKind(raw: unknown): { raw: unknown; changed: boolean } {
  if (!isRecord(raw) || !Array.isArray(raw['sessions'])) return { raw, changed: false }
  let changed = false
  const sessions = raw['sessions'].map((s: unknown) => {
    if (!isRecord(s) || s['kind'] !== 'watcher') return s
    changed = true
    return { ...s, kind: 'monitor' }
  })
  return changed ? { raw: { ...raw, sessions }, changed } : { raw, changed }
}

/** 单行事件迁移（纯函数）：返回新对象，没有改动返回 undefined。 */
export function migrateEventRaw(e: unknown): Record<string, unknown> | undefined {
  if (!isRecord(e)) return undefined
  let out: Record<string, unknown> | undefined
  const kind = e['kind']
  if (typeof kind === 'string' && kind.startsWith('watcher_')) out = { ...e, kind: `monitor_${kind.slice('watcher_'.length)}` }
  const targets = (out ?? e)['configTargets']
  if (Array.isArray(targets) && targets.some((t) => isRecord(t) && t['kind'] === 'watcher')) {
    out = { ...(out ?? e), configTargets: targets.map((t) => (isRecord(t) && t['kind'] === 'watcher' ? { ...t, kind: 'monitor' } : t)) }
  }
  return out
}

/** events.jsonl 迁移（同步）：有改动才备份并原子改写；返回改写的行数。 */
export function migrateEventsFile(file: string): number {
  if (!existsSync(file)) return 0
  const lines = readFileSync(file, 'utf8').split('\n')
  let changed = 0
  const out = lines.map((line) => {
    if (!line.includes('watcher')) return line
    try {
      const next = migrateEventRaw(JSON.parse(line))
      if (!next) return line
      changed++
      return JSON.stringify(next)
    } catch {
      return line
    }
  })
  if (changed === 0) return 0
  backupBeforeMigration(file)
  const tmp = `${file}.migrating`
  writeFileSync(tmp, out.join('\n'), 'utf8')
  renameSync(tmp, file)
  return changed
}

/** 项目数据目录迁移（同步）：返回人读的迁移说明（空 = 无需迁移）。 */
export function migrateMonitorDir(projectDir: string): string[] {
  const notes: string[] = []
  const oldDir = join(projectDir, 'watchers')
  const newDir = join(projectDir, 'monitors')
  if (existsSync(oldDir) && statSync(oldDir).isDirectory()) {
    if (existsSync(newDir)) notes.push('monitors/ 与旧的 watchers/ 同时存在：以 monitors/ 为准，旧目录原样保留未处理')
    else {
      renameSync(oldDir, newDir)
      notes.push('目录 watchers/ → monitors/')
    }
  }
  const oldLock = join(projectDir, 'watchers.lock')
  if (existsSync(oldLock) && !existsSync(join(projectDir, 'monitors.lock'))) renameSync(oldLock, join(projectDir, 'monitors.lock'))
  if (existsSync(newDir)) {
    for (const e of readdirSync(newDir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const oldCfg = join(newDir, e.name, 'watcher.json')
      const newCfg = join(newDir, e.name, 'monitor.json')
      if (!existsSync(oldCfg)) continue
      if (existsSync(newCfg)) continue
      copyFileSync(oldCfg, `${oldCfg}.bak-migrated`)
      renameSync(oldCfg, newCfg)
      notes.push(`${e.name}/watcher.json → monitor.json`)
    }
  }
  return notes
}

/** 打开项目前的一次性迁移入口：目录与事件流（project.json 在 ProjectStore 读取时迁移）。 */
export function migrateLegacyMonitorData(projectDir: string): string[] {
  const notes = migrateMonitorDir(projectDir)
  const n = migrateEventsFile(join(projectDir, 'events.jsonl'))
  if (n > 0) notes.push(`events.jsonl：${n} 条事件类型 watcher_* → monitor_*`)
  return notes
}
