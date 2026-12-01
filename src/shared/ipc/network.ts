import type { GatewayInfo, SmartConfirmation } from '../smartProfiles'

/** 智能 Profile 的网络确认状态（TK-333）：推送给所有窗口，确认框与设置页卡片据此显示。 */

/** 一个等待用户确认的智能 Profile（每个智能 Profile 一个，多个时依次弹出）。 */
export interface NetworkPrompt {
  smart: string
  gateway: GatewayInfo
  /** 当前网关已有映射时的静态 Profile；没有映射（或映射目标已不存在）时缺省 → 让用户选择 */
  mapped?: string
  /** 网络变化前在用的静态 Profile（展示「之前」） */
  previous?: string
  /** 被暂停的会话（`项目/会话名`） */
  paused: string[]
}

export interface NetworkStateView {
  /** 当前判定的默认网关；还没检测出来 / 没有在检测时缺省 */
  gateway?: GatewayInfo
  /** 是否正在检测（有项目引用智能 Profile 时才检测） */
  watching: boolean
  /** 智能 Profile 名 → 当前已确认的选择（只含当前网络已确认的） */
  confirmed: Record<string, SmartConfirmation>
  pending: NetworkPrompt[]
  /**
   * macOS「本地网络」权限状态（TK-334）：取到网关 MAC = granted；检测到网关却取不到 MAC 且整张 ARP 表为空 = unavailable（系统隐藏了 ARP，
   * 多半未授权，只能按 IP 区分网络）；ARP 表有别的记录、只是没有网关 = unresolved（权限正常，暂时没取到，不提示授权）；非 macOS / 还没检测出网关时缺省。
   */
  localNetwork?: 'granted' | 'unavailable' | 'unresolved'
}
