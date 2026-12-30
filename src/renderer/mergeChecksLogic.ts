import { DEFAULT_NIGHTLY_AT } from '@shared/fullTest'
import { normalizeMergeChecks, type MergeChecks } from '@shared/mergeChecks'
import type { ModelSlot } from '@shared/modelProfiles'
import { DEFAULT_VERIFY_SLOT } from '@shared/verify'

/** 合并检查表单（TK-421）：命令与 glob 都是「每行一条」的多行文本。 */
export interface MergeCheckTierForm {
  name: string
  /** glob，每行一条 */
  when: string
  /** 命令，每行一条；空 = 这一档不跑检查 */
  commands: string
}

export interface FullTestCommandForm {
  run: string
  /** 只重跑失败的测试；空 = 重跑整条命令 */
  retry: string
}

export interface VerifyGroupForm {
  name: string
  /** glob，每行一条 */
  files: string
  run: string
}

export interface MergeChecksForm {
  /** 默认档命令，每行一条 */
  commands: string
  tiers: MergeCheckTierForm[]
  /** 全量测试命令；没有 = 不跑全量测试 */
  full: FullTestCommandForm[]
  nightly: boolean
  nightlyAt: string
  autoRelease: boolean
  /** 合并前验证 */
  verify: boolean
  verifyRequired: string
  verifyGroups: VerifyGroupForm[]
  verifyReference: string
  verifySlot: ModelSlot
  notes: string
  /** 直改检查命令，每行一条（D-122） */
  quickCommands: string
  quickTestCommand: string
  /** 单元测试文件规则（glob），每行一条；空 = 常见写法 */
  quickTestFiles: string
}

export const EMPTY_MERGE_CHECKS_FORM: MergeChecksForm = { commands: '', tiers: [], full: [], nightly: false, nightlyAt: DEFAULT_NIGHTLY_AT, autoRelease: false, verify: false, verifyRequired: '', verifyGroups: [], verifyReference: '', verifySlot: DEFAULT_VERIFY_SLOT, notes: '', quickCommands: '', quickTestCommand: '', quickTestFiles: '' }

export const EMPTY_TIER_FORM: MergeCheckTierForm = { name: '', when: '', commands: '' }

export function mergeChecksFormOf(mc: MergeChecks | undefined): MergeChecksForm {
  if (!mc) return { ...EMPTY_MERGE_CHECKS_FORM, tiers: [], full: [], verifyGroups: [] }
  return {
    commands: mc.commands.join('\n'),
    tiers: (mc.tiers ?? []).map((t) => ({ name: t.name, when: t.when.join('\n'), commands: t.commands.join('\n') })),
    full: (mc.full?.commands ?? []).map((c) => ({ run: c.run, retry: c.retry ?? '' })),
    nightly: mc.full?.nightly === true,
    nightlyAt: mc.full?.nightlyAt ?? DEFAULT_NIGHTLY_AT,
    autoRelease: mc.full?.autoRelease === true,
    verify: mc.verify?.enabled === true,
    verifyRequired: mc.verify?.required.join('\n') ?? '',
    verifyGroups: (mc.verify?.groups ?? []).map((g) => ({ name: g.name, files: g.files.join('\n'), run: g.run })),
    verifyReference: mc.verify?.reference ?? '',
    verifySlot: mc.verify?.slot ?? DEFAULT_VERIFY_SLOT,
    notes: mc.notes ?? '',
    quickCommands: mc.quick?.commands?.join('\n') ?? '',
    quickTestCommand: mc.quick?.testCommand ?? '',
    quickTestFiles: mc.quick?.testFiles?.join('\n') ?? ''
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
  const fullCommands = f.full.map((c) => ({ run: c.run.trim(), retry: c.retry.trim() })).filter((c) => c.run !== '' || c.retry !== '')
  if (fullCommands.some((c) => c.run === '')) return { ok: false, error: '全量测试：填了重跑命令的，也要填运行的命令' }
  const full = fullCommands.length > 0 ? { commands: fullCommands, nightly: f.nightly, nightlyAt: f.nightlyAt, autoRelease: f.nightly && f.autoRelease } : undefined
  const groups = f.verifyGroups.map((g) => ({ name: g.name.trim(), files: splitLines(g.files), run: g.run.trim() })).filter((g) => g.name !== '' || g.files.length > 0 || g.run !== '')
  const required = splitLines(f.verifyRequired)
  const reference = f.verifyReference.trim()
  const verify =
    f.verify || groups.length > 0 || required.length > 0 || reference !== ''
      ? { ...(f.verify ? { enabled: true } : {}), required, groups, ...(reference !== '' ? { reference } : {}), ...(f.verifySlot !== DEFAULT_VERIFY_SLOT ? { slot: f.verifySlot } : {}) }
      : undefined
  const quickRaw = { commands: splitLines(f.quickCommands), testCommand: f.quickTestCommand.trim(), testFiles: splitLines(f.quickTestFiles) }
  const quick = quickRaw.commands.length > 0 || quickRaw.testCommand !== '' || quickRaw.testFiles.length > 0 ? quickRaw : undefined
  const noMerge = commands.length === 0 && tiers.length === 0 && notes === undefined && !verify
  if (noMerge && !quick && !full) return { ok: true, value: undefined }
  if (commands.length === 0 && !noMerge) return { ok: false, error: '合并检查：默认命令至少要有一条（不需要检查请把默认命令、分档、合并前验证和补充说明都清空）' }
  try {
    return { ok: true, value: normalizeMergeChecks({ commands, ...(tiers.length > 0 ? { tiers } : {}), ...(full ? { full } : {}), ...(verify ? { verify } : {}), ...(notes !== undefined ? { notes } : {}), ...(quick ? { quick } : {}) }) }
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
