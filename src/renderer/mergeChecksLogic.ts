import { normalizeMergeChecks, type MergeChecks } from '@shared/mergeChecks'

/** 合并检查表单（TK-421）：命令与 glob 都是「每行一条」的多行文本。 */
export interface MergeCheckTierForm {
  name: string
  /** glob，每行一条 */
  when: string
  /** 命令，每行一条；空 = 这一档不跑检查 */
  commands: string
}

export interface MergeChecksForm {
  /** 默认档命令，每行一条 */
  commands: string
  tiers: MergeCheckTierForm[]
  /** 批量检查（scope=batch，TK-438）命令，每行一条；空 = 没有批量检查 */
  batchCommands: string
  /** 批量检查的触发规则（glob），每行一条；空 = 每个任务都需要 */
  batchWhen: string
  notes: string
}

export const EMPTY_MERGE_CHECKS_FORM: MergeChecksForm = { commands: '', tiers: [], batchCommands: '', batchWhen: '', notes: '' }

export const EMPTY_TIER_FORM: MergeCheckTierForm = { name: '', when: '', commands: '' }

export function mergeChecksFormOf(mc: MergeChecks | undefined): MergeChecksForm {
  if (!mc) return { ...EMPTY_MERGE_CHECKS_FORM, tiers: [] }
  return {
    commands: mc.commands.join('\n'),
    tiers: (mc.tiers ?? []).map((t) => ({ name: t.name, when: t.when.join('\n'), commands: t.commands.join('\n') })),
    batchCommands: mc.batch?.commands.join('\n') ?? '',
    batchWhen: mc.batch?.when?.join('\n') ?? '',
    notes: mc.notes ?? ''
  }
}

function splitLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
}

export type MergeChecksParse = { ok: true; value: MergeChecks | undefined } | { ok: false; error: string }

/**
 * 表单 → 合并检查：空行忽略；完全空白的分档丢弃；全部为空 = 未设置（undefined）。
 * 其余规则（单行、条数、重名等）与主进程共用 normalizeMergeChecks。
 */
export function mergeChecksOfForm(f: MergeChecksForm): MergeChecksParse {
  const commands = splitLines(f.commands)
  const tiers = f.tiers
    .map((t) => ({ name: t.name.trim(), when: splitLines(t.when), commands: splitLines(t.commands) }))
    .filter((t) => t.name !== '' || t.when.length > 0 || t.commands.length > 0)
  const notes = f.notes.trim() === '' ? undefined : f.notes
  const batchCommands = splitLines(f.batchCommands)
  const batchWhen = splitLines(f.batchWhen)
  if (commands.length === 0 && tiers.length === 0 && batchCommands.length === 0 && batchWhen.length === 0 && notes === undefined) return { ok: true, value: undefined }
  if (commands.length === 0) return { ok: false, error: '合并检查：默认命令至少要有一条（不需要检查请把整节清空）' }
  if (batchCommands.length === 0 && batchWhen.length > 0) return { ok: false, error: '合并检查：填了批量检查的触发规则，但没有批量检查命令' }
  const batch = batchCommands.length > 0 ? { commands: batchCommands, ...(batchWhen.length > 0 ? { when: batchWhen } : {}) } : undefined
  try {
    return { ok: true, value: normalizeMergeChecks({ commands, ...(tiers.length > 0 ? { tiers } : {}), ...(batch ? { batch } : {}), ...(notes !== undefined ? { notes } : {}) }) }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** 两份合并检查是否相同（都按 normalizeMergeChecks 规整后比较；旧值不合法时视为不同）。 */
export function sameMergeChecks(a: MergeChecks | undefined, b: MergeChecks | undefined): boolean {
  const norm = (v: MergeChecks | undefined): string => {
    try {
      return JSON.stringify(normalizeMergeChecks(v) ?? null)
    } catch {
      return `invalid:${JSON.stringify(v)}`
    }
  }
  return norm(a) === norm(b)
}
