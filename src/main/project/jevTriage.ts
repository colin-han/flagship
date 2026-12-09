import { withUsageRecording, type JevCallInfo } from '../cost/jevUsage'
import type { RouteContext, RouteInput, Router } from '../experiments/jevRouter'

/**
 * Jev 作 triage 路由的决策（TK-467 / D-88）：对一条用户输入问 Jev 选收件人，按置信度阈值决定「app 直接投递」还是「回落给 triage 会话」。
 * 纯逻辑：Router（Jev 客户端）与超时定时器都由调用方注入，测试不访问网络、不依赖真实耗时。
 */

export type JevRouteOutcome =
  | { kind: 'direct'; recipient: string; confidence: number }
  /** 回落给 triage 会话；reason 写进时间线 */
  | { kind: 'fallback'; reason: string }

export interface JevRouteDeps {
  router: Router
  /** 置信度达到才直接投递 */
  threshold: number
  timeoutMs: number
  /** 定时器：到点回调，返回取消函数（测试注入手动时钟） */
  schedule: (fn: () => void, ms: number) => () => void
  /** 记账（TK-485）：每次调用结束回报一次（含超时 / 出错，拿不到用量时 0 token）；抛错只记日志，不影响路由结果 */
  onUsage?: (u: JevCallInfo, outcome: JevRouteOutcome) => void | Promise<void>
}

const errText = (e: unknown): string => {
  const m = e instanceof Error ? e.message : String(e)
  return m.length > 120 ? `${m.slice(0, 120)}…` : m
}

/**
 * 调 Jev 选收件人。候选就是 ctx.roster（调用方已排除 triage / Monitor / worker）。
 * 超时、接口报错、选了候选之外的会话、置信度低于阈值都回落给 triage。
 */
export async function routeWithJev(deps: JevRouteDeps, input: Pick<RouteInput, 'text'>, ctx: RouteContext): Promise<JevRouteOutcome> {
  let usage: JevCallInfo = { inputTokens: 0, ok: false }
  const router = withUsageRecording(deps.router, (u) => {
    usage = u
  })
  const outcome = await decide(deps, router, input, ctx)
  if (deps.onUsage) {
    try {
      void Promise.resolve(deps.onUsage(usage, outcome)).catch((e: unknown) => console.error('[Jev 记账] 失败：', errText(e)))
    } catch (e) {
      console.error('[Jev 记账] 失败：', errText(e))
    }
  }
  return outcome
}

async function decide(deps: JevRouteDeps, routerIn: Router, input: Pick<RouteInput, 'text'>, ctx: RouteContext): Promise<JevRouteOutcome> {
  const abort = new AbortController()
  let cancel: () => void = () => undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    cancel = deps.schedule(() => {
      abort.abort()
      resolve('timeout')
    }, deps.timeoutMs)
  })
  try {
    const answer = await Promise.race([routerIn.route(input, ctx, abort.signal), timeout])
    if (answer === 'timeout') return { kind: 'fallback', reason: `Jev 超时（${deps.timeoutMs / 1000} 秒）` }
    if (!ctx.roster.some((r) => r.name === answer.recipient)) return { kind: 'fallback', reason: `Jev 选了候选之外的会话 ${answer.recipient}` }
    const confidence = answer.confidence ?? 0
    if (confidence < deps.threshold) return { kind: 'fallback', reason: `Jev 置信度 ${confidence.toFixed(2)} 低于阈值 ${deps.threshold}` }
    return { kind: 'direct', recipient: answer.recipient, confidence }
  } catch (e) {
    return { kind: 'fallback', reason: `Jev 接口出错：${errText(e)}` }
  } finally {
    cancel()
  }
}
