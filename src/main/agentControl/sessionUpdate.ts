import type { AgentOp, JsonValue } from '../../shared/agentControl'
import { isWorker } from '../../shared/roles'
import type { WorkerTier } from '../../shared/dispatchRules'
import type { ModelSlot } from '../../shared/modelProfiles'
import type { SessionConfig } from '../../shared/types'
import type { SessionPatch } from '../project/workers'
import type { AgentToolHandler } from './agentControlService'

/**
 * R1 工具 `flagship_session_update`（TK-356 / TK-358）：会话显示名、context 上限、禁用 / 启用（可带自动恢复时间）、
 * 模型、Model Provider、Profile 槽位绑定、worker 档位。写入复用界面入口（updateSessionOnCtx / setDisabled）。
 */

export const SESSION_UPDATE_TOOL = 'flagship_session_update'

export interface SessionUpdateInput {
  displayName?: string
  /** null = 清除上限 */
  contextLimit?: number | null
  disabled?: boolean
  /** 禁用时的自动恢复时间（ISO）；缺省一直禁用到手动启用 */
  until?: string
  model?: string
  modelProvider?: string
  /** null = 写死模型（解除 Profile 槽位绑定） */
  profileSlot?: ModelSlot | null
  /** worker 档位；null = 清除（回到按模型自动推断） */
  tier?: WorkerTier | null
}

export interface SessionUpdateDeps {
  sessions: () => readonly SessionConfig[]
  /** 会话的显示：`W-2（W-M-1）`，没有编号的用会话名 */
  label: (role: string) => string
  /** 校验（不落盘），不合法抛错 */
  validate: (role: string, patch: SessionPatch) => Promise<void>
  update: (role: string, patch: SessionPatch) => Promise<void>
  setDisabled: (role: string, input: { disabled: boolean; until?: string }, actor: string) => Promise<void>
  now?: () => number
}

/** 禁用状态的可读值（比较与显示都用它）：启用 / 禁用（一直）/ 禁用到 <ISO> */
const ENABLED = '启用'
const DISABLED_FOREVER = '禁用（手动启用前一直禁用）'
const DISABLED_UNTIL = '禁用到 '

export function disabledValue(s: SessionConfig): string {
  if (!s.disabled) return ENABLED
  return s.disabled.until ? `${DISABLED_UNTIL}${s.disabled.until}` : DISABLED_FOREVER
}

function parseDisabledValue(v: JsonValue): { disabled: boolean; until?: string } {
  if (v === ENABLED) return { disabled: false }
  if (v === DISABLED_FOREVER) return { disabled: true }
  if (typeof v === 'string' && v.startsWith(DISABLED_UNTIL)) return { disabled: true, until: v.slice(DISABLED_UNTIL.length) }
  throw new Error(`无法识别的禁用状态：${JSON.stringify(v)}`)
}

const FIELD_LABEL: Record<string, string> = { displayName: '显示名', contextLimit: 'context 上限', disabled: '禁用状态', model: '模型', modelProvider: 'Model Provider', profileSlot: 'Profile 槽位', tier: '档位' }

function find(deps: SessionUpdateDeps, role: string): SessionConfig {
  const s = deps.sessions().find((x) => x.role === role)
  if (!s) throw new Error(`会话 ${role} 不属于本项目`)
  return s
}

