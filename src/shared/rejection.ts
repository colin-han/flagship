import type { RejectionReason } from './types'

export const REJECTION_REASONS: readonly RejectionReason[] = ['conflict', 'checks_failed', 'other']
/** 检查输出最多保留的字符数（取尾部）。 */
export const CHECK_OUTPUT_MAX = 8000

/** 未指定 reason 时：带冲突文件为 conflict，否则 other。 */
export function resolveRejectionReason(reason: RejectionReason | undefined, conflicts: readonly string[] | undefined): RejectionReason {
  if (reason !== undefined) return reason
  return conflicts !== undefined && conflicts.length > 0 ? 'conflict' : 'other'
}

/** 检查输出只保留尾部（失败原因通常在末尾）。 */
export function truncateCheckOutput(output: string): string {
  if (output.length <= CHECK_OUTPUT_MAX) return output
  return `…（已截断，仅保留末尾 ${CHECK_OUTPUT_MAX} 字符）\n${output.slice(-CHECK_OUTPUT_MAX)}`
}

export const REJECTION_LABEL: Record<RejectionReason, string> = {
  conflict: '冲突',
  checks_failed: '检查失败',
  other: '其他'
}
