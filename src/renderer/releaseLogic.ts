import type { PushResult, ReleaseLevel, ReleaseState } from '@shared/ipc'

export const RELEASE_LEVELS: readonly ReleaseLevel[] = ['patch', 'minor', 'major']
export const DEFAULT_LEVEL: ReleaseLevel = 'patch'

export type ReleaseAction = 'view' | 'release' | 'retry' | 'dismiss'

export interface ReleaseBannerInfo {
  tone: 'info' | 'error'
  text: string
  logFile?: string
  actions: ReleaseAction[]
  /** 是否显示版本级别选择 */
  levelPicker: boolean
}

/** 发布状态 → 横幅内容；idle 不显示。 */
export function describeRelease(state: ReleaseState): ReleaseBannerInfo | null {
  switch (state.phase) {
    case 'idle':
      return null
    case 'available':
      return {
        tone: 'info',
        text: `${state.branch} 比 ${state.releaseBranch} 多 ${state.ahead} 个提交，可发布`,
        actions: ['view', 'release'],
        levelPicker: true
      }
    case 'releasing':
      return { tone: 'info', text: `正在发布（${state.level}）：合并、升版本号、运行检查…`, logFile: state.logFile, actions: [], levelPicker: false }
    case 'done':
      return { tone: 'info', text: `已发布 v${state.version}，app 将自动更新${developSyncText(state.developSync)}${pushText(state.push)}`, logFile: state.logFile, actions: ['dismiss'], levelPicker: false }
    case 'failed':
      return { tone: 'error', text: `发布失败（发布分支未改动）：${state.error}`, logFile: state.logFile, actions: ['retry', 'dismiss'], levelPicker: true }
  }
}

/** 发布完成提示里 develop 同步结果的文案（旧脚本没有结果时为空）。 */
export function developSyncText(s: { status: 'synced' | 'unsynced' | 'skipped'; reason?: string } | undefined): string {
  if (!s) return ''
  if (s.status === 'synced') return '；develop 已同步到 main'
  if (s.status === 'skipped') return '；develop 未同步（已跳过）'
  return `；⚠ develop 未同步：${s.reason ?? '原因未知'}`
}

/** 发布完成提示里推送结果的文案（旧脚本没有结果时为空）。 */
export function pushText(s: PushResult | undefined): string {
  if (!s) return ''
  const names = (status: 'pushed' | 'failed' | 'skipped'): string => (s.remotes ?? []).filter((r) => r.status === status).map((r) => r.name).join('、')
  const ok = names('pushed')
  const skipped = names('skipped') ? `；${names('skipped')} 连不上，没有推送` : ''
  if (s.status === 'pushed') return (ok ? `；main 与 tag 已推送到 ${ok}` : '；main 与 tag 已推送到远端') + skipped
  if (s.status === 'skipped') return `；未推送${s.reason ? `（${s.reason}）` : ''}`
  const okPart = ok ? `（已推送到 ${ok}；失败：${names('failed')}）` : '（本地发布已完成）'
  return `；⚠ 推送失败${okPart}：${s.reason ?? '原因未知'}`
}
