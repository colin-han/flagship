import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SessionActivity, SessionRuntime, SessionStatus } from '@shared/types'
import type { RoleGroup } from '@shared/roles'
import { AvailabilitySelect } from './AvailabilitySelect'
import { isWorker } from '@shared/roles'
import { DEFAULT_RUN_MODE, modeRangesText, RUN_MODES, RUN_MODE_HINT, RUN_MODE_LABEL, type RunMode, TIER_LABEL, tierLevelsText, workerTier } from '@shared/dispatchRules'
import { isProjectHibernated } from '@shared/hibernate'
import { switchOn } from '@shared/roleSwitches'
import { BUILD_COMMIT, versionLabel } from '@shared/version'
import { useStore } from '../store'
import { SidebarArchiveBanner } from './ArchiveRequestBadge'
import { useActiveArchiveRequest } from '../archiveRequests'
import { sessionConfigOf } from '../workerForm'
import { effectiveProviderOf, modelDefaultsOf, type ProviderContext } from '../sessionProvider'
import { useNetworkState } from '../useNetworkState'
import { defaultModelOf } from '../settingsLogic'
import { ProjectIconView } from './ProjectIconView'
import { NEW_WORKER_REF, workerRef } from './labels'
import { lastBatchText, visibleMonitors, monitorClickTarget, monitorDotClass, monitorRolesOf, monitorState, type MonitorStateKey } from '../monitorLogic'
import { NEW_MONITOR_REF, monitorRef } from './labels'
import { monitorRef as monitorTag } from '@shared/monitorIdentity'
import { KbdHint } from './KbdHint'
import { PanelCollapseButton, PanelEdgeHandle } from './PanelToggle'
import { projectSwitchHintKeys, projectSwitchTitle } from '../sidebarLogic'
import { quotaChip } from '../quotaLogic'
import { menuProjects, orderStartedProjects, projectNumbers } from '@shared/projectOrder'
import { isArchived, visibleProjects } from '@shared/projectRemoval'
import { shortcutKeys } from '@shared/shortcutRegistry'
import { AUX_PREFIX, auxTargets, numberMap } from '../shortcuts'
import { useNow } from '../useNow'
import { cronToText, loadSchedulerCollapsed, nextRunText, saveSchedulerCollapsed, visibleSchedulers } from '../schedulerLogic'
import { mergingChipOf, taskChipOf } from '../currentTask'
import { contextView } from '../contextUsage'
import { modelView } from '../modelView'
import { profileInfoOf } from '../profileView'
import { sleepGuardView } from '../sleepGuardView'
import { disabledLabel } from '../workerDisableLogic'
import { clampMenuPosition, freshRestartConfirm, schedulerMenuItems, sessionMenuItems, monitorMenuItems, type SchedulerMenuAction, type SessionMenuAction, type MonitorMenuAction } from '../sessionMenu'
import { PopMenu } from './PopMenu'
import { AppMergeRow } from './AppMergeRow'
import { FullTestRow } from './FullTestRow'
import { ResearchRows } from './ResearchRows'
import { commandLabel } from '@shared/commandCatalog'
import { COORDINATOR_NAME } from '@shared/coordinator'
import { hasUnread, useCoordinator } from '../coordinatorStore'
import { CoordinatorIcon, CostIcon, HelpIcon, OverviewIcon, SettingsIcon, SidebarToolbar } from './SidebarToolbar'
import { sessionDetailSections } from '../workerForm'
import { loadSidebarWidth, saveSidebarWidth, SIDEBAR_DEFAULT_WIDTH, widthFromSidebarPointer } from '../sidebarLogic'
import { progressText } from '../restartDialogLogic'
import { useFitProjectName } from '../useFitProjectName'
import { isEmptyDraft } from '../mainDraft'
import { Who, useLabel } from '../useNames'
import { dotStatus, networkHoldTitle, staleHint, stuckLabel } from '../sessionStatusLogic'
import { longRunBadge, mergingText } from '../loadLogic'
import { glossaryHint } from '@shared/glossary'
import { INTEGRATION_DIRTY_LABEL } from '@shared/integrationDirty'
import { GROUP_HINT, GROUP_LABEL, GROUP_ORDER, groupSubtitle, groupAddRef, groupSessions, loadCollapsed, saveCollapsed, summarize } from '../sessionGroups'
import { activateRootHeadFrom, useStickyRootHeads } from '../stickyRootHeads'

const STATUS_LABEL: Record<SessionStatus, string> = {
  busy: '忙碌',
  idle: '空闲',
  offline: '离线',
  dormant: '休眠',
  starting: '连接中…',
  failed: '失败',
  waiting: '等待应答'
}

interface MenuState {
  session: SessionRuntime
  x: number
  y: number
}

/** 会话的操作菜单：浮在最上层（position: fixed），不参与行布局；点外面 / Esc / 滚动 / 失焦关闭。 */
function SessionMenu({ menu, onClose }: { menu: MenuState; onClose(): void }): React.JSX.Element {
  const sessionAction = useStore((st) => st.sessionAction)
  const openDetail = useStore((st) => st.openDetail)
  const select = useStore((st) => st.select)
  const closeDetail = useStore((st) => st.closeDetail)
  const ref = useRef<HTMLDivElement>(null)
  const cfg = useStore((s) => sessionConfigOf(s.projects.find((p) => p.slug === s.currentSlug), menu.session.role))
  const openDisableDialog = useStore((s) => s.openDisableDialog)
  const reportError = useStore((s) => s.reportError)
  const removable = sessionDetailSections(cfg).remove
  const items = sessionMenuItems(menu.session, cfg && isWorker(cfg) ? { disabled: cfg.disabled !== undefined, removable } : undefined)
  const [pos, setPos] = useState({ x: menu.x, y: menu.y })

  useLayoutEffect(() => {
    const el = ref.current
    if (el) setPos(clampMenuPosition({ x: menu.x, y: menu.y }, { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }))
  }, [menu.x, menu.y])

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('blur', onClose)
    window.addEventListener('resize', onClose)
    document.addEventListener('scroll', onClose, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onClose)
      window.removeEventListener('resize', onClose)
      document.removeEventListener('scroll', onClose, true)
    }
  }, [onClose])

  const run = (action: SessionMenuAction): void => {
    onClose()
    if (action === 'open') select(menu.session.name)
    else if (action === 'config') openDetail(workerRef(menu.session.name))
    else if (action === 'disable') openDisableDialog(menu.session.role)
    else if (action === 'enable') window.flagship.setWorkerDisabled(menu.session.role, { disabled: false }).catch((e: unknown) => reportError(`启用失败：${e instanceof Error ? e.message : String(e)}`))
    else if (action === 'delete') {
      if (window.confirm(`确认删除 ${menu.session.role}？会停止该会话并移出团队名单；worktree 与分支会保留。有未完成任务的 worker 无法删除。`)) {
        window.flagship
          .removeWorker(menu.session.role)
          .then(() => closeDetail())
          .catch((e: unknown) => reportError(`删除失败：${e instanceof Error ? e.message : String(e)}`))
      }
    } else if (action === 'restart-fresh') {
      if (window.confirm(freshRestartConfirm(menu.session.name, useStore.getState().tasks))) void sessionAction(menu.session.role, 'restart-fresh')
    } else void sessionAction(menu.session.role, action)
  }

  return (
    <div ref={ref} className="context-menu" role="menu" style={{ left: pos.x, top: pos.y }} data-testid="session-menu">
      {items.map((it) => (
        <div key={it.action}>
          {it.separator ? <div className="context-menu-sep" role="separator" /> : null}
          <button type="button" role="menuitem" className={`context-menu-item${it.danger ? ' danger' : ''}`} onClick={() => run(it.action)}>
            {it.label}
          </button>
        </div>
      ))}
    </div>
  )
}

