import { useEffect, useState } from 'react'
import type { AgentRequest } from '@shared/agentControl'

/**
 * 本窗口项目的 agent 操控请求（TK-356）：首次读取 + 有变化时重新读取。
 * 窗口还没打开项目（总览窗口等）时读取失败，按空列表处理。
 */
export function useAgentRequests(): AgentRequest[] {
  const [list, setList] = useState<AgentRequest[]>([])
  useEffect(() => {
    let alive = true
    const load = (): void => {
      window.flagship
        .agentRequestList()
        .then((r) => alive && setList(r))
        .catch(() => alive && setList([]))
    }
    load()
    const off = window.flagship.onAgentRequestsChanged(load)
    return () => {
      alive = false
      off()
    }
  }, [])
  return list
}
