import type { ReleaseLevel, ReleaseState } from '@shared/ipc'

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
      return { tone: 'info', text: `已发布 v${state.version}，app 将自动更新`, logFile: state.logFile, actions: ['dismiss'], levelPicker: false }
    case 'failed':
      return { tone: 'error', text: `发布失败（发布分支未改动）：${state.error}`, logFile: state.logFile, actions: ['retry', 'dismiss'], levelPicker: true }
  }
}
