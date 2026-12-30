import { useEffect } from 'react'
import { create } from 'zustand'
import { answerIdOf, DEFAULT_COORDINATOR_SLOT, type CoordinatorView } from '@shared/coordinator'
import type { ModelSlot } from '@shared/modelProfiles'
import { isCoordinatorKey } from './shortcuts'
import { setFocusLeaveHandler } from './focusLeave'
import { useStore } from './store'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 对话框与 memory 没提交的内容存在本机：总览会自动关闭，草稿不能跟着丢；各窗口共用 */
const DRAFT_KEY = 'flagship.coordinator.draft'
const MEMORY_DRAFT_KEY = 'flagship.coordinator.memoryDraft'

const read = (key: string): string => {
  try {
    return localStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}
const write = (key: string, text: string): void => {
  try {
    if (text === '') localStorage.removeItem(key)
    else localStorage.setItem(key, text)
  } catch {
    // 存储不可用时只在本窗口有效
  }
}

export interface MemoryDraft {
  text: string
  /** 开始编辑时的版本 */
  version: string
}

export const loadMemoryDraft = (): MemoryDraft | null => {
  try {
    const v = JSON.parse(read(MEMORY_DRAFT_KEY)) as Partial<MemoryDraft>
    return typeof v.text === 'string' && typeof v.version === 'string' ? { text: v.text, version: v.version } : null
  } catch {
    return null
  }
}
export const saveMemoryDraft = (d: MemoryDraft | null): void => write(MEMORY_DRAFT_KEY, d ? JSON.stringify(d) : '')

export const hasUnread = (view: CoordinatorView | null): boolean => view?.messages.some((m) => m.unread) === true

/** 流式文字：替换已有的回答，或插到它的问题后面。 */
export function withAnswerText(view: CoordinatorView, id: string, text: string): CoordinatorView {
  if (view.messages.some((m) => m.id === id)) return { ...view, messages: view.messages.map((m) => (m.id === id ? { ...m, text } : m)) }
  const at = view.messages.findIndex((m) => answerIdOf(m.id) === id)
  if (at < 0) return view
  return { ...view, messages: [...view.messages.slice(0, at + 1), { id, role: 'assistant', text, at: view.messages[at].at }, ...view.messages.slice(at + 1)] }
}

interface CoordinatorUiState {
  enabled: boolean
  slot: ModelSlot
  view: CoordinatorView | null
  error: string | null
  draft: string
  /** 能点开的项目 */
  slugs: ReadonlySet<string>
  /** memory 变了几次，面板据此重新读取 */
  memoryRev: number
  /** 本窗口里浮动窗口是否打开 */
  open: boolean
  tab: 'chat' | 'config'
  /** 每次要求聚焦输入框加一 */
  focusSeq: number
  init(): () => void
  /** 打开浮动窗口并聚焦，记下原来的焦点 */
  show(): void
  /** restoreFocus：手动关闭时焦点回到打开前的位置；因焦点移走而关闭时不抢焦点 */
  hide(restoreFocus?: boolean): void
  toggle(): void
  setTab(tab: 'chat' | 'config'): void
  /** 打开、切到对话并聚焦输入框 */
  focusInput(): void
  setDraft(text: string): void
  send(): Promise<void>
  retry(id: string): void
  stop(): void
  openRef(slug: string, ref: string): void
  setSlot(slot: ModelSlot): void
}

/** 发送失败后重发同一段文字时沿用编号，主进程据此去重 */
let pending: { id: string; text: string } | null = null
/** 打开浮动窗口前焦点所在的元素 */
let returnFocus: HTMLElement | null = null

export const useCoordinator = create<CoordinatorUiState>((set, get) => {
  const run = (p: Promise<unknown>, what: string): void => {
    p.then(() => set({ error: null })).catch((e: unknown) => set({ error: `${what}：${errMsg(e)}` }))
  }
  return {
    enabled: false,
    slot: DEFAULT_COORDINATOR_SLOT,
    view: null,
    error: null,
    draft: read(DRAFT_KEY),
    slugs: new Set(),
    memoryRev: 0,
    open: false,
    tab: loadMemoryDraft() ? 'config' : 'chat',
    focusSeq: 0,
    init() {
      const api = window.flagship
      let alive = true
      let pushed = false
      const loadView = (): void => {
        pushed = false
        // 推送比查询先到时，以推送为准
        api.coordinatorView().then((view) => alive && !pushed && set({ view })).catch((e: unknown) => alive && set({ error: `读取对话失败：${errMsg(e)}` }))
      }
      const loadSlugs = (): void => {
        api.listProjects().then((l) => alive && set({ slugs: new Set(l.filter((p) => !p.archived).map((p) => p.slug)) })).catch(() => undefined)
      }
      const apply = (s: { coordinator?: boolean; coordinatorSlot?: ModelSlot }): void => {
        const enabled = s.coordinator === true
        const was = get().enabled
        set({ enabled, slot: s.coordinatorSlot ?? DEFAULT_COORDINATOR_SLOT, ...(enabled ? {} : { open: false }) })
        if (enabled && !was) {
          loadView()
          loadSlugs()
        }
      }
      const onStorage = (e: StorageEvent): void => {
        if (e.key === DRAFT_KEY) set({ draft: e.newValue ?? '' })
      }
      window.addEventListener('storage', onStorage)
      const offs = [
        api.onSettingsChanged((v) => apply(v.settings)),
        api.onProjectsChanged(() => {
          if (get().enabled) loadSlugs()
        }),
        api.onCoordinator((ev) => {
          if (ev.t === 'memory') return set((s) => ({ memoryRev: s.memoryRev + 1 }))
          if (ev.t === 'opened') {
            // 设置页会盖住详情面板
            const st = useStore.getState()
            if (st.currentSlug !== ev.slug) return
            if (st.settingsOpen) st.closeSettings()
            // 跳到了本窗口的详情
            get().hide()
            return
          }
          if (ev.t === 'view') {
            pushed = true
            return set({ view: ev.view })
          }
          set((s) => (s.view ? { view: withAnswerText(s.view, ev.id, ev.text) } : s))
        })
      ]
      api.getSettings().then((v) => alive && apply(v.settings)).catch(() => undefined)
      return () => {
        alive = false
        window.removeEventListener('storage', onStorage)
        offs.forEach((off) => off())
        set({ enabled: false })
      }
    },
    show() {
      if (!get().enabled) return
      if (!get().open) returnFocus = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null
      set((s) => ({ open: true, focusSeq: s.focusSeq + 1 }))
    },
    hide(restoreFocus = false) {
      if (!get().open) return
      set({ open: false })
      if (restoreFocus && returnFocus?.isConnected) returnFocus.focus()
      returnFocus = null
    },
    toggle() {
      if (get().open) get().hide(true)
      else get().show()
    },
    setTab(tab) {
      set({ tab })
    },
    focusInput() {
      set({ tab: 'chat' })
      get().show()
    },
    setDraft(text) {
      write(DRAFT_KEY, text)
      set({ draft: text })
    },
    async send() {
      const text = get().draft
      if (text.trim() === '') return
      if (pending?.text !== text) pending = { id: crypto.randomUUID(), text }
      const { id } = pending
      try {
        await window.flagship.coordinatorSend(id, text)
        pending = null
        // 等待期间又改了内容就不清
        if (get().draft === text) get().setDraft('')
        set({ error: null })
      } catch (e) {
        set({ error: `发送失败：${errMsg(e)}` })
      }
    },
    retry(id) {
      run(window.flagship.coordinatorRetry(id), '重试失败')
    },
    stop() {
      run(window.flagship.coordinatorStop(), '停止失败')
    },
    openRef(slug, ref) {
      // 跳转成功后主进程广播 opened，本窗口的项目一致时由上面的 opened 处理关闭；失败留在窗口里显示原因（TK-650）
      run(window.flagship.coordinatorOpenRef(slug, ref), '打不开')
    },
    setSlot(slot) {
      run(window.flagship.updateSettings({ coordinatorSlot: slot === DEFAULT_COORDINATOR_SLOT ? null : slot }), '修改模型失败')
    }
  }
})

// 焦点被快捷键 / 命令移走时关闭浮动窗口（TK-650）：统一登记在这里，不关它的地方各自处理
setFocusLeaveHandler(() => useCoordinator.getState().hide())

/** ⇧⌘E：打开协调者并聚焦输入框，再按一次关闭；开关关着时不处理，按键照常往下传。 */
export function useCoordinatorShortcut(): void {
  useEffect(() => {
    const mac = /Mac/i.test(navigator.platform)
    const onKeyDown = (e: KeyboardEvent): void => {
      const st = useCoordinator.getState()
      if (e.isComposing || !isCoordinatorKey(e, mac) || !st.enabled) return
      e.preventDefault()
      e.stopPropagation()
      if (st.open) st.hide(true)
      else st.focusInput()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
}
