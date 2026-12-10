import { create } from 'zustand'
import type { ResourcePendingCard, ResourceSnapshot } from '@shared/resources'

/** 资源与独占锁在界面里的共享状态（TK-493）：快照与待确认的独占申请，由主进程推送，每个窗口一份。 */
interface ResourceUiState {
  snapshot: ResourceSnapshot | null
  pending: ResourcePendingCard[]
  /** 订阅主进程推送并拉取初始状态，返回取消订阅函数 */
  init(): () => void
  /** 在本地移除一批已处理的确认卡（点击后立即消失，不等推送） */
  dropPending(batch: string): void
}

export const useResources = create<ResourceUiState>((set, get) => ({
  snapshot: null,
  pending: [],
  init() {
    const api = window.flagship
    let alive = true
    const refreshPending = (): void => {
      void api.resourcePendingList().then((pending) => alive && set({ pending })).catch(() => undefined)
    }
    void api.resourceSnapshot().then((snapshot) => alive && set({ snapshot })).catch(() => undefined)
    refreshPending()
    const offs = [
      api.onResourceChanged((snapshot) => {
        set({ snapshot })
        // 申请被批准 / 拒绝 / 撤销后，待确认列表随之变化
        refreshPending()
      }),
      api.onResourcePending((card) => set((s) => ({ pending: [...s.pending.filter((c) => c.requests[0]?.batch !== card.requests[0]?.batch), card] })))
    ]
    return () => {
      alive = false
      offs.forEach((off) => off())
    }
  },
  dropPending(batch) {
    set({ pending: get().pending.filter((c) => c.requests[0]?.batch !== batch) })
  }
}))
