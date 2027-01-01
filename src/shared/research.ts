/** 调研助手（docs/requirements/readonly-agents.md）：主进程与界面共用。 */
import type { ModelSlot } from './modelProfiles'

/** 时间线、话题、任务留言里的发言人；不是会话，不能 SendMessage */
export const RESEARCH_ACTOR = 'research-assistant'
export const RESEARCH_LABEL = '调研助手'

/** 每个项目同时最多跑几个，超出排队 */
export const RESEARCH_PARALLEL = 2

/** 缺省用 M 档 worker 的模型 */
export const DEFAULT_RESEARCH_SLOT: ModelSlot = 'worker-middle'

export type ResearchStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'

export interface ResearchItem {
  id: string
  question: string
  status: 'queued' | 'running'
  /** 开始时间（毫秒）；排队中没有 */
  startedAt?: number
}

/** 左栏显示的进行中的调研 */
export interface ResearchView {
  items: ResearchItem[]
}

/** 给用户的结果开头：编号与问题。追问时引用的就是这一段，Architect 据此知道接着哪一次查。 */
export const researchHeading = (id: string, question: string): string => {
  const one = question.replace(/\s+/g, ' ').trim()
  return `**调研 ${id}**：${[...one].length > 80 ? `${[...one].slice(0, 80).join('')}…` : one}`
}

/** 已用时间，如「3 分 05 秒」 */
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`
}
