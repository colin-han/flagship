import { useEffect } from 'react'
import { effectiveReleaseBranch } from '@shared/release'
import { orderStartedProjects, projectAt } from '@shared/projectOrder'
import { useStore } from './store'
import { useCoordinator } from './coordinatorStore'
import { useResources } from './resourceStore'
import { waitOfState } from './useWait'
import { canGoBack, canGoForward, detailNavDirection, isPinToggleKey, isSplitToggleKey, splitFocusDirection } from './drawerLogic'
import { isRoadmapRef, ROADMAP_REF } from './components/labels'
import { layoutShortcut } from './layoutLogic'
import { panelTabShortcut } from './rightPanelLogic'
import { mainExpanded } from './mainView'
import { loadMainFoldsFor } from './rightPanelLogic'
import { auxTargets, createHintTracker, isRoadmapKey, primaryTargets, projectSwitchIndex, resolveShortcut, shortcutAction } from './shortcuts'
import { isQuestionCycleKey, nextQuestionRef } from './questionCycle'
import { splitDiscussions } from './discussionArchive'
import { isDiscussionUnread } from '@flagship/board-core'

const isMac = (): boolean => typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)

/**
 * 全局快捷键（TK-154），挂在 App 上、每个窗口各自响应：
 * ⌘J / ⌘K / ⇧F12 收放左栏 / 右栏 / 两边（TK-405）；⇧⌘B / ⇧⌘G / ⇧⌘F 切换右栏页签（再按一次收起，TK-512）；
 * ⌘E 聚焦主入口（不在主入口页时先切回）、⌘1~9 打开讨论 / 任务并聚焦输入框、⌥⌘1~9 打开 Monitor / scheduler 详情、⌃1~9 切换到第 n 个已启动的项目（TK-180）；
 * 同时检测修饰键按住，驱动 {@link useStore} 的 heldMods（快捷键提示）。
 * 捕获阶段处理，终端（xterm）与输入框都不会先吃掉这些组合键。状态窗口 ⌘⇧C 在应用菜单里注册（见 appMenu.ts）。
 */
