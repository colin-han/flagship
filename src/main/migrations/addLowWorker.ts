import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ProjectConfig, SessionConfig } from '../../shared/types'
import { internalRoleOf, nextWorkerIdOf } from '../../shared/workerIdentity'

/**
 * 一次性迁移（TK-369）：给每个未归档的已有项目补一个 L 档 worker「W-L-2」。
 * 新建项目的默认 worker 已改为 1H/2M/2L（TK-367），已有项目靠这个迁移补齐。
 * 只在 app 启动时跑一次；单个项目失败不影响其他项目，失败的项目留在标记文件的 pending 里，下次启动重试。
 */

export const LOW_WORKER_NAME = 'W-L-2'

/** 项目里没有 W-L-1 可参照时的 L 档默认值（与新建项目的 worker-4 一致）。 */
const LOW_DEFAULT = { model: 'haiku', modelProvider: 'claude-official' } as const

const sameName = (a: string | undefined, b: string): boolean => a !== undefined && a.toLowerCase() === b.toLowerCase()

/** 参照用的 W-L-1：显示名为 W-L-1 的会话；没有时取绑定 worker-low 槽位的第一个 worker。 */
function referenceOf(cfg: ProjectConfig): SessionConfig | undefined {
  return cfg.sessions.find((s) => sameName(s.displayName, 'W-L-1')) ?? cfg.sessions.find((s) => s.kind === 'worker' && s.profileSlot === 'worker-low')
}

/**
 * 计算要补的会话配置（纯函数）：归档项目、已有 W-L-2 的项目返回 undefined。
 * 配置与 W-L-1 一致（模型、provider、槽位、上下文上限），没有 W-L-1 用 L 档默认值（绑定 worker-low 槽位）。
 */
export function planLowWorker(cfg: ProjectConfig): SessionConfig | undefined {
  if (cfg.archived) return undefined
  if (cfg.sessions.some((s) => sameName(s.displayName, LOW_WORKER_NAME))) return undefined
  const ref = referenceOf(cfg)
  let id = nextWorkerIdOf(cfg)
  let role = internalRoleOf(id)
  // 极端情况：手工建过同名角色（w-n）——编号继续往后找，保证内部名不撞
  while (cfg.sessions.some((s) => s.role === role)) role = internalRoleOf(++id)
  return {
    role,
    model: ref?.model ?? LOW_DEFAULT.model,
    cwd: 'worktree',
    modelProvider: ref?.modelProvider ?? LOW_DEFAULT.modelProvider,
    kind: 'worker',
    workerId: id,
    displayName: LOW_WORKER_NAME,
    profileSlot: 'worker-low',
    ...(ref?.contextLimit !== undefined ? { contextLimit: ref.contextLimit } : {})
  }
}

/** 标记文件内容：done = 全部项目已处理；pending = 上次失败、待重试的项目。 */
export interface LowWorkerMarker {
  done: boolean
  pending?: string[]
}

export function readMarker(file: string): LowWorkerMarker | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof raw !== 'object' || raw === null) return undefined
    const r = raw as Record<string, unknown>
    const pending = Array.isArray(r['pending']) ? r['pending'].filter((p): p is string => typeof p === 'string') : undefined
    return { done: r['done'] === true, ...(pending ? { pending } : {}) }
  } catch {
    return undefined
  }
}

function writeMarker(file: string, m: LowWorkerMarker): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(m, null, 2)}\n`)
  renameSync(tmp, file)
}

export interface LowWorkerMigrationDeps {
  markerFile: string
  listProjects(): Promise<ProjectConfig[]>
  /** 对一个项目补 worker：返回补入的会话；已不需要（并发下已有 W-L-2 / 已归档）返回 undefined。失败抛错。 */
  addTo(slug: string): Promise<SessionConfig | undefined>
  log(text: string): void
}

export interface LowWorkerMigrationResult {
  ran: boolean
  added: string[]
  skipped: string[]
  failed: { slug: string; error: string }[]
}

/** 运行迁移（幂等）：标记 done 就什么都不做；否则逐个项目处理，失败的记入 pending。 */
export async function runLowWorkerMigration(deps: LowWorkerMigrationDeps): Promise<LowWorkerMigrationResult> {
  const result: LowWorkerMigrationResult = { ran: false, added: [], skipped: [], failed: [] }
  const marker = readMarker(deps.markerFile)
  if (marker?.done) return result
  result.ran = true
  const projects = await deps.listProjects()
  // 有 pending 说明上次只做了一部分：只重试失败的项目，不再扫描全部（避免对用户后来删除过 W-L-2 的项目重复添加）
  const targets = marker?.pending ? projects.filter((p) => marker.pending?.includes(p.slug)) : projects
  for (const p of targets) {
    if (planLowWorker(p) === undefined) {
      result.skipped.push(p.slug)
      continue
    }
    try {
      const added = await deps.addTo(p.slug)
      if (added) result.added.push(p.slug)
      else result.skipped.push(p.slug)
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      result.failed.push({ slug: p.slug, error })
      deps.log(`[迁移] 给项目 ${p.slug} 添加 ${LOW_WORKER_NAME} 失败，下次启动重试：${error}`)
    }
  }
  const pending = result.failed.map((f) => f.slug)
  writeMarker(deps.markerFile, pending.length === 0 ? { done: true } : { done: false, pending })
  deps.log(`[迁移] 添加 ${LOW_WORKER_NAME}：新增 ${result.added.length} 个项目（${result.added.join('、') || '无'}），跳过 ${result.skipped.length} 个，失败 ${result.failed.length} 个`)
  return result
}
