import type { AppSettings, WatchdogThresholds } from '../types'

/** 设置项修改后何时生效：immediate 立即；sessions 之后新启动 / 重启的会话；restart-app 需重启 app。 */
export type SettingEffect = 'immediate' | 'sessions' | 'restart-app'

/** 设置页所需的全部信息（不含任何密钥值）。 */
export interface SettingsView {
  settings: AppSettings
  /** 各项缺省值（未设置时的实际取值） */
  defaults: {
    mcpPort: number
    selfProject: string
    releaseBranch: string
    taskReviewIntervalMin: number
    gitAutoFetchMin: number
    watchdog: WatchdogThresholds
    terminal: { fontSize: number; lineHeight: number }
    defaultModel: string
  }
  limits: { terminal: { fontSize: { min: number; max: number }; lineHeight: { min: number; max: number } } }
  /** 各设置项的生效方式（键为顶层设置名） */
  effects: Record<string, SettingEffect>
  dataDir: string
  /** 密钥库（safeStorage 加密）中已配置的变量名（不含值） */
  secretKeys: string[]
  /** 系统密钥加密（钥匙串）是否可用；false 时无法保存密钥 */
  secretStorageAvailable: boolean
  builtinProfiles: string[]
  /** profile 名 → 正在使用它的会话（`<项目标识>/<角色>`） */
  profileUsage: Record<string, string[]>
  /** 模型 Profile 名 → 引用它的项目 slug（TK-278） */
  modelProfileUsage: Record<string, string[]>
}
