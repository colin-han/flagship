import type { ResearchView } from '@shared/research'
import { create } from 'zustand'

/** 当前项目进行中的调研，由主进程推送，每个窗口一份。 */
interface ResearchUiState {
  view: ResearchView | null
  /** 打开某个项目：订阅推送并取初始状态，返回取消订阅函数 */
  watch(): () => void
}

export const useResearch = create<ResearchUiState>((set) => ({
  view: null,
  watch() {
    let pushed = false
    let alive = true
    set({ view: null })
    const off = window.flagship.onResearch((view) => {
      pushed = true
      set({ view })
    })
    // 推送比首次查询先到时，以推送为准
    window.flagship.researchView().then((view) => alive && !pushed && set({ view })).catch(() => undefined)
    return () => {
      alive = false
      off()
    }
  }
}))
