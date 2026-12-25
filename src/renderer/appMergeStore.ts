import type { AppMergeView } from '@shared/appMerge'
import { create } from 'zustand'

/** 当前项目的「app 自动合并」状态（TK-557），由主进程推送，每个窗口一份。 */
interface AppMergeUiState {
  view: AppMergeView | null
  open: boolean
  setOpen(open: boolean): void
  /** 打开某个项目：订阅推送并取初始状态，返回取消订阅函数 */
  watch(): () => void
}

export const useAppMerge = create<AppMergeUiState>((set) => ({
  view: null,
  open: false,
  setOpen: (open) => set({ open }),
  watch() {
    let pushed = false
    let alive = true
    set({ view: null, open: false })
    const off = window.flagship.onAppMerge((view) => {
      pushed = true
      set({ view })
    })
    // 推送比首次查询先到时，以推送为准
    window.flagship.appMergeView().then((view) => alive && !pushed && set({ view })).catch(() => undefined)
    return () => {
      alive = false
      off()
    }
  }
}))
