import { useEffect } from 'react'
import { useResources } from './resourceStore'
import { useStore } from './store'

/**
 * 成本 / 总览这类不走 `store.init()` 的窗口：只订阅标题栏状态徽标要用的 app 级数据（更新、系统负载、签名、位置、资源），TK-498。
 * 项目主窗口的 `store.init()` 与 App 已经订阅了这些，不要重复调用。
 */
export function useAppStatusFeeds(): void {
  useEffect(() => {
    const api = window.flagship
    const set = useStore.setState
    const offs = [api.onUpdateStatus((updateState) => set({ updateState })), api.onSystemLoad((systemLoad) => set({ systemLoad })), useResources.getState().init()]
    void api.getUpdateStatus().then((updateState) => set({ updateState })).catch(() => undefined)
    void api.getSystemLoad().then((systemLoad) => set({ systemLoad })).catch(() => undefined)
    void api.getAppLocation().then((appLocation) => set({ appLocation })).catch(() => undefined)
    void api.getSigningStatus().then((signing) => set({ signing })).catch(() => undefined)
    return () => offs.forEach((off) => off())
  }, [])
}
