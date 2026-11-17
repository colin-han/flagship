/** watcher（监视型会话，TK-120）在主进程与界面之间共用的类型。 */

/** watcher 的运行与节流配置（`watcher.json`）。 */
export interface WatcherConfig {
  enabled: boolean
  /** 用户批准后才启动脚本（agent 新建的 watcher 默认未批准） */
  approved: boolean
  /** 已归档（删除即归档）：不运行，文件保留 */
  archived?: boolean
  /** 首行到达后等待多久合批（秒） */
  debounceSec: number
  /** 两批之间的最小间隔（秒），期间的输出并入下一批 */
  minIntervalSec: number
  /** 每批最多行数，超出只保留最新的 */
  maxBatchLines: number
  createdBy: string
  createdAt: string
  updatedAt: string
}

export type WatcherFileKind = 'script' | 'instructions'

export interface WatcherHistoryEntry {
  kind: WatcherFileKind
  /** 版本号（旧版本被替换的时间，形如 20261117T163012123Z） */
  version: string
}

export type WatcherRunState = 'starting' | 'running' | 'backoff' | 'failed' | 'stopped'

export interface WatcherStatus {
  state: WatcherRunState
  pid?: number
  startedAt?: number
  /** 连续失败次数 */
  failures: number
  lastError?: string
  /** 下次重启时间（backoff 时） */
  restartAt?: number
  /** 缓冲中尚未注入的行数 */
  buffered: number
  batches: number
  lastBatchAt?: number
}

export interface WatcherBatch {
  n: number
  /** 注入时间（毫秒） */
  at: number
  from: number
  to: number
  lines: number
  omitted: number
  /** 注入给 watcher 的全文 */
  text: string
}

export interface WatcherView {
  name: string
  sessionName: string
  config: WatcherConfig
  status: WatcherStatus
  /** 状态一句话：未批准 / 已停用 / 已归档 / 运行中 … */
  summary: string
}

export interface WatcherDetail extends WatcherView {
  script: string
  instructions: string
  history: WatcherHistoryEntry[]
  batches: WatcherBatch[]
}
