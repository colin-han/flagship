import type { MisdirectDecisionKind } from '@shared/misdirectCheck'

/** 发送前确认的选择。 */
export type MisdirectDecision = { kind: 'send'; /** 弹过确认框且用户选了"仍发到本项目"；没命中检查（没弹框）时不带 */ confirmed?: boolean } | { kind: 'forward'; slug: string; name: string } | { kind: 'cancel' }

export type GuardedSendResult = 'sent' | 'forwarded' | 'cancelled'

/**
 * 发送前防发错项目的流程（主入口与讨论回复共用）：先问用户（没命中时直接 send），
 * 再按选择发送 / 改发 / 取消。取消返回 'cancelled'，调用方据此保留草稿（不清空）。
 */
export async function guardedSend(opts: {
  text: string
  confirm: (text: string) => Promise<MisdirectDecision>
  /** confirmed：弹过确认框且用户选了仍发到本项目 */
  send: (confirmed: boolean) => Promise<void>
  forward: (slug: string) => Promise<void>
}): Promise<GuardedSendResult> {
  const decision = await opts.confirm(opts.text)
  if (decision.kind === 'cancel') return 'cancelled'
  if (decision.kind === 'forward') {
    await opts.forward(decision.slug)
    return 'forwarded'
  }
  await opts.send(decision.confirmed === true)
  return 'sent'
}

/** 确认框的选择对应的记录类型（TK-178 misdirect_check 的 decision）。 */
export function decisionKindOf(d: MisdirectDecision): MisdirectDecisionKind {
  return d.kind === 'send' ? 'send_anyway' : d.kind
}

/** 确认框的快捷键标注（TK-177）。 */
export const MISDIRECT_FORWARD_KEY = '↩'
export const MISDIRECT_SEND_KEY = 'Esc'

type KeyLike = { key: string; isComposing?: boolean; keyCode?: number; repeat?: boolean }

/**
 * 确认框的按键到选择的映射（TK-177）：Enter = 改发到推荐项目，Esc = 仍发到当前项目（不转发）；"取消"只能点按钮。
 * 输入法组合中的 Enter（isComposing / keyCode 229）与按住不放的重复事件忽略，其他键返回 null。
 */
export function misdirectKeyDecision(e: KeyLike, target: { slug: string; name: string }): MisdirectDecision | null {
  if (e.isComposing === true || e.keyCode === 229 || e.repeat === true) return null
  if (e.key === 'Enter') return { kind: 'forward', slug: target.slug, name: target.name }
  if (e.key === 'Escape') return { kind: 'send', confirmed: true }
  return null
}
