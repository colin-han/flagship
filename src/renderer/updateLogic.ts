import type { UpdateStatus } from '@shared/ipc'

/** 横幅提示文案。 */
export function updateBannerText(status: UpdateStatus): string {
  return `${status.branch} 有 ${status.behind} 个新提交，可安装新版本`
}

export type InstallPhase =
  | { kind: 'idle' }
  | { kind: 'installing' }
  | { kind: 'done'; logFile: string }
  | { kind: 'failed'; error: string; logFile?: string }

export const IDLE: InstallPhase = { kind: 'idle' }

/** 安装结果 → 横幅阶段；取消回到 idle（不做任何事）。 */
export function phaseAfterInstall(outcome: { status: 'cancelled' } | { status: 'done'; logFile: string } | { status: 'failed'; error: string; logFile?: string }): InstallPhase {
  if (outcome.status === 'cancelled') return IDLE
  if (outcome.status === 'done') return { kind: 'done', logFile: outcome.logFile }
  return { kind: 'failed', error: outcome.error, logFile: outcome.logFile }
}
