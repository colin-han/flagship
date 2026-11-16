/**
 * 终端干预状态（TK-87）：按 windowId 记录该窗口当前正在"干预"的会话（至多一个）。
 * 只有处于干预状态的窗口 + 会话，ptyWrite 才接受用户输入；app 自身的注入走内部通道，不经过这里。
 * 状态不持久化：窗口关闭 / 重启后自然复位。
 */
export interface InterventionChange {
  /** 本次变化结束的干预（会话名） */
  ended?: string
  /** 本次变化开始的干预（会话名） */
  started?: string
}

export class InterventionTracker {
  private readonly byWindow = new Map<number, string>()

  /** 设置窗口的干预会话；null = 结束。返回发生的变化（没有变化为空对象）。 */
  set(windowId: number, session: string | null): InterventionChange {
    const prev = this.byWindow.get(windowId)
    if (prev === (session ?? undefined)) return {}
    if (session === null) this.byWindow.delete(windowId)
    else this.byWindow.set(windowId, session)
    return { ...(prev === undefined ? {} : { ended: prev }), ...(session === null ? {} : { started: session }) }
  }

  /** 窗口关闭：清除并返回被结束的干预（如有）。 */
  clearWindow(windowId: number): InterventionChange {
    return this.set(windowId, null)
  }

  /** 该窗口当前是否在干预该会话（ptyWrite 的校验）。 */
  allows(windowId: number, session: string): boolean {
    return this.byWindow.get(windowId) === session
  }

  /** 任一窗口是否正在干预该会话（自动重启据此避开）。 */
  isActive(session: string): boolean {
    for (const s of this.byWindow.values()) if (s === session) return true
    return false
  }
}