/** 批量重启进度（左栏项目头下面）：正在重启 3/5：worker-1。 */
function RestartProgressBar(): React.JSX.Element | null {
  const p = useStore((s) => s.restartProgress)
  const text = p ? progressText(p) : null
  if (!text) return null
  return (
    <div className="restart-progress" role="status" data-testid="restart-progress">
      {text}
    </div>
  )
}

/** 「正在做什么」（TK-540 / TK-543）：最多两行，悬停看全文与更新时间；内容只当纯文本。 */
function ActivityLine({ activity }: { activity: SessionActivity }): React.JSX.Element {
  const time = new Date(activity.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  return (
    <div className="row-activity" data-testid="row-activity" title={`${activity.text}\n更新于 ${time}`}>
      {activity.text}
    </div>
  )
}

/** modelProvider 为生效值（TK-376）：绑定槽位时已按项目 Profile 解析，未确认网络时为 undefined（不显示标签）。 */
function SessionRow({ session, menuOpen, onMenu, modelProvider }: { session: SessionRuntime; menuOpen: boolean; onMenu(menu: MenuState): void; modelProvider: string | undefined }): React.JSX.Element {
  const selected = useStore((s) => s.selected)
  const select = useStore((s) => s.select)
  const openDetail = useStore((s) => s.openDetail)
  const openRestartDialog = useStore((s) => s.openRestartDialog)
  const tasks = useStore((s) => s.tasks)
  const sessions = useStore((s) => s.sessions)
  const chip = taskChipOf(tasks, session, sessions) ?? mergingChipOf(tasks, session)
  const ctx = contextView(session)
  const customProfiles = useStore((s) => s.settings?.settings.modelProviders)
  // worker 的档位（D-32）：手动设置优先，否则按模型推断；选择器只返回原始值，避免每次渲染产生新对象
  const runMode = useStore((s) => s.settings?.settings.runMode ?? DEFAULT_RUN_MODE)
  const tier = useStore((s) => {
    const cfg = sessionConfigOf(s.projects.find((p) => p.slug === s.currentSlug), session.role)
    return cfg && isWorker(cfg) ? workerTier(cfg, s.settings?.settings.modelProviders?.[cfg.modelProvider]?.set) : undefined
  })
  const tierManual = useStore((s) => sessionConfigOf(s.projects.find((p) => p.slug === s.currentSlug), session.role)?.tier !== undefined)
  const nowMs = useNow()
  const quotaInfo = quotaChip(session.quota, nowMs)
  // 限额徽标菜单（TK-64）：额度提前恢复时手动解除
  const [quotaMenu, setQuotaMenu] = useState<{ x: number; y: number } | null>(null)
  const closeQuotaMenu = useCallback(() => setQuotaMenu(null), [])
  const modelInfo = modelView(session, modelProvider === undefined ? undefined : profileInfoOf(modelProvider, customProfiles))
  const autoRestart = useStore((st) => st.settings?.settings.autoRestartStaleSessions ?? true)
  const sessionAction = useStore((st) => st.sessionAction)
  const occupied = tasks.some((t) => t.assignee === session.name && (t.status === 'in_progress' || t.status === 'rejected'))
  const hint = staleHint(session, autoRestart, occupied)
  const reportError = useStore((st) => st.reportError)
  const openQuarantineDialog = useStore((st) => st.openQuarantineDialog)
  const disabled = useStore((s) => sessionConfigOf(s.projects.find((p) => p.slug === s.currentSlug), session.role)?.disabled)
  const disabledView = disabled ? disabledLabel(disabled) : undefined
  // 行高固定（两行）：状态 / 异常用行内小图标与徽标表示，专长摘要并入第二行；完整内容放 title 悬停提示。
  const labelOfName = useLabel()
  const tooltip = [`${labelOfName(session.role).full}（${session.role}）：${STATUS_LABEL[session.status]}`, session.error, session.setupError && `worktree 初始化失败：${session.setupError}`, session.alert && `⚠ ${session.alert}`, session.taskAlert && `⚠ ${session.taskAlert}`, session.profileFallback && `⚠ ${session.profileFallback}`, session.merging && mergingText(session.merging), session.authRequired && '需要重新登录', session.strays && session.strays.length > 0 && '发现同名游离会话', session.stuckMinutes !== undefined && stuckLabel(session.stuckMinutes), hint && (hint.kind === 'auto' ? hint.label : '提示词已更新，需重启')].filter(Boolean).join('\n') || undefined
  const activity = session.status === 'busy' ? session.activity : undefined
  return (
    <div
      className={`row session-row${selected === session.name ? ' active' : ''}${disabled ? ' disabled' : ''}`}
      onClick={() => select(session.name)}
      onContextMenu={(e) => {
        e.preventDefault()
        onMenu({ session, x: e.clientX, y: e.clientY })
      }}
      title={[disabledView?.title, tooltip].filter(Boolean).join('\n') || undefined}
    >
      <span className={`dot dot-${dotStatus(session)}`} />
      <div className="row-body">
        <div className="row-title">
          <span className="mono row-role" data-testid="row-role" data-role={session.role}><Who name={session.role} /></span>
          <span className="row-status">
          {disabledView ? (
            <span className="disabled-badge" title={disabledView.title} data-testid="disabled-badge">
              {disabledView.text}
            </span>
          ) : null}
          {session.envOk === false ? (
            <span className="env-bad" title="环境自检不一致">
              环境异常
            </span>
          ) : null}
          {/* 任务标签已经写了任务号时不再重复一行合并文字；任务已离开 review 时两者都不显示 */}
          {session.merging && session.merging.taskId === undefined ? (
            <span className="merging-info" title="reviewer 的主工作目录正在合并（不是外来改动）" data-testid="merging-info">
              {mergingText(session.merging)}
            </span>
          ) : null}
          {session.longRunning?.map((c) => {
            const b = longRunBadge(c)
            return (
              <span key={c.pid} className="longrun" title={b.title} data-testid="longrun">
                {b.text}
                <button
                  type="button"
                  className="longrun-kill"
                  title="终止该命令（确认后发送 SIGTERM，10 秒后仍在运行则 SIGKILL，并通知会话；不会自动终止）"
                  onClick={(e) => {
                    e.stopPropagation()
                    window.flagship.killCommand(session.role, c.pid).catch((err: unknown) => reportError(`终止命令失败：${err instanceof Error ? err.message : String(err)}`))
                  }}
                >
                  终止
                </button>
              </span>
            )
          })}
          {session.strays && session.strays.length > 0 ? (
            <span className="env-bad" title={`发现同名游离会话：${session.strays.map((s) => s.id.slice(0, 8)).join('、')}（不受 app 管理，与受管会话共用 worktree）`} data-testid="stray-badge">
              ⚠ 发现同名游离会话
            </span>
          ) : null}
          {session.authRequired ? (
            <span className="env-bad" title="该会话输出了认证失效的错误，需要重新登录" data-testid="auth-required">
              需要登录
            </span>
          ) : null}
          {session.stuckMinutes !== undefined ? (
            <>
              <button
                type="button"
                className="env-bad stuck-badge"
                title="疑似卡住：忙碌很久且终端长时间没有输出。点击查看终端；不会自动重启，需要你确认"
                data-testid="stuck-badge"
                onClick={(e) => {
                  e.stopPropagation()
                  select(session.name)
                }}
              >
                {stuckLabel(session.stuckMinutes)}
              </button>
              <button
                type="button"
                className="env-bad stuck-restart"
                title="重启该会话（保留上下文）"
                onClick={(e) => {
                  e.stopPropagation()
                  void sessionAction(session.role, 'restart')
                }}
              >
                重启
              </button>
            </>
          ) : null}
          {hint ? (
            hint.kind === 'manual' ? (
              <button
                type="button"
                className="env-bad prompt-stale"
                title={hint.title}
                data-testid="prompt-stale"
                onClick={(e) => {
                  e.stopPropagation()
                  openRestartDialog({ kind: 'stale' })
                }}
              >
                {hint.label}
              </button>
            ) : (
              <span className="stale-auto" title={hint.title} data-testid="stale-auto">
                {hint.label}
              </span>
            )
          ) : null}
          {session.setupError ? (
            <span className="env-bad" title={`worktree 初始化失败：${session.setupError}`}>
              初始化失败
            </span>
          ) : null}
          {session.alert ? (
            <span className="session-alert-icon" data-testid="session-alert" title={session.alert}>
              ⚠
            </span>
          ) : null}
          {session.alert?.includes(INTEGRATION_DIRTY_LABEL) ? (
            <button type="button" className="btn session-dirty-btn" data-testid="session-alert-dirty" title="查看主工作目录不干净的文件明细，可把未跟踪文件移到隔离区" onClick={() => openQuarantineDialog()}>
              处理
            </button>
          ) : null}
          {session.profileFallback ? (
            <span className="session-alert-icon session-hint-icon" data-testid="session-profile-fallback" title={session.profileFallback}>
              ⚠
            </span>
          ) : null}
          {session.taskAlert ? (
            <span className="session-alert-icon session-hint-icon" data-testid="session-task-alert" title={session.taskAlert}>
              ⚠
            </span>
          ) : null}
          </span>
        </div>
        {activity ? <ActivityLine activity={activity} /> : null}
        <div className="row-sub mono row-subline">
          {chip ? (
            <button
              type="button"
              className={`task-chip ${chip.tone}`}
              title={chip.title}
              data-testid="task-chip"
              onClick={(e) => {
                e.stopPropagation() // 打开任务详情，不触发选中会话
                openDetail(chip.taskId)
              }}
            >
              {chip.text}
            </button>
          ) : null}
          {ctx ? (
            <span className={`ctx-text ${ctx.level}`} title={ctx.title} data-testid="context-text">
              {ctx.text}
            </span>
          ) : null}
          <span className="row-subtext">
            <span className={`row-model${modelInfo.fromConfig ? ' dim' : ''}`} title={modelInfo.title} data-testid="row-model">
              {modelInfo.text}
            </span>
            {tier ? (
              <span className={`tier-tag tier-${tier}`} title={`${glossaryHint('tier')}\n当前：${TIER_LABEL[tier]}（${tierManual ? '手动设置' : '按模型自动推断'}），${RUN_MODE_LABEL[runMode]}模式下接 ${tierLevelsText(tier, runMode)} 级（${modeRangesText(runMode)}）`} data-testid="tier-tag">
                {TIER_LABEL[tier]}
                <span className="tier-levels">{` ${tierLevelsText(tier, runMode)}`}</span>
              </span>
            ) : null}
            {session.networkHold !== undefined ? (
              <span className="network-hold-badge" title={networkHoldTitle(session.networkHold)} data-testid="network-hold">
                等待网络确认
              </span>
            ) : null}
            {quotaInfo ? (
              <button
                type="button"
                className="quota-badge"
                title={quotaInfo.title}
                data-testid="quota-badge"
                onClick={(e) => {
                  e.stopPropagation() // 不触发选中会话
                  const r = e.currentTarget.getBoundingClientRect()
                  setQuotaMenu({ x: r.left, y: r.bottom })
                }}
              >
                {quotaInfo.text}
              </button>
            ) : null}
            {modelInfo.badge ? (
              <span className="model-badge" title={modelInfo.title} data-testid="model-badge">
                {modelInfo.badge}
              </span>
            ) : null}
            {modelInfo.mismatch ? (
              <span className="model-mismatch" title={modelInfo.title} data-testid="model-mismatch">
                ⚠
              </span>
            ) : null}
          </span>
        </div>
      </div>
      {ctx ? (
        <div className="ctx-bar" aria-hidden>
          <i className={ctx.level} style={{ width: `${ctx.barPercent}%` }} />
        </div>
      ) : null}
      {quotaMenu ? (
        <PopMenu
          anchor={quotaMenu}
          items={[
            {
              label: '额度已恢复，立即解除',
              testId: 'quota-resume',
              hint: '对同一账号下的全部会话生效',
              onClick: () => {
                window.flagship
                  .quotaResume(session.role)
                  .then((ok) => {
                    // 徽标只在有限额时显示，正常走不到这里；直接调接口或状态刚变化时给出提示，不静默
                    if (!ok) reportError('该会话所属账号当前没有限额')
                  })
                  .catch((err: unknown) => reportError(`解除限额失败：${err instanceof Error ? err.message : String(err)}`))
              }
            }
          ]}
          onClose={closeQuotaMenu}
        />
      ) : null}
      <button
        type="button"
        className="row-menu-btn"
        aria-label={`${session.role} 的操作菜单`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={(e) => {
          e.stopPropagation()
          const r = e.currentTarget.getBoundingClientRect()
          onMenu({ session, x: r.right, y: r.bottom })
        }}
      >
        ⋯
      </button>
    </div>
  )
}

function GroupHeader({ group, sessions, collapsed, onToggle, onMenu, onAdd }: {
  group: RoleGroup
  sessions: SessionRuntime[]
  collapsed: boolean
  onToggle(): void
  onMenu(anchor: { x: number; y: number }): void
  /** 组头的＋（仅 worker 组：新增 worker） */
  onAdd?: () => void
}): React.JSX.Element {
  const selected = useStore((s) => s.selected)
  const { total, abnormal } = summarize(sessions)
  const subtitle = useStore((s) => {
    const p = s.projects.find((x) => x.slug === s.currentSlug)
    return groupSubtitle(group, p?.directToArchitect === true, p !== undefined && switchOn(p, 'appMerge'))
  })
  // 选中的会话藏在折叠的组里时，组头高亮，避免"选中了却看不到"。
  const holdsSelected = collapsed && sessions.some((s) => s.name === selected)
  return (
    <div className="group-head-row root-head">
    <button
      type="button"
      className={`group-head${holdsSelected ? ' active' : ''}`}
      aria-expanded={!collapsed}
      data-testid={`group-head-${group}`}
      onClick={(e) => activateRootHeadFrom(e.currentTarget, !collapsed, onToggle)}
    >
      <span className="caret">{collapsed ? '▸' : '▾'}</span>
      <span className="group-title" title={GROUP_HINT[group]}>{GROUP_LABEL[group]}</span>
      {subtitle ? <span className="group-subtitle" data-testid={`group-subtitle-${group}`}>{subtitle}</span> : null}
      <span className="count">{total}</span>
      {abnormal > 0 ? (
        <span className="badge group-abnormal" title="异常会话数（失败、离线或环境异常）">
          {abnormal}
        </span>
      ) : null}
    </button>
    {onAdd ? (
      <button type="button" className="group-menu-btn" aria-label="新增 worker" title="＋ 新增 worker（团队成员）" data-testid="add-worker" onClick={onAdd}>
        ＋
      </button>
    ) : null}
    <button
      type="button"
      className="group-menu-btn"
      aria-label={`${GROUP_LABEL[group]} 组的操作菜单`}
      aria-haspopup="menu"
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        onMenu({ x: r.right, y: r.bottom })
      }}
    >
      ⋯
    </button>
    </div>
  )
}

