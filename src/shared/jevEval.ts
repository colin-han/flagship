/** Jev 路由离线评测（D-88 / TK-432）：设置页与主进程共用的常量与视图类型。 */

/** 密钥库里的变量名（safeStorage 加密，不进 settings.json、日志和界面回显） */
export const JEV_KEY_NAME = 'TYPESAFE_API_KEY'

/** 用户同意把输入原文与看板标题发给第三方服务的项目（D-88 q1：先只对 flagship）。 */
export const JEV_EVAL_PROJECTS: readonly string[] = ['flagship']

/** 评测进度（主进程推送）。 */
export interface JevEvalProgress {
  done: number
  total: number
}

/** 评测结果（界面显示摘要与报告路径；完整报告只存本机）。 */
export interface JevEvalResult {
  status: 'done' | 'cancelled'
  /** 报告文件的绝对路径（数据目录下，不在仓库里） */
  reportPath: string
  /** 纯文本摘要（界面直接显示） */
  summary: string
}

/** 设置页展示用：评测是否可运行及原因。 */
export interface JevEvalAvailability {
  /** 当前项目是否在允许评测的名单里 */
  projectAllowed: boolean
  projectName: string
}

/** 可对照的模型：Jev（TypeSafe，需要 key）/ Haiku（本机 claude，沿用现有登录）。 */
export type JevEvalModel = 'jev' | 'haiku'
export const JEV_EVAL_MODELS: readonly JevEvalModel[] = ['jev', 'haiku']
export const JEV_EVAL_MODEL_LABEL: Record<JevEvalModel, string> = { jev: 'Jev', haiku: 'Haiku' }

/** 重复次数与样本数的默认值与上限（控制费用）。 */
export const JEV_EVAL_DEFAULT_ROUNDS = 3
export const JEV_EVAL_MAX_ROUNDS = 10
export const JEV_EVAL_DEFAULT_SAMPLES = 200
export const JEV_EVAL_MAX_SAMPLES = 1000

export interface JevEvalRunOptions {
  models: JevEvalModel[]
  /** 每个模型对同一批样本各跑几轮 */
  rounds: number
  /** 最多取最近多少条样本 */
  maxSamples: number
}
