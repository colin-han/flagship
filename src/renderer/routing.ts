import type { FlagshipEvent } from '@shared/types'

/** 一次转发：triage 把某条用户输入转给了某个会话。 */
export interface Route {
  target: string
  summary: string
  /** routed 事件的 seq */
  seq: number
}

export interface Routing {
  /** user_input 的 seq → 它被转发的记录（按时间顺序） */
  routes: Map<number, Route[]>
  /** 已关联到用户输入、不再单独显示（也不进入折叠分组）的 routed 事件 seq */
  hidden: Set<number>
  /** 还在"分诊中"的 user_input：没有转发记录，且之后没有出现过任何 routed 事件 */
  pending: Set<number>
}

const ROUTED_TEXT = /^→\s*(\S+?):\s*([\s\S]*)$/

/** 解析 routed 事件文本 `→ <目标>: <摘要>`；格式不符时整段当摘要。 */
export function parseRoute(e: FlagshipEvent): Route {
  const m = ROUTED_TEXT.exec(e.text)
  return { target: m?.[1] ?? '', summary: m?.[2] ?? e.text, seq: e.seq }
}

/**
 * 关联转发与用户输入：
 * - 带 inputSeq 的 routed 归属对应的 user_input；
 * - 旧事件（没有 inputSeq，也没有 ref）按"之后第一条 routed 归属前一条 user_input"兜底；
 * - 带 ref（讨论 id）的 routed 是讨论回复的转发，保持原样（留在分组里）。
 * 入参需已按 seq 升序。
 */
export function buildRouting(events: FlagshipEvent[]): Routing {
  const inputs = new Set(events.filter((e) => e.kind === 'user_input').map((e) => e.seq))
  const routes = new Map<number, Route[]>()
  const hidden = new Set<number>()
  const add = (input: number, e: FlagshipEvent): void => {
    routes.set(input, [...(routes.get(input) ?? []), parseRoute(e)])
    hidden.add(e.seq)
  }
  let legacyInput: number | undefined // 最近一条还没被旧式 routed 认领的 user_input
  for (const e of events) {
    if (e.kind === 'user_input') {
      legacyInput = e.seq
    } else if (e.kind === 'routed') {
      if (e.inputSeq !== undefined) {
        if (inputs.has(e.inputSeq)) add(e.inputSeq, e)
      } else if (e.ref === undefined && legacyInput !== undefined) {
        add(legacyInput, e)
        legacyInput = undefined
      }
    }
  }
  // 分诊中：没有转发记录，且它之后没有任何 routed 事件（之后已有转发说明它不是"还在排队"，而是历史遗留）。
  const lastRouted = events.reduce((max, e) => (e.kind === 'routed' ? Math.max(max, e.seq) : max), 0)
  const pending = new Set([...inputs].filter((seq) => !routes.has(seq) && seq > lastRouted))
  return { routes, hidden, pending }
}

/** 会话名去掉项目前缀（`<slug>-` 或 dev 的 `<slug>-dev-`），如 flagship-architect → architect。 */
export function shortTarget(name: string, slug: string | null): string {
  if (!slug) return name
  for (const prefix of [`${slug}-dev-`, `${slug}-`]) {
    if (name.startsWith(prefix) && name.length > prefix.length) return name.slice(prefix.length)
  }
  return name
}
