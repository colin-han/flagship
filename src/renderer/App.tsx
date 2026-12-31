import { AppMergePage } from './components/AppMergePage'
import { FullTestPage } from './components/FullTestPage'
import { FULL_TEST_PAGE, MERGE_PAGE } from './interventionLogic'
import { useEffect, useMemo } from 'react'
import { themeColorOf } from '@shared/projectTheme'
import { shortcutKeys } from '@shared/shortcutRegistry'
import { useStore } from './store'
import { Sidebar } from './components/Sidebar'
import { PanelEdgeHandle } from './components/PanelToggle'
import { MainEntry } from './components/MainEntry'
import { TerminalView } from './components/TerminalView'
import { RightPanel } from './components/RightPanel'
import { DetailDrawer } from './components/DetailDrawer'
import { NewProject } from './components/NewProject'
import { ProjectSettings } from './components/ProjectSettings'
import { useCoordinator, useCoordinatorShortcut } from './coordinatorStore'
import { CoordinatorFloat } from './components/CoordinatorChat'
import { SettingsPanel } from './components/SettingsPanel'
import { LoadingScreen } from './components/LoadingScreen'
import { RestartNotice } from './components/RestartNotice'
import { RestartDialog } from './components/RestartDialog'
import { DisableWorkerDialog } from './components/DisableWorkerDialog'
import { NetworkConfirmDialog } from './components/NetworkConfirmDialog'
import { AgentConfirmDialog } from './components/AgentConfirmDialog'
import { DeleteProjectDialog } from './components/DeleteProjectDialog'
import { QuarantineDialog } from './components/QuarantineDialog'
import { ArchiveDialog } from './components/ArchiveDialog'
import { useArchiveRequests } from './archiveRequests'
import { LoginPrompt } from './components/LoginPrompt'
import { StrayDialog } from './components/StrayDialog'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { WelcomeDialog } from './components/WelcomeDialog'
import { OnboardingCard } from './components/OnboardingCard'
import { SearchPalette } from './components/SearchPalette'
import { useGlobalShortcuts } from './useGlobalShortcuts'
import { KbdHint } from './components/KbdHint'
import { TitleBar } from './components/TitleBar'
import { ResourceConfirmDialog } from './components/ResourceConfirmDialog'
import { useResources } from './resourceStore'
import { ExternalConfirmDialog } from './components/ExternalConfirmDialog'
import { useExternal } from './externalStore'
import { Mascot } from './components/Mascot'

function ErrorBanner(): React.JSX.Element | null {
  const appErrors = useStore((s) => s.appErrors)
  const dismiss = useStore((s) => s.dismissAppError)
  if (appErrors.length === 0) return null
  return (
    <div className="error-banner" role="alert">
      {appErrors.map((message) => (
        <div className="error-item" key={message}>
          <span>{message}</span>
          <button type="button" aria-label="关闭" onClick={() => dismiss(message)}>
            ✕
          </button>
        </div>
      ))}
    </div>
  )
}

function Center(): React.JSX.Element {
  const currentSlug = useStore((s) => s.currentSlug)
  const selected = useStore((s) => s.selected)
  const newProjectOpen = useStore((s) => s.newProjectOpen)
  const projectSettingsOpen = useStore((s) => s.projectSettingsOpen)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const openNewProject = useStore((s) => s.openNewProject)
  const projectCount = useStore((s) => s.projects.length)
  const projects = useStore((s) => s.projects)
  const backgroundProjects = useStore((s) => s.backgroundProjects)
  const switchProject = useStore((s) => s.switchProject)
  const background = projects.filter((p) => backgroundProjects.includes(p.slug))

  if (settingsOpen) return <SettingsPanel />
  if (newProjectOpen) return <NewProject />
  if (projectSettingsOpen && currentSlug !== null) return <ProjectSettings />
  if (currentSlug === null) {
    return (
      <div className="empty-state">
        <Mascot pose="point" size={112} className="empty-mascot" />
        <h2>还没有打开的项目</h2>
        <p>{projectCount > 0 ? '从左上角选择一个项目，或创建新项目。' : '创建第一个项目，让一队 Claude 会话开始工作。'}</p>
        {projectCount === 0 ? (
          <OnboardingCard testid="onboarding-empty" title="三步开始">
            <ol className="onboarding-steps">
              <li>选一个本地 git 仓库，创建项目（确认主工作分支，团队的改动都合并到这里）。</li>
              <li>在主入口告诉团队你要做什么。</li>
              <li>在右侧「话题」里回答问题，在「任务」里看进度。</li>
            </ol>
            <p className="hint">前提：已安装并登录 claude 命令行，仓库是 git 仓库。</p>
          </OnboardingCard>
        ) : null}
        <button type="button" className="btn primary" onClick={openNewProject} title="新建项目（⇧⌘N）">
          ＋ 新项目
          <KbdHint keys={shortcutKeys('newWindow')} className="kbd-hint-inline" />
        </button>
        {background.length > 0 ? (
          <div className="empty-background" data-testid="empty-background">
            <h3>后台运行中的项目</h3>
            {background.map((p) => (
              <button key={p.slug} type="button" className="btn" onClick={() => void switchProject(p.slug)} data-testid={`empty-background-${p.slug}`}>
                {p.name} · 后台运行中，点击打开
              </button>
            ))}
          </div>
        ) : null}
      </div>
    )
  }
  if (selected === 'main') return <MainEntry />
  if (selected === MERGE_PAGE) return <AppMergePage />
  if (selected === FULL_TEST_PAGE) return <FullTestPage />
  return <TerminalView key={selected} name={selected} />
}

