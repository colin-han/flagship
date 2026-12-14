import type { SessionRuntime } from '@shared/types'
import { GLOSSARY } from '@shared/glossary'
import { matchesConfiguredModel, modelDisplayName, normalizeModelId } from '@shared/modelName'
import { mappingText, profileDescription, type ProfileInfo } from './profileView'

export interface ModelView {
  /** 行内显示：真实模型易读名；还没有数据时为配置值 + "（配置）" */
  text: string
  /** 是否来自配置（还没有真实数据） */
  fromConfig: boolean
  /** 实际模型与配置不符 */
  mismatch: boolean
  title: string
  /** 使用第三方 profile 时的左栏小标识（如 GLM）；官方为 undefined（TK-192） */
  badge?: string
}

/** 会话的模型展示：优先 transcript 里的真实模型，其次 session_hello 上报的，最后才是配置值。 */
export function modelView(s: Pick<SessionRuntime, 'model' | 'actualModel' | 'actualModelAt' | 'reportedModel'>, profile?: ProfileInfo): ModelView {
  const base = baseModelView(s, profile)
  if (profile?.kind !== 'third') return base
  const map = mappingText(profile)
  const head = `第三方 profile：${profile.name}（${profileDescription(profile)}）${map ? `\n模型映射：${map}` : ''}`
  return { ...base, badge: profile.badge, title: `${head}\n${base.title}` }
}

function baseModelView(s: Pick<SessionRuntime, 'model' | 'actualModel' | 'actualModelAt' | 'reportedModel'>, profile?: ProfileInfo): ModelView {
  const actual = s.actualModel ?? s.reportedModel
  if (!actual) return { text: `${s.model}（配置）`, fromConfig: true, mismatch: false, title: `配置的模型：${s.model}\n${GLOSSARY.configured.term}：${GLOSSARY.configured.brief}` }
  // 第三方 profile：别名（opus / sonnet / haiku）经映射变成第三方型号，实际模型在映射值里就是一致的；没有映射的第三方不做一致性判定
  const mapped = profile?.kind === 'third' ? profile.mapping.map((m) => normalizeModelId(m.model)) : undefined
  const mismatch = mapped ? mapped.length > 0 && !mapped.includes(normalizeModelId(actual)) && !matchesConfiguredModel(s.model, actual) : !matchesConfiguredModel(s.model, actual)
  const source = s.actualModel ? 'transcript 中最近一条回复' : 'session_hello 上报'
  const at = s.actualModelAt ? new Date(s.actualModelAt) : undefined
  const when = at && !Number.isNaN(at.getTime()) ? `（${at.toLocaleTimeString('zh-CN', { hour12: false })}）` : ''
  const lines = [`真实模型：${actual}`, `配置值：${s.model}`, `来源：${source}${when}`]
  if (mismatch) lines.push('⚠ 实际模型与配置不一致，可能是环境变量覆盖或 profile 错误')
  return { text: modelDisplayName(actual, s.model), fromConfig: false, mismatch, title: lines.join('\n') }
}
