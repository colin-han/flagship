import { useEffect, useState } from 'react'
import type { NetworkStateView } from '@shared/ipc'

/** 智能 Profile 的网络状态（TK-333）：当前网关、已确认的静态 Profile、待确认的提示；随主进程推送更新。 */
export function useNetworkState(): NetworkStateView | null {
  const [net, setNet] = useState<NetworkStateView | null>(null)
  useEffect(() => {
    let alive = true
    void window.flagship.networkState().then((s) => alive && setNet(s))
    const off = window.flagship.onNetworkState((s) => setNet(s))
    return () => {
      alive = false
      off()
    }
  }, [])
  return net
}