function SessionGroups({ slug, sessions: all }: { slug: string; sessions: SessionRuntime[] }): React.JSX.Element {
  const project = useStore((st) => st.projects.find((p) => p.slug === slug))
  const monitorRoles = monitorRolesOf(project)
  const sessions = all.filter((s) => !monitorRoles.has(s.role))
  const settings = useStore((st) => st.settings)
  const net = useNetworkState()
  // 各会话实际生效的 modelProvider（TK-376）：绑定槽位时按项目引用的 Profile 解析，不用会话自身的旧值
  const providerOf = useMemo(() => {
    const ctx: ProviderContext = {
      projectProfile: project?.modelProfile,
      profiles: settings?.settings.modelProfiles,
      builtinProviders: settings?.builtinProfiles,
      customProviders: settings?.settings.modelProviders,
      defaultModel: defaultModelOf(settings ?? null),
      defaults: modelDefaultsOf({ defaultProfile: settings?.settings.defaultModelProfile, defaultProvider: settings?.settings.defaultModelProvider, smartProfiles: settings?.settings.smartProfiles, net })
    }
    return (role: string): string | undefined => {
      const cfg = sessionConfigOf(project, role)
      return cfg ? effectiveProviderOf(cfg, ctx) : undefined
    }
  }, [project, settings, net])
  const openDetail = useStore((st) => st.openDetail)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const [groupMenu, setGroupMenu] = useState<{ group: RoleGroup; x: number; y: number } | null>(null)
  const closeGroupMenu = useCallback(() => setGroupMenu(null), [])
  const openRestartDialog = useStore((st) => st.openRestartDialog)
  const [state, setState] = useState(() => ({ slug, collapsed: loadCollapsed(slug) }))
  // 切换项目（同一窗口）时按新项目重新载入折叠状态。
  const current = state.slug === slug ? state : { slug, collapsed: loadCollapsed(slug) }
  if (current !== state) setState(current)
  const groups = groupSessions(sessions)
  const toggle = (g: RoleGroup): void => {
    const collapsed = { ...current.collapsed, [g]: !current.collapsed[g] }
    saveCollapsed(slug, collapsed)
    setState({ slug, collapsed })
  }
  return (
    <>
      {GROUP_ORDER.map((g) =>
        groups[g].length === 0 && groupAddRef(g) === undefined ? null : (
          <div key={g} className="session-group">
            <GroupHeader group={g} sessions={groups[g]} collapsed={current.collapsed[g]} onToggle={() => toggle(g)} onMenu={(a) => setGroupMenu({ group: g, ...a })} onAdd={groupAddRef(g) === undefined ? undefined : () => openDetail(NEW_WORKER_REF)} />
            {current.collapsed[g] ? null : groups[g].map((s) => <SessionRow key={s.name} session={s} menuOpen={menu?.session.name === s.name} onMenu={setMenu} modelProvider={providerOf(s.role)} />)}
          </div>
        )
      )}
      {menu ? <SessionMenu menu={menu} onClose={closeMenu} /> : null}
      {groupMenu ? (
        <PopMenu anchor={groupMenu} items={[{ label: '重启本组会话', onClick: () => openRestartDialog({ kind: 'group', group: groupMenu.group }) }]} onClose={closeGroupMenu} />
      ) : null}
    </>
  )
}

