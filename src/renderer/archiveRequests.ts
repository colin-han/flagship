import { create } from 'zustand'
import { activeRequestOf, type ArchiveConfirmPush, type ArchiveRequest } from '@shared/archiveRequest'
import { useStore } from './store'

/**
 * 进行中的归档请求（归档前沟通，docs/requirements/project-archive.md §11）：
 * 总览卡片与侧栏据此显示「归档沟通中 / 待确认」和「继续归档」；主进程推「确认框可以弹出」时打开归档弹窗。
 */
interface ArchiveRequestsState {
  list: ArchiveRequest[]
  /** 订阅推送并拉一次列表；返回取消订阅 */
  init(): () => void
}

const isOverviewWindow = (): boolean => window.location.hash === '#overview'

/** 收到「确认框可以弹出」：overview=true 只由总览窗口弹（发起窗口已关闭）；否则是主进程只发给发起窗口的。 */
export function shouldPopConfirm(push: Pick<ArchiveConfirmPush, 'overview'>, overviewWindow: boolean): boolean {
  return push.overview === true ? overviewWindow : true
}

function pop(push: ArchiveConfirmPush): void {
  void useStore.getState().refreshProjects() // 弹窗标题要用项目名
  useStore.getState().openArchiveDialog(push.slug, 'archive')
}

export const useArchiveRequests = create<ArchiveRequestsState>((set) => ({
  list: [],
  init() {
    const offs = [
      window.flagship.onArchiveRequests((list) => set({ list })),
      window.flagship.onArchiveConfirm((push) => {
        if (!shouldPopConfirm(push, isOverviewWindow())) return
        if (push.overview) void window.flagship.takeArchiveConfirm().catch(() => null) // 已经弹了：清掉等总览来取的那一份
        pop(push)
      })
    ]
    void window.flagship
      .listArchiveRequests()
      .then((list) => set({ list }))
      .catch(() => undefined)
    // 总览窗口刚被打开（发起窗口已关闭时由主进程打开）：推送可能早于订阅，主动取一次
    if (isOverviewWindow()) {
      void window.flagship
        .takeArchiveConfirm()
        .then((push) => push && pop(push))
        .catch(() => undefined)
    }
    return () => offs.forEach((off) => off())
  }
}))

/** 某个项目进行中的归档请求（没有为 undefined）。 */
export function useActiveArchiveRequest(slug: string | undefined): ArchiveRequest | undefined {
  return useArchiveRequests((s) => (slug ? activeRequestOf(s.list, slug) : undefined))
}
