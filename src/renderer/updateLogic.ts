import { memoryRef, NEW_MONITOR_REF, NEW_WORKER_REF, monitorRef, workerRef } from './components/labels'
import type { UpdateState } from '@shared/ipc'
import type { Discussion, Task } from '@shared/types'
import { canComment } from '@flagship/board-core'

export const shortSha = (sha: string): string => sha.slice(0, 7)

export type BannerAction = 'install' | 'retry' | 'retryNow' | 'restartNow' | 'reloadNow' | 'dismiss'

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
      return {
        tone: 'info',
        text: state.hot
          ? `正在构建界面更新 ${shortSha(state.head)}（热更新，不重启 app）…${state.verified ? '（已由发布脚本验证，跳过重复检查）' : ''}`
          : `正在构建新版本 ${shortSha(state.head)}…${state.fullReason ? `（完整安装：${state.fullReason}）` : ''}${state.verified ? '（已由发布脚本验证，跳过重复检查）' : ''}`,
        logFile: state.logFile,
        actions: []
      }
    case 'hotUpdated':
      return { tone: 'info', text: `界面已更新到 v${state.version}（热更新）`, actions: ['dismiss'] }
    case 'installed':
      if (state.hot) {
        return state.autoRestart
          ? { tone: 'info', text: blocked ? '界面更新已就绪，提交当前输入后将自动刷新（不重启 app）' : '界面更新已就绪，正在刷新…', logFile: state.logFile, actions: [] }
          : { tone: 'info', text: '界面更新已就绪，刷新后生效（不重启 app）', logFile: state.logFile, actions: ['reloadNow'] }
      }
      return state.autoRestart
        ? {
            tone: 'info',
            text: blocked ? '新版本已安装，提交当前输入后将自动重启' : '新版本已安装，正在重启…',
            logFile: state.logFile,
            actions: []
          }
        : { tone: 'info', text: '已安装，重启 app 生效', logFile: state.logFile, actions: ['restartNow'] }
    case 'retrying':
      return {
        tone: 'error',
        text: `新版本 ${shortSha(state.head)} 构建遇到网络问题：${state.error}。网络失败，${state.delayMin} 分钟后自动重试（第 ${state.attempt}/${state.max} 次）`,
        logFile: state.logFile,
        actions: ['retryNow']
      }
    case 'failed':
      return { tone: 'error', text: `新版本 ${shortSha(state.head)} 构建失败：${state.error}`, logFile: state.logFile, actions: ['retry', 'dismiss'] }
    case 'rolledBack':
      return { tone: 'error', text: `新版本 ${shortSha(state.commit)} 启动失败，已回滚到上一版（${state.reason}）`, actions: ['dismiss'] }
  }
}

export type BlockerTarget =
  | { kind: 'main'; slug?: string }
  | { kind: 'detail'; ref: string }
  | { kind: 'settings' }
  | { kind: 'new-project' }

/**
 * 阻塞登记的键 → 右上角提示里显示的名称、点击后要打开的视图，以及打开后要聚焦的输入框登记键（focusKey）。
 * 收起面板里的草稿（*-draft:*）没有挂载的输入框，打开对应视图后由 `discussion-reply:` / `main-entry` 的输入框接手聚焦。
 */
/** 判断草稿所属对象是否还在 / 是否已关闭留言所需的看板快照（TK-239）；loaded=false（看板未加载完）时不判定孤儿。 */
export interface BlockerContext {
  loaded: boolean
  tasks: readonly Pick<Task, 'id' | 'status'>[]
  discussions: readonly Pick<Discussion, 'id'>[]
}

export interface BlockerDescription {
  label: string
  target?: BlockerTarget
  focusKey?: string
  /** 草稿对应的对象已不存在：无法在界面里找到输入框，提示里直接给预览与「清除」；draftId 是 store.drafts 里的键 */
  orphanDraftId?: string
}

