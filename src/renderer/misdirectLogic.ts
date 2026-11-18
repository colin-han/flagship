/** 发送前确认的选择。 */
export type MisdirectDecision = { kind: 'send' } | { kind: 'forward'; slug: string; name: string } | { kind: 'cancel' }

export type GuardedSendResult = 'sent' | 'forwarded' | 'cancelled'

/**
 * 发送前防发错项目的流程（主入口与讨论回复共用）：先问用户（没命中时直接 send），
 * 再按选择发送 / 改发 / 取消。取消返回 'cancelled'，调用方据此保留草稿（不清空）。
 */
export async function guardedSend(opts: {
  text: string
  confirm: (text: string) => Promise<MisdirectDecision>
  send: () => Promise<void>
  forward: (slug: string) => Promise<void>
}): Promise<GuardedSendResult> {
  const decision = await opts.confirm(opts.text)
  if (decision.kind === 'cancel') return 'cancelled'
  if (decision.kind === 'forward') {
    await opts.forward(decision.slug)
    return 'forwarded'
  }
  await opts.send()
  return 'sent'
}
