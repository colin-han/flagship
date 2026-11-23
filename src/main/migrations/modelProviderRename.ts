import { copyFileSync } from 'node:fs'

/**
 * env profile → Model Provider 改名的数据迁移（TK-285，D-53）：纯函数 + 备份文件名。
 * 迁移范围：settings.json 的 `envProfiles` → `modelProviders`、`modelProfiles.*.*.envProfile` → `modelProvider`；
 * project.json 里 `sessions[].envProfile` → `modelProvider`。新旧键同时存在时以新键为准（旧键直接丢弃）。幂等：已迁移的数据原样返回。
 * 本文件是除 MCP 别名外唯一允许出现旧名 `envProfile` 的地方。
 */

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** 把 obj 里的旧键 old 改名为 next；新键已存在则丢弃旧键。返回 [新对象, 是否有改动]。 */
function renameKey(obj: Record<string, unknown>, old: string, next: string): [Record<string, unknown>, boolean] {
  if (!Object.hasOwn(obj, old)) return [obj, false]
  const { [old]: legacy, ...rest } = obj
  return [Object.hasOwn(obj, next) ? rest : { ...rest, [next]: legacy }, true]
}

/** settings.json 原始对象迁移。 */
export function migrateSettingsRaw(raw: Record<string, unknown>): { raw: Record<string, unknown>; changed: boolean } {
  let [out, changed] = renameKey(raw, 'envProfiles', 'modelProviders')
  const profiles = out['modelProfiles']
  if (isRecord(profiles)) {
    const next: Record<string, unknown> = {}
    let slotChanged = false
    for (const [name, slots] of Object.entries(profiles)) {
      if (!isRecord(slots)) {
        next[name] = slots
        continue
      }
      const newSlots: Record<string, unknown> = {}
      for (const [slot, spec] of Object.entries(slots)) {
        if (!isRecord(spec)) {
          newSlots[slot] = spec
          continue
        }
        const [s, c] = renameKey(spec, 'envProfile', 'modelProvider')
        newSlots[slot] = s
        slotChanged ||= c
      }
      next[name] = newSlots
    }
    if (slotChanged) {
      out = { ...out, modelProfiles: next }
      changed = true
    }
  }
  return { raw: out, changed }
}

/** project.json 原始对象迁移。 */
export function migrateProjectRaw(raw: unknown): { raw: unknown; changed: boolean } {
  if (!isRecord(raw) || !Array.isArray(raw['sessions'])) return { raw, changed: false }
  let changed = false
  const sessions = raw['sessions'].map((s: unknown) => {
    if (!isRecord(s)) return s
    const [n, c] = renameKey(s, 'envProfile', 'modelProvider')
    changed ||= c
    return n
  })
  return changed ? { raw: { ...raw, sessions }, changed } : { raw, changed }
}

/** 迁移前备份：`<file>.bak-<时间>`（同步，返回备份路径）。 */
export function backupBeforeMigration(file: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const dest = `${file}.bak-${stamp}`
  copyFileSync(file, dest)
  return dest
}
