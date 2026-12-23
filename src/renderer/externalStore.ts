import { create } from 'zustand'
import type { ExternalSnapshot } from '@shared/externalMessages'

/** 外部程序的来源名单与待确认的新来源（D-117）：由主进程推送，每个窗口一份。 */
interface ExternalUiState extends ExternalSnapshot {
  /** 订阅主进程推送并拉取初始状态，返回取消订阅函数 */
  init(): () => void
}

export const useExternal = create<ExternalUiState>((set) => ({
  sources: [],
  pending: [],
  init() {
    let alive = true
    const off = window.flagship.onExternalChanged((snap) => set(snap))
    void window.flagship.externalSnapshot().then((snap) => alive && set(snap)).catch(() => undefined)
    return () => {
      alive = false
      off()
    }
  }
}))