/** 生成改动（只含真正变化的字段）；参数不合法时抛错，不进入确认。 */
export async function planSessionUpdate(deps: SessionUpdateDeps, role: string, input: SessionUpdateInput): Promise<AgentOp[]> {
  const s = find(deps, role)
  const ops: AgentOp[] = []
  const op = (field: string, before: JsonValue, after: JsonValue): void => {
    ops.push({ target: role, targetLabel: deps.label(role), field, fieldLabel: FIELD_LABEL[field] ?? field, before, after })
  }
  const patch: SessionPatch = {}
  if (input.displayName !== undefined) {
    const name = input.displayName.trim()
    if (name !== (s.displayName ?? '')) {
      patch.displayName = name
      op('displayName', s.displayName ?? null, name)
    }
  }
  if (input.contextLimit !== undefined && input.contextLimit !== (s.contextLimit ?? null)) {
    patch.contextLimit = input.contextLimit
    op('contextLimit', s.contextLimit ?? null, input.contextLimit)
  }
  if (input.model !== undefined && input.model.trim() !== s.model) {
    patch.model = input.model.trim()
    op('model', s.model, patch.model)
  }
  if (input.modelProvider !== undefined && input.modelProvider.trim() !== s.modelProvider) {
    patch.modelProvider = input.modelProvider.trim()
    op('modelProvider', s.modelProvider, patch.modelProvider)
  }
  if (input.profileSlot !== undefined && input.profileSlot !== (s.profileSlot ?? null)) {
    patch.profileSlot = input.profileSlot
    op('profileSlot', s.profileSlot ?? null, input.profileSlot)
  }
  if (input.tier !== undefined && input.tier !== (s.tier ?? null)) {
    patch.tier = input.tier
    op('tier', s.tier ?? null, input.tier)
  }
  if (input.until !== undefined && input.disabled !== true) throw new Error('until 只能与 disabled=true 一起使用')
  if (input.disabled !== undefined) {
    if (!isWorker(s)) throw new Error(`只有 worker 可以禁用 / 启用，${role} 不是 worker`)
    let after = ENABLED
    if (input.disabled) {
      if (input.until !== undefined) {
        const t = Date.parse(input.until)
        if (Number.isNaN(t) || t <= (deps.now ?? Date.now)()) throw new Error('until 必须是未来的有效时间（ISO 格式）')
        after = `${DISABLED_UNTIL}${new Date(t).toISOString()}`
      } else after = DISABLED_FOREVER
    }
    const before = disabledValue(s)
    if (after !== before) op('disabled', before, after)
  }
  if (ops.length === 0) throw new Error('没有任何改动（传入的值与当前值相同）')
  if (Object.keys(patch).length > 0) await deps.validate(role, patch)
  return ops
}

export function sessionUpdateHandler(deps: SessionUpdateDeps): AgentToolHandler {
  return {
    tool: SESSION_UPDATE_TOOL,
    read: async (op) => {
      const s = find(deps, op.target)
      if (op.field === 'displayName') return s.displayName ?? null
      if (op.field === 'contextLimit') return s.contextLimit ?? null
      if (op.field === 'disabled') return disabledValue(s)
      if (op.field === 'model') return s.model
      if (op.field === 'modelProvider') return s.modelProvider
      if (op.field === 'profileSlot') return s.profileSlot ?? null
      if (op.field === 'tier') return s.tier ?? null
      throw new Error(`未知字段 ${op.field}`)
    },
    write: async (op, value, actor) => {
      if (op.field === 'displayName') {
        if (typeof value !== 'string') throw new Error('显示名不能清空')
        await deps.update(op.target, { displayName: value })
      } else if (op.field === 'contextLimit') {
        if (value !== null && typeof value !== 'number') throw new Error('context 上限必须是数字或 null')
        await deps.update(op.target, { contextLimit: value })
      } else if (op.field === 'model' || op.field === 'modelProvider') {
        if (typeof value !== 'string' || value === '') throw new Error(`${op.fieldLabel}不能为空`)
        await deps.update(op.target, { [op.field]: value })
      } else if (op.field === 'profileSlot') {
        await deps.update(op.target, { profileSlot: value === null ? null : (value as ModelSlot) })
      } else if (op.field === 'tier') {
        await deps.update(op.target, { tier: value === null ? null : (value as WorkerTier) })
      } else if (op.field === 'disabled') {
        await deps.setDisabled(op.target, parseDisabledValue(value), actor)
      } else throw new Error(`未知字段 ${op.field}`)
    }
  }
}