/** monitor / scheduler 行右侧的快捷键提示（⌥⌘n；超过 9 个的没有编号）。 */
function AuxHint({ n }: { n: number | undefined }): React.JSX.Element | null {
  return n === undefined ? null : <KbdHint keys={`${AUX_PREFIX}${n}`} className="kbd-hint-row" />
}

/** Monitor 分组（TK-121）：监视型会话，每行名称 / 状态 / 最近一批；点击行打开终端，右键与 ⋯ 打开同一套菜单（TK-282）。 */
function MonitorGroup({ slug }: { slug: string }): React.JSX.Element | null {
  const monitors = useStore((st) => st.monitors)
  const sessions = useStore((st) => st.sessions)
  const selected = useStore((st) => st.selected)
  const select = useStore((st) => st.select)
  const detailRef = useStore((st) => st.detailRef)
  const openDetail = useStore((st) => st.openDetail)
  const refreshBoard = useStore((st) => st.refreshBoard)
  const reportError = useStore((st) => st.reportError)
  const now = new Date(useNow())
  // 折叠状态按项目存；同一窗口切换项目时立即按新项目的状态显示
  const [mstate, setMstate] = useState(() => ({ slug, collapsed: loadSchedulerCollapsed(`monitor:${slug}`) }))
  const mcur = mstate.slug === slug ? mstate : { slug, collapsed: loadSchedulerCollapsed(`monitor:${slug}`) }
  if (mcur !== mstate) setMstate(mcur)
  const collapsed = mcur.collapsed
  const [menu, setMenu] = useState<{ name: string; sessionName: string; approved: boolean; enabled: boolean; archived?: boolean; x: number; y: number } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const list = visibleMonitors(monitors)
  const schedulersForNumbers = useStore((st) => st.schedulers)
  const auxNumbers = useMemo(() => numberMap(auxTargets(monitors, schedulersForNumbers)), [monitors, schedulersForNumbers])
  const toggle = (): void => {
    saveSchedulerCollapsed(`monitor:${slug}`, !collapsed)
    setMstate({ slug, collapsed: !collapsed })
  }
  const pending = list.filter((w) => !w.config.approved).length
  // 脚本没在运行（待批准 / 未运行 / 停用 / 故障）的 Monitor：点击直接开详情去批准或排障；运行中仍打开终端。
  const open = (name: string, sessionName: string, key: MonitorStateKey): void => {
    if (monitorClickTarget(key) === 'detail') openDetail(monitorRef(name))
    else select(sessionName)
  }
  const run = (m: NonNullable<typeof menu>, action: MonitorMenuAction): void => {
    const fail = (what: string): ((e: unknown) => void) => (e: unknown) => reportError(`${what}失败：${e instanceof Error ? e.message : String(e)}`)
    if (action === 'open') select(m.sessionName)
    // 批准需要通读完整脚本，跳到设置的概览分区完成
    else if (action === 'config' || action === 'approve') openDetail(monitorRef(m.name))
    else if (action === 'enable' || action === 'disable') window.flagship.updateMonitor(m.name, { enabled: action === 'enable' }).then(refreshBoard).catch(fail('切换启用状态'))
    else if (action === 'restart-script') window.flagship.restartMonitor(m.name).then(refreshBoard).catch(fail('重启脚本'))
    else if (action === 'archive') {
      if (window.confirm(`确认归档 ${list.find((x) => x.name === m.name)?.label ?? m.name}？将停止脚本与会话（文件保留）。`)) window.flagship.archiveMonitor(m.name).then(refreshBoard).catch(fail('归档'))
    }
  }
  return (
    <div className="session-group" data-testid="monitor-group">
      <div className="group-head-row root-head">
        <button type="button" className="group-head" aria-expanded={!collapsed} data-testid="group-head-monitor" onClick={(e) => activateRootHeadFrom(e.currentTarget, !collapsed, toggle)}>
          <span className="caret">{collapsed ? '▸' : '▾'}</span>
          <span className="group-title">Monitor</span>
          <span className="count">{list.length}</span>
          {pending > 0 ? (
            <span className="badge group-abnormal" title="待批准的 Monitor">
              {pending}
            </span>
          ) : null}
        </button>
        <button type="button" className="group-menu-btn" aria-label="新增 Monitor" title="＋ 新增 Monitor" onClick={() => openDetail(NEW_MONITOR_REF)}>
          ＋
        </button>
      </div>
      {collapsed ? null : list.length === 0 ? (
        <div className="empty-hint">还没有 Monitor：点右上角＋新增，或告诉 architect“盯着 X，出现 Y 就做 Z”</div>
      ) : (
        list.map((w) => {
          const session = sessions.find((s) => s.name === w.sessionName)
          const st = monitorState(w, session?.status)
          return (
            <div
              key={w.name}
              className={`row session-row monitor-row${selected === w.sessionName ? ' active' : ''}${detailRef === monitorRef(w.name) ? ' active' : ''}`}
              role="button"
              tabIndex={0}
              title={`${w.label}：${w.summary}`}
              onClick={() => open(w.name, w.sessionName, st.key)}
              onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && open(w.name, w.sessionName, st.key)}
              onContextMenu={(e) => {
                e.preventDefault()
                setMenu({ name: w.name, sessionName: w.sessionName, approved: w.config.approved, enabled: w.config.enabled, archived: w.config.archived, x: e.clientX, y: e.clientY })
              }}
            >
              <span className={`dot dot-${monitorDotClass(st.key)}`} />
              <div className="row-body">
                <div className="row-title">
                  <span className="mono row-role" data-testid="monitor-row-name" title={w.label}>
                    {w.config.displayName ?? w.name}
                    {w.config.monitorId !== undefined ? (
                      <>
                        {' '}
                        <span className="worker-ref">{monitorTag(w.config.monitorId)}</span>
                      </>
                    ) : null}
                  </span>
                </div>
                {session?.status === 'busy' && session.activity ? <ActivityLine activity={session.activity} /> : null}
                <div className="row-subline">
                  <span className={`monitor-state ${st.key}`} title={st.hint}>{st.text}</span>
                  <span className="row-subtext">{lastBatchText(w, now)}</span>
                </div>
              </div>
              <AuxHint n={auxNumbers.get(monitorRef(w.name))} />
              <button
                type="button"
                className="row-menu-btn"
                aria-label={`${w.name} 的操作菜单`}
                aria-haspopup="menu"
                onClick={(e) => {
                  e.stopPropagation()
                  const r = e.currentTarget.getBoundingClientRect()
                  setMenu({ name: w.name, sessionName: w.sessionName, approved: w.config.approved, enabled: w.config.enabled, archived: w.config.archived, x: r.right, y: r.bottom })
                }}
              >
                ⋯
              </button>
            </div>
          )
        })
      )}
      {menu ? (
        <PopMenu
          anchor={menu}
          items={monitorMenuItems(menu).map((it) => ({
            key: it.action,
            label: it.label,
            danger: it.danger,
            separator: it.separator,
            onClick: () => run(menu, it.action)
          }))}
          onClose={closeMenu}
        />
      ) : null}
    </div>
  )
}

