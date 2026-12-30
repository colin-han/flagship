import type { FullTestView } from '@shared/fullTest'
import { create } from 'zustand'

/** 当前项目的全量测试状态，由主进程推送，每个窗口一份。 */
interface FullTestUiState {
  view: FullTestView | null
  /** 打开某个项目：订阅推送并取初始状态，返回取消订阅函数 */
  watch(): () => void
}

export const useFullTest = create<FullTestUiState>((set) => ({
  view: null,
  watch() {
    let pushed = false
    let alive = true
    set({ view: null })
    const off = window.flagship.onFullTest((view) => {
      pushed = true
      set({ view })
    })
    // 推送比首次查询先到时，以推送为准
    window.flagship.fullTestView().then((view) => alive && !pushed && set({ view })).catch(() => undefined)
    return () => {
      alive = false
      off()
    }
  }
}))
