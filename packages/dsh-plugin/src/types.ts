import type { BoardEventInput, Discussion, FormQuestion } from '@flagship/board-core'

/** 主题的一个历史版本（Flagship 存在 history 目录，这里随讨论一起存）。 */
export interface TopicVersion {
  version: number
  editedAt: string
  editedBy: string
  reason: string
  content: string
}

/** 插件里的讨论：board-core 的 Discussion，加上主题历史。 */
export interface PluginDiscussion extends Discussion {
  history?: TopicVersion[]
}

/** 事件日志的一条（落盘时补上时间）。 */
export interface PluginEvent extends BoardEventInput {
  at?: string
}

/** DSH ask_user_question 的一道题（`user-questions/request` 里的形状）。 */
export interface DshQuestion {
  id: string
  question: string
  header?: string
  options?: { label: string; description?: string }[]
  multiSelect?: boolean
}

/** 送回会话的答案批次。 */
export interface DshAnswer {
  answers: { id: string; selected: string[]; custom?: string }[]
}

/** 被接管的一次提问（按 callId 存）：落在哪个讨论的哪条提问评论上、送回状态。 */
export interface TrackedQuestion {
  callId: string
  workspaceId: string
  sessionId: string
  discussionId: string
  /** 提问评论的表单位置（entryFormKey(i)） */
  formKey: string
  /** DSH 原题（答案按它映射回选项 label） */
  questions: DshQuestion[]
  /** 渲染成讨论表单后的题目 */
  form: FormQuestion[]
  /**
   * open：等待窗口内（answerer 还挂着）；continued：窗口已过（工具返回 pending），答案要走迟到回复；
   * answered：已送回会话；native：用户在 DSH 原生卡片里答了（讨论里已同步）；dropped：会话放弃（窗口内被中止且没有 callId 可回）
   */
  status: 'open' | 'continued' | 'answered' | 'native' | 'dropped'
  askedAt: string
  answeredAt?: string
}
