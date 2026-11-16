import type { UpdateState } from '@shared/ipc'

export const shortSha = (sha: string): string => sha.slice(0, 7)

export type BannerAction = 'install' | 'retry' | 'restartNow' | 'dismiss'

export interface BannerInfo {
  /** 样式：普通 / 失败 */
  tone: 'info' | 'error'
  text: string
  logFile?: string
  actions: BannerAction[]
}

/** 是否需要显示 RESTART_HINT：已安装并等待自动重启。 */
export const isRestartPending = (state: UpdateState): boolean => state.phase === 'installed' && state.autoRestart === true

/**
 * 更新状态 → 横幅内容；idle 不显示。blocked：当前有窗口的输入框未提交完（自动重启在等待）。
 * 自动重启不需要任何按钮：只显示状态。
 */
export function describeUpdate(state: UpdateState, blocked: boolean): BannerInfo | null {
  switch (state.phase) {
    case 'idle':
      return null
    case 'available':
      return { tone: 'info', text: `${state.branch} 有 ${state.behind} 个新提交，可安装新版本`, actions: ['install'] }
    case 'building':
      return { tone: 'info', text: `正在构建新版本 ${shortSha(state.head)}…`, logFile: state.logFile, actions: [] }
    case 'installed':
      return state.autoRestart
        ? {
            tone: 'info',
            text: blocked ? '新版本已安装，提交当前输入后将自动重启' : '新版本已安装，正在重启…',
            logFile: state.logFile,
            actions: []
          }
        : { tone: 'info', text: '已安装，重启 app 生效', logFile: state.logFile, actions: ['restartNow'] }
    case 'failed':
      return { tone: 'error', text: `新版本 ${shortSha(state.head)} 构建失败：${state.error}`, logFile: state.logFile, actions: ['retry', 'dismiss'] }
    case 'rolledBack':
      return { tone: 'error', text: `新版本 ${shortSha(state.commit)} 启动失败，已回滚到上一版（${state.reason}）`, actions: ['dismiss'] }
  }
}

/** 阻塞登记的键 → 右上角提示里显示的名称与点击后的定位目标。 */
export function describeBlocker(key: string): { label: string; target?: { kind: 'main' } | { kind: 'detail'; ref: string } } {
  if (key === 'main-entry') return { label: '主入口的输入框', target: { kind: 'main' } }
  if (key.startsWith('discussion-reply:')) {
    const id = key.slice('discussion-reply:'.length)
    return { label: `讨论 ${id} 的回复框`, target: { kind: 'detail', ref: id } }
  }
  if (key.startsWith('main-draft:')) return { label: '主入口里未发送的草稿', target: { kind: 'main' } }
  if (key.startsWith('discussion-draft:')) {
    const id = key.slice('discussion-draft:'.length)
    return { label: `讨论 ${id} 里未发送的草稿`, target: { kind: 'detail', ref: id } }
  }
  if (key.startsWith('worker-detail:')) return { label: `${key.slice('worker-detail:'.length)} 的配置（保存中）` }
  if (key.startsWith('worker-form')) return { label: 'worker 配置表单' }
  if (key.startsWith('memory-save:')) return { label: `${key.slice('memory-save:'.length)} 的 memory（编辑中）` }
  if (key === 'new-project') return { label: '新项目表单' }
  if (key === 'app-settings') return { label: '设置页（有未保存的修改）' }
  return { label: key }
}
