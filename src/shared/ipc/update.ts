/**
 * app 自身更新状态（A1 / 自动更新）：
 * - available：有新提交，等用户点安装（autoUpdate=false）；
 * - building：正在构建并安装新版本；
 * - installed：已安装；autoRestart 时等所有窗口的输入框都提交完（没有未提交内容、没有进行中的请求）后自动重启，否则等用户重启；
 * - hotUpdated：只改前端的更新已热更新生效（各窗口已刷新，不重启 app；TK-181）；
 * - retrying：构建因网络问题失败（ENOTFOUND / ECONNRESET / 超时等），按退避自动重试（1 / 5 / 15 分钟，最多 3 次，TK-463）；
 * - failed：该提交构建失败（不再自动重试，直到发布分支再前进；网络失败重试用尽后同样进入这里）；
 * - rolledBack：新版本启动失败，已自动回滚到上一版。
 */
export type UpdateState =
  | { phase: 'idle' }
  | { phase: 'available'; behind: number; branch: string; head: string }
  | { phase: 'building'; branch: string; head: string; logFile?: string; /** 正在做热更新（只构建界面） */ hot?: boolean; /** 走完整安装而不是热更新的原因（如"含 src/main 改动"） */ fullReason?: string; /** 该提交已由发布脚本验证，跳过重复检查 */ verified?: boolean }
  | { phase: 'installed'; head: string; logFile: string; autoRestart?: boolean; /** 热更新产物已就绪：生效 = 各窗口刷新，不重启 app */ hot?: { version: string } }
  | { phase: 'hotUpdated'; head: string; version: string }
  | { phase: 'retrying'; branch: string; head: string; error: string; logFile?: string; /** 即将进行的第几次重试（从 1 开始） */ attempt: number; /** 最多重试几次 */ max: number; /** 距下次重试的分钟数 */ delayMin: number; /** 下次重试的时间（毫秒时间戳） */ retryAt: number }
  | { phase: 'failed'; head: string; error: string; logFile?: string }
  | { phase: 'rolledBack'; commit: string; reason: string }

export const IDLE_UPDATE: UpdateState = { phase: 'idle' }

export type ReleaseLevel = 'patch' | 'minor' | 'major'

/**
 * 发布（D-2）：develop 有不在 main 中的提交时可一键发布，运行 scripts/release.sh：
 * - available：有 ahead 个提交未发布；releasing：发布脚本运行中；
 * - done：已发布 version（之后由自动更新接手）；failed：发布失败（main 未动）。
 */
/** 发布后 develop 是否快进到 main（release.sh 的 FLAGSHIP_DEVELOP_SYNC 输出）：synced 已一致；unsynced 未同步（reason 说明原因）；skipped 被跳过 */
export interface DevelopSyncResult {
  status: 'synced' | 'unsynced' | 'skipped'
  reason?: string
}

/** 发布后推送 main 与 tag 的结果（release.sh 的 FLAGSHIP_PUSH 输出）：pushed 已推送；skipped 跳过（--no-push / 无远端）；failed 失败（本地发布已完成，reason 说明原因） */
export interface PushResult {
  status: 'pushed' | 'skipped' | 'failed'
  reason?: string
  /** 每个远端的推送结果（FLAGSHIP_PUSH_REMOTES，TK-313）；旧脚本没有此行时省略 */
  remotes?: PushRemoteResult[]
}

export interface PushRemoteResult {
  name: string
  status: 'pushed' | 'failed'
}


export type ReleaseState =
  | { phase: 'idle' }
  | { phase: 'available'; ahead: number; branch: string; releaseBranch: string }
  | { phase: 'releasing'; level: ReleaseLevel; logFile?: string }
  | { phase: 'done'; version: string; logFile: string; developSync?: DevelopSyncResult; push?: PushResult }
  | { phase: 'failed'; error: string; logFile?: string }

export type ReleaseOutcome =
  | { status: 'cancelled' }
  | { status: 'done'; logFile: string; version: string; developSync?: DevelopSyncResult; push?: PushResult }
  | { status: 'failed'; error: string; logFile?: string }

export type InstallOutcome =
  | { status: 'cancelled' }
  | { status: 'done'; logFile: string }
  | { status: 'failed'; error: string; logFile?: string }
