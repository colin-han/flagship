/** claude 会话记录里，某条用户消息处理到了哪一步。 */
export type Delivery =
  /** 没有收到 */
  | { state: 'unseen' }
  /** 收到了，还没答完 */
  | { state: 'unfinished' }
  /** 已经答完：可以直接补上答案 */
  | { state: 'answered'; text: string }

interface Row {
  type?: unknown
  uuid?: unknown
  isSidechain?: unknown
  isMeta?: unknown
  isCompactSummary?: unknown
  isApiErrorMessage?: unknown
  message?: { id?: unknown; content?: unknown; stop_reason?: unknown }
}

/**
 * 我们写进 stdin 的用户消息带 uuid，claude 原样写进会话记录，据此认出是哪一条。
 * 中断后请它接着答的那条另有 uuid，正文里带着原来的编号，也算同一条。
 */
export function deliveryOf(transcript: string, id: string): Delivery {
  let seen = false
  /** 当前读到的内容是不是在回答这一条 */
  let active = false
  let done = false
  /** 按消息编号合并：一条回答可能分几行写 */
  let texts = new Map<string, string[]>()
  for (const line of transcript.split('\n')) {
    if (!line.startsWith('{')) continue
    let r: Row
    try {
      r = JSON.parse(line) as Row
    } catch {
      continue // 写到一半的最后一行
    }
    if (r.isSidechain === true) continue
    const content = r.message?.content
    if (r.type === 'user') {
      // 数组是工具结果，仍属于当前这一轮
      if (typeof content !== 'string' || r.isMeta === true || r.isCompactSummary === true) continue
      active = r.uuid === id || content.includes(id)
      if (active) {
        seen = true
        done = false
        texts = new Map()
      }
      continue
    }
    if (!active || r.type !== 'assistant' || r.isApiErrorMessage === true || !Array.isArray(content)) continue
    const key = String(r.message?.id)
    for (const b of content as { type?: unknown; text?: unknown }[]) {
      if (b.type === 'text' && typeof b.text === 'string') texts.set(key, [...(texts.get(key) ?? []), b.text])
    }
    done = r.message?.stop_reason === 'end_turn'
  }
  if (!seen) return { state: 'unseen' }
  const text = [...texts.values()].map((t) => t.join('')).join('\n\n').trim()
  return done && text !== '' ? { state: 'answered', text } : { state: 'unfinished' }
}