/** 计划任务分组（TK-111）：列出当前项目未归档的计划任务，点击打开设置；右键与 ⋯ 打开菜单（TK-282）。 */
function SchedulerGroup({ slug }: { slug: string }): React.JSX.Element {
  const schedulers = useStore((st) => st.schedulers)
  const detailRef = useStore((st) => st.detailRef)
  const openDetail = useStore((st) => st.openDetail)
  const refreshBoard = useStore((st) => st.refreshBoard)
  const reportError = useStore((st) => st.reportError)
  const [state, setState] = useState(() => ({ slug, collapsed: loadSchedulerCollapsed(slug) }))
  const [menu, setMenu] = useState<{ id: string; enabled: boolean; archived?: boolean; x: number; y: number } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const current = state.slug === slug ? state : { slug, collapsed: loadSchedulerCollapsed(slug) }
  if (current !== state) setState(current)
  const list = visibleSchedulers(schedulers)
  const monitorsForNumbers = useStore((st) => st.monitors)
  const auxNumbers = useMemo(() => numberMap(auxTargets(monitorsForNumbers, schedulers)), [monitorsForNumbers, schedulers])
  const toggle = (): void => {
    saveSchedulerCollapsed(slug, !current.collapsed)
    setState({ slug, collapsed: !current.collapsed })
  }
  const run = (m: NonNullable<typeof menu>, action: SchedulerMenuAction): void => {
    const fail = (what: string): ((e: unknown) => void) => (e: unknown) => reportError(`${what}失败：${e instanceof Error ? e.message : String(e)}`)
    if (action === 'config') openDetail(m.id)
    else if (action === 'run-now') window.flagship.runSchedulerNow(m.id).then(refreshBoard).catch(fail('立即运行'))
    else if (action === 'enable' || action === 'disable') window.flagship.setSchedulerEnabled(m.id, action === 'enable').then(refreshBoard).catch(fail('切换启用状态'))
    else if (action === 'archive') {
      if (window.confirm(`确认归档 ${m.id}？归档后不再触发（文件保留）。`)) window.flagship.archiveScheduler(m.id).then(refreshBoard).catch(fail('归档'))
    }
  }
  return (
    <div className="session-group" data-testid="scheduler-group">
      <div className="group-head-row root-head">
        <button type="button" className="group-head" aria-expanded={!current.collapsed} data-testid="group-head-scheduler" onClick={(e) => activateRootHeadFrom(e.currentTarget, !current.collapsed, toggle)}>
          <span className="caret">{current.collapsed ? '▸' : '▾'}</span>
          <span className="group-title">Scheduler</span>
          <span className="count">{list.length}</span>
        </button>
      </div>
      {current.collapsed ? null : list.length === 0 ? (
        <div className="empty-hint">在主入口说一句“每天 … 做 …”即可创建</div>
      ) : (
        list.map((sc) => (
          <div
            key={sc.id}
            className={`row session-row scheduler-row${detailRef === sc.id ? ' active' : ''}${sc.enabled ? '' : ' disabled'}`}
            role="button"
            tabIndex={0}
            onClick={() => openDetail(sc.id)}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && openDetail(sc.id)}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu({ id: sc.id, enabled: sc.enabled, archived: sc.archived, x: e.clientX, y: e.clientY })
            }}
            title={`${sc.name}（${sc.id}）${sc.title}`}
          >
            <span className={`dot dot-${sc.enabled ? 'idle' : 'offline'}`} />
            <div className="row-body">
              <div className="row-title">
                <span className="row-role">{sc.name}</span>
                <span className="row-subtext">{sc.id}</span>
              </div>
              <div className="row-subline">
                <span className="row-subtext">
                  {cronToText(sc.cron)} · <span className={sc.enabled ? '' : 'scheduler-off'}>{nextRunText(sc)}</span>
                </span>
              </div>
            </div>
            <AuxHint n={auxNumbers.get(sc.id)} />
            <button
              type="button"
              className="row-menu-btn"
              aria-label={`${sc.name} 的操作菜单`}
              aria-haspopup="menu"
              onClick={(e) => {
                e.stopPropagation()
                const r = e.currentTarget.getBoundingClientRect()
                setMenu({ id: sc.id, enabled: sc.enabled, archived: sc.archived, x: r.right, y: r.bottom })
              }}
            >
              ⋯
            </button>
          </div>
        ))
      )}
      {menu ? (
        <PopMenu
          anchor={menu}
          items={schedulerMenuItems(menu).map((it) => ({
            key: it.action,
            label: it.label,
            danger: it.danger,
            separator: it.separator,
            onClick: () => run(menu, it.action)
          }))}
          onClose={closeMenu}
        />
      ) : null}
    </div>
  )
}

