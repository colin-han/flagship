/** triage 路由（TK-467 / D-88）：全局设置——用户输入由 Haiku 会话（triage，现状）还是 Jev 路由；设置页、校验与主进程共用的常量。 */

export type TriageRouter = 'haiku' | 'jev'
export const TRIAGE_ROUTERS: readonly TriageRouter[] = ['haiku', 'jev']
export const DEFAULT_TRIAGE_ROUTER: TriageRouter = 'haiku'
export const TRIAGE_ROUTER_LABEL: Record<TriageRouter, string> = { haiku: 'Haiku 会话（现状）', jev: 'Jev' }

export const isTriageRouter = (v: unknown): v is TriageRouter => v === 'haiku' || v === 'jev'

/** Jev 置信度阈值：达到才由 app 直接投递，否则回落给 triage 会话（离线评测：≥0.8 覆盖约 43%、一致率约 81%）。 */
export const DEFAULT_JEV_CONFIDENCE = 0.8
export const MIN_JEV_CONFIDENCE = 0.5
export const MAX_JEV_CONFIDENCE = 1

/** Jev 路由调用的超时（毫秒）：超时回落给 triage，不让用户输入因第三方接口慢而久等。 */
export const JEV_ROUTE_TIMEOUT_MS = 2000

export const isJevConfidence = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= MIN_JEV_CONFIDENCE && v <= MAX_JEV_CONFIDENCE
