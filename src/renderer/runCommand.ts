import { COMMANDS, MENU_COMMAND_IDS, type CommandId, type MenuCommandId } from '@shared/commandCatalog'
import { ITEMS } from '@shared/settingsCatalog'
import { useCoordinator } from './coordinatorStore'
import { useStore } from './store'

/** 执行 ⌘P 里选中的操作：走和应用菜单、左栏 ⚙ 菜单相同的函数，原有的确认框照常弹出。 */
export function runCommand(target: string): void {
  const id = COMMANDS.find((c) => c.id === target)?.id
  if (!id) return
  if ((MENU_COMMAND_IDS as readonly CommandId[]).includes(id)) {
    void window.flagship.runMenuCommand(id as MenuCommandId)
    return
  }
  const st = useStore.getState()
  const slug = st.currentSlug
  const actions: Record<Exclude<CommandId, MenuCommandId>, () => void> = {
    stopProject: () => {
      if (slug !== null) void st.stopProjectAndClose(slug)
    },
    archiveProject: () => {
      if (slug !== null) st.openArchiveDialog(slug, 'archive')
    },
    restartSessions: () => st.openRestartDialog({ kind: 'all' }),
    projectSettings: () => st.openProjectSettings(),
    newProject: () => st.openNewProject(),
    overview: () => void window.flagship.openOverviewWindow(),
    status: () => void window.flagship.openCostWindow().catch(() => undefined),
    settings: () => st.openSettings(),
    coordinator: () => {
      useCoordinator.getState().setPane(true)
      useCoordinator.getState().focusInput()
    },
    help: () => st.openHelp(),
    welcome: () => useStore.setState({ welcomeOpen: true, shortcutsOpen: false }),
    shortcuts: () => useStore.setState({ shortcutsOpen: true })
  }
  actions[id as Exclude<CommandId, MenuCommandId>]()
}

/** 打开设置页并定位到 `global:<id>` / `project:<id>`。 */
export function openSetting(target: string): void {
  const colon = target.indexOf(':')
  const itemId = target.slice(colon + 1)
  const st = useStore.getState()
  if (target.slice(0, colon) === 'project') return st.openProjectSettingsAt(itemId)
  const item = ITEMS.find((i) => i.id === itemId)
  if (item) st.openSettingsAt(item.section, itemId)
}