export function useGlobalShortcuts(): void {
  useEffect(() => {
    const mac = isMac()
    const tracker = createHintTracker({
      onChange: (held) => useStore.getState().setHeldMods(held)
    })
    // ⌘D（TK-648）：上一次按键取定的循环顺序；连续按时沿用，打开即已读不改变顺序
    let questionCycle: string[] | null = null
    // 上一次 ⌘D 打开的讨论：关闭详情后再按，仍从它的下一个继续
    let lastQuestion: string | null = null
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      tracker.keydown(e)
      const n = projectSwitchIndex(e, mac)
      if (n !== null) {
        // ⌃数字：切换项目（输入框 / 终端聚焦时也生效，且不输入数字）；没有对应项目时也吞掉按键
        e.preventDefault()
        e.stopPropagation()
        const state = useStore.getState()
        const slug = projectAt(orderStartedProjects(state.startedProjects, state.projects), n)
        if (slug !== undefined && slug !== state.currentSlug) void state.switchProject(slug)
        return
      }
      const layout = layoutShortcut(e, mac)
      if (layout !== null) {
        // ⌘J / ⌘K / ⇧F12（TK-405）：收放左栏 / 右栏 / 两边；输入框与终端聚焦时也生效，不输入字符、不发给 claude
        e.preventDefault()
        e.stopPropagation()
        useStore.getState().togglePanels(layout)
        return
      }
      const panelTab = panelTabShortcut(e, mac)
      if (panelTab !== null) {
        // ⇧⌘B / ⇧⌘G / ⇧⌘F（TK-512）：右栏页签；已在该页签则收起右栏，否则展开并切换；输入框与终端聚焦时也生效，不输入字符、不发给 claude
        const st = useStore.getState()
        if (st.currentSlug === null) return
        e.preventDefault()
        e.stopPropagation()
        st.pressPanelTab(panelTab)
        return
      }
      const pane = splitFocusDirection(e, mac)
      if (pane !== null) {
        // ⌥⌘← / ⌥⌘→（TK-341）：分屏（详情面板钉住且已打开）时在两栏之间切换焦点；否则不处理
        const st = useStore.getState()
        if (st.currentSlug === null || !st.detailPinned || st.detailRef === null) return
        e.preventDefault()
        e.stopPropagation()
        useCoordinator.getState().hide()
        st.focusPane(pane)
        return
      }
      const nav = detailNavDirection(e, mac)
      if (nav !== null) {
        // ⌘← / ⌘→（TK-459）：详情面板后退 / 前进；输入框里保持系统默认（detailNavDirection 已排除），走不动时不吞按键
        const st = useStore.getState()
        if (st.currentSlug === null || st.detailRef === null) return
        if (!(nav === 'back' ? canGoBack(st.detailNav) : canGoForward(st.detailNav))) return
        e.preventDefault()
        e.stopPropagation()
        st.detailGo(nav)
        return
      }
      if (isRoadmapKey(e, mac)) {
        // ⇧⌘M：打开 / 关闭 Roadmap 面板（TK-183）
        e.preventDefault()
        e.stopPropagation()
        const st = useStore.getState()
        if (st.currentSlug === null) return
        if (isRoadmapRef(st.detailRef)) st.closeDetail()
        else {
          useCoordinator.getState().hide()
          st.openDetail(ROADMAP_REF)
        }
        return
      }
      if (isPinToggleKey(e, mac) || isSplitToggleKey(e, mac)) {
        // ⇧⌘P / ⇧⌘\（TK-354）：切换当前详情面板的 Pin / 钉住；没有对应功能时不吞按键
        const st = useStore.getState()
        if (st.currentSlug === null) return
        if (isPinToggleKey(e, mac)) {
          if (!st.toggleDetailPin()) return
        } else {
          if (st.detailRef === null) return
          st.setDetailPinned(!st.detailPinned)
        }
        e.preventDefault()
        e.stopPropagation()
        return
      }
      if (isQuestionCycleKey(e, mac)) {
        // ⌘D（TK-648）：逐个打开等你回答的讨论；输入框、讨论回复框里也生效（草稿保留）；有确认框或干预终端时不响应，按键照常交给对方
        const st = useStore.getState()
        if (st.currentSlug === null || st.intervening !== null || document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return
        e.preventDefault()
        e.stopPropagation()
        const active = splitDiscussions(st.discussions, st.events, Date.now()).active
        const asks = st.discussions.filter((d) => d.status === 'needs-user').map((d) => d.id)
        const res = nextQuestionRef({
          asks,
          rightOrder: active.map((d) => d.id),
          isUnread: (id) => {
            const d = st.discussions.find((x) => x.id === id)
            return d !== undefined && isDiscussionUnread(d, st.discussionReads)
          },
          current: st.detailRef ?? lastQuestion,
          cycle: questionCycle
        })
        if (res === null) {
          st.setQuestionHint('没有等你回答的讨论')
          return
        }
        questionCycle = res.cycle
        lastQuestion = res.ref
        st.openDetail(res.ref)
        return
      }
      const action = shortcutAction(e, mac)
      if (action === null) return
      const s = useStore.getState()
      if (s.currentSlug === null) return
      e.preventDefault()
      e.stopPropagation()
      const project = s.projects.find((p) => p.slug === s.currentSlug)
      const primary = primaryTargets(s.discussions, s.events, s.tasks, Date.now(), effectiveReleaseBranch(project) !== undefined, s.phases, (t) => mainExpanded(t, s.mainFolds[s.currentSlug ?? ''] ?? loadMainFoldsFor(localStorage, s.currentSlug ?? '')), waitOfState(s, useResources.getState().snapshot, Date.now()))
      const effect = resolveShortcut(action, primary, auxTargets(s.monitors, s.schedulers))
      if (effect === null) return
      // 焦点要移到主入口或详情面板
      useCoordinator.getState().hide()
      if (effect.kind === 'focusMain') {
        s.select('main')
        if (!s.detailPinned) s.closeDetail() // 主入口已有焦点时不会再触发 onFocus，这里显式收起详情面板（TK-196）；钉住（分屏）时面板保留
        s.requestFocus('main')
        return
      }
      s.openDetail(effect.ref)
      if (effect.focus) s.requestFocus(effect.ref)
    }
    const onKeyUp = (e: KeyboardEvent): void => tracker.keyup(e)
    const onBlur = (): void => tracker.blur()
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', onBlur)
      tracker.dispose()
      useStore.getState().setHeldMods(null)
    }
  }, [])
}