const SHOW_ARCHIVED_KEY = 'flagship:showArchivedProjects'
/** "显示已归档"开关（TK-209）：每个窗口记住自己的选择；存储不可用时默认不显示。 */
function loadShowArchived(): boolean {
  try {
    return localStorage.getItem(SHOW_ARCHIVED_KEY) === '1'
  } catch {
    return false
  }
}
function saveShowArchived(on: boolean): void {
  try {
    localStorage.setItem(SHOW_ARCHIVED_KEY, on ? '1' : '0')
  } catch {
    // 存储不可用：只在本次会话内生效
  }
}

const isMacPlatform = (): boolean => typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)

export function Sidebar(): React.JSX.Element {
  const sleepView = sleepGuardView(useStore((s) => s.sleepGuard))
  const runModeNow = useStore((s) => s.settings?.settings.runMode ?? DEFAULT_RUN_MODE)
  const reportErrorNow = useStore((s) => s.reportError)
  const openSettings = useStore((s) => s.openSettings)
  const coordinatorOn = useCoordinator((s) => s.enabled)
  const coordinatorUnread = useCoordinator((s) => hasUnread(s.view))
  const projects = useStore((s) => s.projects)
  const collapsed = useStore((s) => s.panelsCollapsed.left)
  const currentSlug = useStore((s) => s.currentSlug)
  const sessions = useStore((s) => s.sessions)
  const selected = useStore((s) => s.selected)
  const select = useStore((s) => s.select)
  const switchProject = useStore((s) => s.switchProject)
  const startedProjects = useStore((s) => s.startedProjects)
  const backgroundProjects = useStore((s) => s.backgroundProjects)
  const stopProjectAndClose = useStore((s) => s.stopProjectAndClose)
  const openNewProject = useStore((s) => s.openNewProject)
  const openProjectSettings = useStore((s) => s.openProjectSettings)
  const openRestartDialog = useStore((s) => s.openRestartDialog)
  const openArchiveDialog = useStore((s) => s.openArchiveDialog)
  const archiveRequest = useActiveArchiveRequest(currentSlug ?? undefined)
  const openDeleteDialog = useStore((s) => s.openDeleteDialog)
  const [showArchived, setShowArchived] = useState(loadShowArchived)
  const archivedCount = projects.filter(isArchived).length
  const [projectMenu, setProjectMenu] = useState<{ x: number; y: number } | null>(null)
  const [switchMenu, setSwitchMenu] = useState<{ x: number; y: number } | null>(null)
  const closeSwitchMenu = useCallback(() => setSwitchMenu(null), [])
  const closeProjectMenu = useCallback(() => setProjectMenu(null), [])
  const currentProject = projects.find((p) => p.slug === currentSlug)
  const numbers = projectNumbers(orderStartedProjects(startedProjects, projects))
  const switchHint = projectSwitchHintKeys(numbers, currentSlug, isMacPlatform())
  const hasMainDraft = useStore((s) => !isEmptyDraft(s.mainDrafts[s.currentSlug ?? '']))
  const [width, setWidth] = useState(() => loadSidebarWidth(localStorage))
  const [resizing, setResizing] = useState(false)
  const asideRef = useRef<HTMLElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  useStickyRootHeads(listRef, '.root-head')
  const projectTextRef = useRef<HTMLSpanElement>(null)
  const projectNameRef = useRef<HTMLSpanElement>(null)
  const projectHibernated = currentProject ? isProjectHibernated(sessions) : false
  useFitProjectName(projectTextRef, projectNameRef, [currentProject?.name, projectHibernated])

  const startResize = (e: React.MouseEvent): void => {
    e.preventDefault()
    const left = asideRef.current?.getBoundingClientRect().left ?? 0
    setResizing(true)
    let latest = width
    const onMove = (ev: MouseEvent): void => {
      latest = widthFromSidebarPointer(ev.clientX, left)
      setWidth(latest)
    }
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      saveSidebarWidth(localStorage, latest)
      setResizing(false)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  const resetWidth = (): void => {
    setWidth(SIDEBAR_DEFAULT_WIDTH)
    saveSidebarWidth(localStorage, SIDEBAR_DEFAULT_WIDTH)
  }

  return (
    <>
    {collapsed ? <PanelEdgeHandle side="left" /> : null}
    <aside className={`sidebar${collapsed ? ' collapsed' : ''}`} ref={asideRef} style={{ width }} data-testid="sidebar" aria-hidden={collapsed || undefined}>
      <div
        className="sidebar-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整左栏宽度，双击恢复默认"
        data-testid="sidebar-resizer"
        onMouseDown={startResize}
        onDoubleClick={resetWidth}
      />
      {resizing ? <div className="drawer-resize-shield" /> : null}
      <div className="sidebar-project">
        <button
          type="button"
          className="project-switch"
          aria-haspopup="menu"
          aria-label="切换项目"
          title={projectSwitchTitle(isMacPlatform())}
          data-testid="project-switch"
          disabled={projects.length === 0}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            setSwitchMenu({ x: r.left, y: r.bottom })
          }}
        >
          {currentProject ? (
            <>
              <ProjectIconView project={currentProject} size={40} />
              <span className="project-switch-text" ref={projectTextRef}>
                <span className="project-switch-name" title={currentProject.name} ref={projectNameRef}>
                  {currentProject.name}
                  {projectHibernated ? (
                    <span className="badge badge-dormant" title="项目空闲，所有会话已休眠；有新消息时自动唤醒" data-testid="project-hibernated">
                      已休眠
                    </span>
                  ) : null}
                </span>
                <span className="project-switch-sub mono" title={`${currentProject.slug} · ${currentProject.mainBranch}`}>
                  {currentProject.slug} · {currentProject.mainBranch}
                </span>
              </span>
              <span className="caret">▾</span>
              {switchHint ? <KbdHint keys={switchHint} className="kbd-hint-switch" /> : null}
            </>
          ) : (
            <span className="project-switch-name">{projects.length === 0 ? '暂无项目' : '选择项目…'}</span>
          )}
        </button>
        {currentSlug !== null ? (
          <button
            type="button"
            className="btn small"
            aria-label="项目菜单"
            aria-haspopup="menu"
            title="项目设置 / 重启全部会话 / 关闭 · 归档 · 删除项目"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect()
              setProjectMenu({ x: r.right, y: r.bottom })
            }}
          >
            ⚙
          </button>
        ) : null}
        <PanelCollapseButton side="left" />
      </div>
      {switchMenu ? (
        <PopMenu
          anchor={switchMenu}
          items={[
            ...menuProjects(visibleProjects(projects, showArchived), startedProjects).map((p) => ({
              key: p.slug,
              label: isArchived(p) ? `${p.name}（已归档 · 点击恢复）` : backgroundProjects.includes(p.slug) ? `${p.name}（后台运行中）` : p.name,
              icon: <ProjectIconView project={p} size={22} />,
              active: p.slug === currentSlug,
              shortcut: numbers.has(p.slug) ? `⌃${numbers.get(p.slug)}` : undefined,
              testId: `project-item-${p.slug}`,
              onClick: () => (isArchived(p) ? openArchiveDialog(p.slug, 'restore') : void switchProject(p.slug))
            })),
            ...(archivedCount > 0
              ? [
                  {
                    key: '__toggle-archived',
                    label: showArchived ? '隐藏已归档' : `显示已归档（${archivedCount}）`,
                    keepOpen: true,
                    testId: 'toggle-archived',
                    onClick: () => {
                      saveShowArchived(!showArchived)
                      setShowArchived(!showArchived)
                    }
                  }
                ]
              : [])
          ]}
          onClose={closeSwitchMenu}
        />
      ) : null}
      <RestartProgressBar />
      <SidebarArchiveBanner slug={currentSlug} />
      {projectMenu ? (
        <PopMenu
          anchor={projectMenu}
          items={[
            { label: commandLabel('projectSettings'), onClick: openProjectSettings },
            { label: commandLabel('restartSessions'), onClick: () => openRestartDialog({ kind: 'all' }) },
            ...(currentSlug !== null
              ? [
                  { label: commandLabel('stopProject'), title: '停止全部 agent 和 Monitor 脚本，窗口一起关闭，下次打开可接着做', testId: 'project-stop-close', onClick: () => void stopProjectAndClose(currentSlug) },
                  { label: archiveRequest ? '继续归档…' : commandLabel('archiveProject'), testId: 'project-archive', onClick: () => openArchiveDialog(currentSlug, 'archive') },
                  { label: '删除项目…', danger: true, testId: 'project-delete', onClick: () => openDeleteDialog(currentSlug) }
                ]
              : [])
          ]}
          onClose={closeProjectMenu}
        />
      ) : null}
      <div className="sidebar-list" ref={listRef}>
        {currentSlug !== null ? (
          <>
            <div className={`row main-row${selected === 'main' ? ' active' : ''}`} onClick={() => select('main')}>
              <span className="star">★</span>
              <div className="row-body">
                <div className="row-title">
                  主入口
                  {hasMainDraft ? (
                    <span className="draft-mark" title="主入口有未发送的草稿" data-testid="main-draft-mark">
                      ✎
                    </span>
                  ) : null}
                </div>
              </div>
              <KbdHint keys={shortcutKeys('focusMain')} className="kbd-hint-row" />
            </div>
            <SessionGroups slug={currentSlug} sessions={sessions} />
            <AppMergeRow slug={currentSlug} />
            <FullTestRow slug={currentSlug} />
            <ResearchRows slug={currentSlug} />
            <MonitorGroup slug={currentSlug} />
            <SchedulerGroup slug={currentSlug} />
          </>
        ) : null}
      </div>
      <div className="sidebar-footer">
        {/* 已打开项目的窗口：新开一个窗口直接进入新建项目表单（与 ⇧⌘N 相同），原窗口不变；空窗口仍在本窗口打开（TK-299）。TK-465：单行工具栏，放不下的收进「⋯」 */}
        <SidebarToolbar
          entries={[
            { id: 'help', label: '帮助', hint: '术语表、项目如何运转、常见问题', icon: <HelpIcon />, onClick: () => useStore.getState().openHelp(), testId: 'open-help' },
            { id: 'overview', label: '总览', shortcut: shortcutKeys('overview'), hint: '打开总览窗口', icon: <OverviewIcon />, onClick: () => void window.flagship.openOverviewWindow(), testId: 'open-overview' },
            ...(coordinatorOn ? [{ id: 'coordinator', label: COORDINATOR_NAME, shortcut: shortcutKeys('coordinator'), hint: '能查所有项目的情况，回答你的问题', icon: <CoordinatorIcon />, onClick: () => useCoordinator.getState().toggle(), testId: 'open-coordinator', coordinatorToggle: true, unread: coordinatorUnread }] : []),
            { id: 'cost', label: '状态窗口', shortcut: shortcutKeys('cost'), icon: <CostIcon />, onClick: () => void window.flagship.openCostWindow().catch(() => undefined), testId: 'open-cost' },
            { id: 'settings', label: '设置', shortcut: shortcutKeys('settings'), hint: '全局设置：模型、运行模式、通知、更新等', icon: <SettingsIcon />, onClick: () => openSettings(), testId: 'open-settings' }
          ]}
          primary={{
            title: currentSlug !== null ? '在新窗口中新建项目（⇧⌘N）' : '新建项目（⇧⌘N）',
            shortcut: shortcutKeys('newWindow'),
            onClick: () => (currentSlug !== null ? void window.flagship.openNewProjectWindow().catch(() => undefined) : openNewProject())
          }}
        />
        <div className="app-version">
          <span title="版本号">{versionLabel(undefined, 'unknown')}</span>
          <CommitIcon />
          {sleepView ? (
            <span className="sleep-guard" title={sleepView.title} data-testid="sleep-guard">
              {sleepView.icon}
            </span>
          ) : null}
          <select
            className="ui-select run-mode-select"
            aria-label="运行模式"
            title={`运行模式（所有项目共用）：${RUN_MODE_HINT[runModeNow]}；切换后下一轮派单起生效`}
            value={runModeNow}
            onChange={(e) => window.flagship.updateSettings({ runMode: e.target.value === DEFAULT_RUN_MODE ? null : (e.target.value as RunMode) }).catch((err: unknown) => reportErrorNow(`切换运行模式失败：${err instanceof Error ? err.message : String(err)}`))}
            data-testid="run-mode-switch"
          >
            {RUN_MODES.map((m) => (
              <option key={m} value={m}>
                {RUN_MODE_LABEL[m]}
              </option>
            ))}
          </select>
          <label className="availability-field">
            独占
            <AvailabilitySelect testId="availability-switch" className="run-mode-select" />
          </label>
        </div>
      </div>
    </aside>
    </>
  )
}

/** 构建提交：只显示图标，悬停看 hash（D-134） */
function CommitIcon(): React.JSX.Element | null {
  if (BUILD_COMMIT === 'unknown') return null
  const title = `构建提交 ${BUILD_COMMIT.slice(0, 7)}`
  return (
    <span className="commit-icon" role="img" aria-label={title} title={title} data-testid="build-commit">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
        <circle cx="8" cy="8" r="3" />
        <path d="M1 8h4M11 8h4" />
      </svg>
    </span>
  )
}