export function describeBlocker(key: string, ctx?: BlockerContext): BlockerDescription {
  if (key === 'main-entry') return { label: '主入口的输入框', target: { kind: 'main' }, focusKey: key }
  if (key.startsWith('discussion-reply:')) {
    const id = key.slice('discussion-reply:'.length)
    return { label: `讨论 ${id} 的回复框`, target: { kind: 'detail', ref: id }, focusKey: key }
  }
  if (key.startsWith('task-comment:')) {
    const taskId = key.slice('task-comment:'.length)
    const task = ctx?.tasks.find((t) => t.id === taskId)
    const closed = task !== undefined && !canComment(task.status)
    return { label: closed ? `任务 ${taskId} 的留言草稿（留言已关闭）` : `任务 ${taskId} 的留言输入框`, target: { kind: 'detail', ref: taskId }, focusKey: key }
  }
  if (key.startsWith('object-message:')) {
    const ref = key.slice('object-message:'.length)
    return { label: `${ref.startsWith('S-') ? `计划任务 ${ref}` : `Monitor ${ref.slice('monitor:'.length)}`} 里未发送的消息`, target: { kind: 'detail', ref }, focusKey: key }
  }
  if (key.startsWith('main-draft:')) return { label: '主入口里未发送的草稿', target: { kind: 'main', slug: key.slice('main-draft:'.length) }, focusKey: 'main-entry' }
  if (key.startsWith('discussion-draft:')) {
    const id = key.slice('discussion-draft:'.length)
    if (id.startsWith('comment:')) {
      const taskId = id.slice('comment:'.length)
      const task = ctx?.tasks.find((t) => t.id === taskId)
      if (ctx?.loaded && !task) return { label: `任务 ${taskId}（已不存在）里未发送的留言`, orphanDraftId: id }
      const closed = task !== undefined && !canComment(task.status)
      return { label: closed ? `任务 ${taskId} 有未发送的留言草稿（留言已关闭）` : `任务 ${taskId} 里未发送的留言`, target: { kind: 'detail', ref: taskId }, focusKey: `task-comment:${taskId}` }
    }
    if (id.startsWith('S-') || id.startsWith('monitor:')) return describeBlocker(`object-message:${id}`)
    if (ctx?.loaded && !ctx.discussions.some((d) => d.id === id)) return { label: `讨论 ${id}（已不存在）里未发送的草稿`, orphanDraftId: id }
    return { label: `讨论 ${id} 里未发送的草稿`, target: { kind: 'detail', ref: id }, focusKey: `discussion-reply:${id}` }
  }
  if (key.startsWith('worker-detail:')) {
    const role = key.slice('worker-detail:'.length)
    return { label: `${role} 的配置（保存中）`, target: { kind: 'detail', ref: workerRef(role) } }
  }
  if (key === 'worker-form:new') return { label: 'worker 配置表单', target: { kind: 'detail', ref: NEW_WORKER_REF }, focusKey: key }
  if (key.startsWith('worker-form')) return { label: 'worker 配置表单', focusKey: key }
  if (key.startsWith('memory-save:')) {
    const role = key.slice('memory-save:'.length)
    return { label: `${role} 的 memory（编辑中）`, target: { kind: 'detail', ref: memoryRef(role) } }
  }
  if (key.startsWith('monitor-edit:')) {
    const name = key.slice('monitor-edit:'.length)
    return { label: `monitor ${name} 的脚本 / 处理要求（编辑中）`, target: { kind: 'detail', ref: monitorRef(name) }, focusKey: key }
  }
  if (key === 'new-monitor') return { label: '新增 Monitor 表单', target: { kind: 'detail', ref: NEW_MONITOR_REF }, focusKey: key }
  if (key === 'new-project') return { label: '新项目表单', target: { kind: 'new-project' }, focusKey: key }
  if (key === 'app-settings') return { label: '设置页（有未保存的修改）', target: { kind: 'settings' }, focusKey: key }
  return { label: key }
}

/** 点击提示框时轮转：第 n 次点击定位第 n 处（从头开始，循环）。 */
export const blockerIndex = (clicks: number, total: number): number => (total <= 0 ? -1 : clicks % total)

export interface BlockerActions {
  selectMain(slug?: string): void
  openDetail(ref: string): void
  openSettings(): void
  openNewProject(): void
}

/** 打开阻塞来源所在的视图（输入框不在界面上时先打开），返回之后要聚焦的登记键。 */
export function openBlocker(key: string, actions: BlockerActions): string | undefined {
  const d = describeBlocker(key)
  const t = d.target
  if (t) {
    if (t.kind === 'main') actions.selectMain(t.slug)
    else if (t.kind === 'detail') actions.openDetail(t.ref)
    else if (t.kind === 'settings') actions.openSettings()
    else actions.openNewProject()
  }
  return d.focusKey
}
