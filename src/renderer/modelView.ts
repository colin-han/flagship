import type { SessionRuntime } from '@shared/types'
import { matchesConfiguredModel, modelDisplayName } from '@shared/modelName'

export interface ModelView {
  /** 行内显示：真实模型易读名；还没有数据时为配置值 + "（配置）" */
  text: string
  /** 是否来自配置（还没有真实数据） */
  fromConfig: boolean
  /** 实际模型与配置不符 */
  mismatch: boolean
  title: string
}

/** 会话的模型展示：优先 transcript 里的真实模型，其次 session_hello 上报的，最后才是配置值。 */
export function modelView(s: Pick<SessionRuntime, 'model' | 'actualModel' | 'actualModelAt' | 'reportedModel'>): ModelView {
  const actual = s.actualModel ?? s.reportedModel
  if (!actual) return { text: `${s.model}（配置）`, fromConfig: true, mismatch: false, title: `配置的模型：${s.model}\n还没有读到真实模型（会话尚无回复）` }
  const mismatch = !matchesConfiguredModel(s.model, actual)
  const source = s.actualModel ? 'transcript 中最近一条回复' : 'session_hello 上报'
  const at = s.actualModelAt ? new Date(s.actualModelAt) : undefined
  const when = at && !Number.isNaN(at.getTime()) ? `（${at.toLocaleTimeString('zh-CN', { hour12: false })}）` : ''
  const lines = [`真实模型：${actual}`, `配置值：${s.model}`, `来源：${source}${when}`]
  if (mismatch) lines.push('⚠ 实际模型与配置不一致，可能是环境变量覆盖或 profile 错误')
  return { text: modelDisplayName(actual, s.model), fromConfig: false, mismatch, title: lines.join('\n') }
}