export function App(): React.JSX.Element {
  const init = useStore((s) => s.init)
  const stopping = useStore((s) => s.stopping)
  const gateKind = useStore((s) => s.restartGate.gate.kind)
  useEffect(() => init(), [init])
  const initResources = useResources((s) => s.init)
  useEffect(() => initResources(), [initResources])
  const initExternal = useExternal((s) => s.init)
  useEffect(() => initExternal(), [initExternal])
  // 归档前沟通（§11）：进行中的归档请求与「确认框可以弹出」推送
  const initArchiveRequests = useArchiveRequests((s) => s.init)
  useEffect(() => initArchiveRequests(), [initArchiveRequests])
  const initCoordinator = useCoordinator((s) => s.init)
  useEffect(() => initCoordinator(), [initCoordinator])
  useCoordinatorShortcut()
  useGlobalShortcuts()
  const projects = useStore((s) => s.projects)
  const currentSlug = useStore((s) => s.currentSlug)
  // 全局设置页占满中栏与右栏（TK-327）：话题 / 任务 / Git 与设置无关，隐藏后内容区放得下键值表格
  const settingsOpen = useStore((s) => s.settingsOpen)
  // 新建项目页：左右两栏完全不渲染（不是收起），中栏占满窗口；离开后按原来的折叠状态恢复（panelsCollapsed 不动）
  const newProjectOpen = useStore((s) => s.newProjectOpen)
  const rightCollapsed = useStore((s) => s.panelsCollapsed.right)
  // 详情面板钉住（分屏，TK-341）：打开了详情、钉住了、且中栏正在显示主入口 / 终端（设置、新建项目等覆盖页不分屏）
  const split = useStore((s) => s.detailPinned && s.detailRef !== null && s.currentSlug !== null && !s.settingsOpen && !s.newProjectOpen && !s.projectSettingsOpen)
  const themeStyle = useMemo(() => {
    const cur = projects.find((p) => p.slug === currentSlug)
    return cur ? ({ '--project-color': themeColorOf(cur, projects) } as React.CSSProperties) : undefined
  }, [projects, currentSlug])
  // header 标题：新建项目页 / 没有打开项目时只显示「Flagship」（TK-494）
  const titleProject = newProjectOpen ? undefined : projects.find((p) => p.slug === currentSlug)?.name

  return (
    <div className="app" data-restart-gate={gateKind} style={themeStyle}>
      <TitleBar title={titleProject} scope={newProjectOpen || currentSlug === null ? 'app' : 'project'} />
      <LoadingScreen />
      <ErrorBanner />
      <RestartNotice />
      <RestartDialog />
      <DisableWorkerDialog />
      <DeleteProjectDialog />
      <QuarantineDialog />
      <ArchiveDialog />
      <LoginPrompt />
      <StrayDialog />
      <ShortcutsDialog />
      <WelcomeDialog />
      <SearchPalette />
      <NetworkConfirmDialog />
      <ResourceConfirmDialog />
      <ExternalConfirmDialog />
      <AgentConfirmDialog />
      <CoordinatorFloat />
      {stopping ? (
        <div className="stopping-overlay" role="status">
          正在停止 agent…
        </div>
      ) : null}
      <div className="layout">
        {newProjectOpen ? null : <Sidebar />}
        <main className="center">
          {split ? (
            <div className="center-split" data-testid="center-split">
              <div className="center-left" data-testid="center-left">
                <Center />
              </div>
              <DetailDrawer placement="split" />
            </div>
          ) : (
            <Center />
          )}
        </main>
        {settingsOpen || newProjectOpen ? null : (
          <aside className={`board-slot${rightCollapsed ? ' collapsed' : ''}`} data-testid="board-slot">
            {rightCollapsed ? <PanelEdgeHandle side="right" /> : null}
            <RightPanel />
            {split ? null : <DetailDrawer />}
          </aside>
        )}
      </div>
    </div>
  )
}
