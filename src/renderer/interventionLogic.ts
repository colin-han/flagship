/** 终端干预状态机（TK-87）：同一时刻至多干预一个会话；不持久化。 */
export type InterventionState = string | null

export type InterventionAction =
  | { type: 'enter'; session: string }
  | { type: 'end' }
  /** 视图切换：当前查看的会话（或其他视图 = null）；离开被干预的会话就自动结束 */
  | { type: 'view'; session: string | null }
  /** 窗口（重新）加载 / 重启：复位 */
  | { type: 'reset' }

export function reduceIntervention(state: InterventionState, a: InterventionAction): InterventionState {
  switch (a.type) {
    case 'enter':
      return a.session
    case 'end':
    case 'reset':
      return null
    case 'view':
      return state !== null && a.session !== state ? null : state
  }
}

/** 快捷键 Cmd+Shift+I（仅 macOS 的 Cmd：Windows / Linux 的 Ctrl+Shift+I 是开发者工具）。 */
export function isInterveneShortcut(e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'key'>): boolean {
  return e.metaKey && !e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'i'
}

/** 提示条文案。 */
export function interventionBar(session: string, intervening: boolean): { text: string; button: string } {
  return intervening
    ? { text: `干预中 · 你的输入会直接发给 ${session}`, button: '结束干预' }
    : { text: `只读 · 正在观察 ${session}`, button: '我要干预' }
}
