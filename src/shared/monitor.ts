/** monitor（监视型会话，TK-120）在主进程与界面之间共用的类型。 */

/** Monitor 的运行与节流配置（`monitor.json`）。 */
export interface MonitorConfig {
  /** Monitor 编号（M-n，项目内自增、删除后不复用；旧数据在迁移时补，D-56）。内部名（目录 / 会话角色名）不变 */
  monitorId?: number
  /** 显示名：界面与 MCP 输出用，可改、不要求唯一；旧数据迁移时取原名字 */
  displayName?: string
  enabled: boolean
  /** 用户批准后才启动脚本（agent 新建的 Monitor 默认未批准） */
  approved: boolean
  /** 已归档（删除即归档）：不运行，文件保留 */
  archived?: boolean
  /** 工作目录迁移（TK-660）中最近一次告诉过用户的话：同样的话不重复说 */
  workdirNote?: string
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

export type MonitorFileKind = 'script' | 'instructions'

export interface MonitorHistoryEntry {
  kind: MonitorFileKind
  /** 版本号（旧版本被替换的时间，形如 20261117T163012123Z） */
  version: string
}

export type MonitorRunState = 'starting' | 'running' | 'backoff' | 'failed' | 'stopped'

export interface MonitorStatus {
  state: MonitorRunState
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

export interface MonitorBatch {
  n: number
  /** 注入时间（毫秒） */
  at: number
  from: number
  to: number
  lines: number
  omitted: number
  /** 注入给 Monitor 的全文 */
  text: string
}

/** 界面新建 Monitor 的输入（用户亲自新建：直接视为已批准并启动）。 */
export interface MonitorCreateInput {
  name: string
  model?: string
  script: string
  instructions: string
  debounceSec?: number
  minIntervalSec?: number
  maxBatchLines?: number
}

/** 界面修改 Monitor：脚本 / 处理要求 / 启停 / 节流参数（与 MCP monitor_update 同一路径，来源记为用户）。 */
export interface MonitorUpdateInput {
  /** 改显示名（项目内唯一，规则同 validateDisplayName） */
  displayName?: string
  script?: string
  instructions?: string
  enabled?: boolean
  debounceSec?: number
  minIntervalSec?: number
  maxBatchLines?: number
}

export interface MonitorView {
  /** 内部名（目录名 / 会话角色名） */
  name: string
  /** 对外标签 `M-n（显示名）`；还没编号时为内部名 */
  label: string
  sessionName: string
  config: MonitorConfig
  status: MonitorStatus
  /** 状态一句话：未批准 / 已停用 / 已归档 / 运行中 … */
  summary: string
}

export interface MonitorDetail extends MonitorView {
  script: string
  instructions: string
  history: MonitorHistoryEntry[]
  batches: MonitorBatch[]
}
