import type { SessionRuntime, StrayInfo } from '@shared/types'

export interface StrayGroup {
  role: string
  name: string
  strays: StrayInfo[]
}

/** 需要弹确认框的游离会话：每个会话下尚未「忽略」的游离会话（全部被忽略的会话不再弹）。 */
export function strayGroups(sessions: readonly SessionRuntime[]): StrayGroup[] {
  return sessions.flatMap((s) => {
    const open = (s.strays ?? []).filter((x) => !x.ignored)
    return open.length > 0 ? [{ role: s.role, name: s.name, strays: open }] : []
  })
}

/** 一个游离会话的说明：id 前 8 位、状态、启动时间（有的话）与工作目录。 */
export function describeStray(s: StrayInfo): string {
  const started = s.startedAt === undefined ? '' : `，启动于 ${typeof s.startedAt === 'number' ? new Date(s.startedAt).toLocaleString('zh-CN', { hour12: false }) : s.startedAt}`
  return `${s.id.slice(0, 8)}${s.status ? `（${s.status}）` : ''}${started}，工作目录 ${s.cwd}`
}

export const STRAY_RISK = '游离会话不受 Flagship 管理，与受管会话共用同一个 worktree，消息投递不确定（可能被它收到而不是受管会话），也可能同时改同一批文件。'
