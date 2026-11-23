import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { migrateProjectRaw } from './modelProviderRename'

/**
 * 槽位 modelProvider 改为必填的数据迁移（TK-288，用户 2026-11-23 补充）：
 * 已有 Profile 里没填 modelProvider 的槽位（旧语义 = 沿用会话自身 provider）：
 * - 所有引用该 Profile 的项目里、绑定该槽位的会话都用同一个 provider → 填它，保证现有会话行为不变；
 * - 不一致或没有会话绑定 → 填 claude-official（不一致时在 notes 里列出受影响的会话，由调用方写日志）。
 * 纯函数；幂等（已填的槽位不动）。
 */

const FALLBACK = 'claude-official'
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** 迁移需要的项目信息（来自 project.json）。 */
export interface ProjectSlotInfo {
  slug: string
  modelProfile?: string
  sessions: Array<{ role: string; modelProvider?: string; profileSlot?: string }>
}

export function migrateSlotProviders(raw: Record<string, unknown>, projects: readonly ProjectSlotInfo[]): { raw: Record<string, unknown>; changed: boolean; notes: string[] } {
  const profiles = raw['modelProfiles']
  if (!isRecord(profiles)) return { raw, changed: false, notes: [] }
  const notes: string[] = []
  let changed = false
  const out: Record<string, unknown> = {}
  for (const [name, slots] of Object.entries(profiles)) {
    if (!isRecord(slots)) {
      out[name] = slots
      continue
    }
    const newSlots: Record<string, unknown> = {}
    for (const [slot, spec] of Object.entries(slots)) {
      const missing = isRecord(spec) && (typeof spec['modelProvider'] !== 'string' || spec['modelProvider'].trim() === '')
      if (!isRecord(spec) || !missing) {
        newSlots[slot] = spec
        continue
      }
      const users = projects.filter((p) => p.modelProfile === name).flatMap((p) => p.sessions.filter((s) => s.profileSlot === slot).map((s) => ({ label: `${p.slug}/${s.role}`, provider: s.modelProvider ?? FALLBACK })))
      const distinct = [...new Set(users.map((u) => u.provider))]
      const provider = distinct.length === 1 ? distinct[0] : FALLBACK
      if (distinct.length > 1) notes.push(`Profile ${name} 槽位 ${slot}：引用它的会话 provider 不一致（${users.map((u) => `${u.label}=${u.provider}`).join('、')}），已填 ${FALLBACK}`)
      newSlots[slot] = { ...spec, modelProvider: provider }
      changed = true
    }
    out[name] = newSlots
  }
  return changed ? { raw: { ...raw, modelProfiles: out }, changed, notes } : { raw, changed, notes }
}

/** 同步读取数据目录下所有项目的 project.json（启动早期用；坏文件跳过；旧键 envProfile 在内存里先按改名迁移）。 */
export function readProjectSlotInfos(dataDir: string): ProjectSlotInfo[] {
  const root = join(dataDir, 'projects')
  let slugs: string[]
  try {
    slugs = readdirSync(root)
  } catch {
    return []
  }
  const out: ProjectSlotInfo[] = []
  for (const slug of slugs) {
    try {
      const parsed = migrateProjectRaw(JSON.parse(readFileSync(join(root, slug, 'project.json'), 'utf8'))).raw
      if (!isRecord(parsed) || !Array.isArray(parsed['sessions'])) continue
      out.push({
        slug,
        ...(typeof parsed['modelProfile'] === 'string' ? { modelProfile: parsed['modelProfile'] } : {}),
        sessions: parsed['sessions'].filter(isRecord).map((s) => ({
          role: String(s['role'] ?? ''),
          ...(typeof s['modelProvider'] === 'string' ? { modelProvider: s['modelProvider'] } : {}),
          ...(typeof s['profileSlot'] === 'string' ? { profileSlot: s['profileSlot'] } : {})
        }))
      })
    } catch {
      /* 没有 / 损坏的项目配置：跳过 */
    }
  }
  return out
}
