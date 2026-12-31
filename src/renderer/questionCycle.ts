/**
 * ⌘D「逐个打开等你回答的话题」（TK-648）。纯函数，便于单测。
 *
 * 顺序：没看过的（未读）在前，其余按右栏显示顺序；按键时取一次顺序，之后连续按沿用它——
 * 打开即已读会改变「未读」，若每次重算，连续按会在前两个之间来回跳。只有等待回答的话题集合变化时才重算。
 */

export interface QuestionCycleInput {
  /** 当前等待回答（needs-user）的话题 id，按右栏顺序 */
  asks: readonly string[]
  /** 按右栏显示顺序排列的全部活跃话题 id（用于组内排序） */
  rightOrder: readonly string[]
  /** 话题是否有未读的 agent 消息 */
  isUnread: (id: string) => boolean
  /** 当前打开的详情 id；没有打开时为 null */
  current: string | null
  /** 上一次按 ⌘D 时取定的顺序；没有则为 null */
  cycle: readonly string[] | null
}

export interface QuestionCycleResult {
  /** 要打开的话题 id */
  ref: string
  /** 本次沿用或新取的顺序，下次按键时传回来 */
  cycle: string[]
}

/** 取定循环顺序：未读在前，其余在后，组内都按右栏顺序。 */
export function buildQuestionOrder(asks: readonly string[], rightOrder: readonly string[], isUnread: (id: string) => boolean): string[] {
  const live = new Set(asks)
  const ordered = rightOrder.filter((id) => live.has(id))
  // 右栏顺序里没有的（理论上不会有）按原顺序补在后面
  for (const id of asks) if (!ordered.includes(id)) ordered.push(id)
  return [...ordered.filter(isUnread), ...ordered.filter((id) => !isUnread(id))]
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((id) => set.has(id))
}

/**
 * 下一个要打开的话题；没有等待回答的话题时返回 null（调用方给提示、不跳转）。
 * 没有打开的话题时从第一个开始；最后一个之后回到第一个。
 */
export function nextQuestionRef(x: QuestionCycleInput): QuestionCycleResult | null {
  if (x.asks.length === 0) return null
  const base = x.cycle !== null && sameSet(x.cycle, x.asks) ? [...x.cycle] : buildQuestionOrder(x.asks, x.rightOrder, x.isUnread)
  const start = x.current === null ? -1 : base.indexOf(x.current)
  return { ref: base[(start + 1) % base.length], cycle: base }
}

type KeyLike = Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>

/** ⌘D（其他平台 Ctrl+D）：只有这一个修饰键。 */
export function isQuestionCycleKey(e: KeyLike, isMac: boolean): boolean {
  const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
  return mod && !e.shiftKey && !e.altKey && e.code === 'KeyD'
}
