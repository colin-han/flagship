/** 第三方模型 profile 相关的界面数据类型（TK-189）：不含任何密钥值。 */

/** coser profile 的概要：文件名、端点、密钥变量名 */
export interface CoserProfileInfo {
  /** 文件名（不含 .toml） */
  file: string
  baseUrl?: string
  secretKeys: string[]
  envKeys: string[]
}

/** 测试连接结果；error 已去掉密钥值 */
export interface ConnectionResult {
  ok: boolean
  status?: number
  latencyMs: number
  model: string
  error?: string
}
