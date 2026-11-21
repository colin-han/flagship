import type { RemoteAck } from '../remote'

/** 手机远程（TK-267）设置页的数据：不含任何密钥、token 或通道完整 id。 */

export interface RemoteDeviceView {
  /** channelId 前 8 位（撤销用；完整 id 不出主进程） */
  id: string
  label: string
  createdAt: string
  lastUploadAt?: string
  lastError?: string
}

export interface RemoteStateView {
  relayUrl?: string
  adminTokenSet: boolean
  /** 系统钥匙串是否可用（不可用时无法配对） */
  secretsAvailable: boolean
  devices: RemoteDeviceView[]
  /** 最近几条指令回执 */
  acks: RemoteAck[]
}

export interface RemotePairResult {
  id: string
  label: string
  /** 二维码 SVG（本地生成）；配对链接只以二维码形式出现 */
  qrSvg: string
}
