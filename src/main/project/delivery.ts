/**
 * 消息投递（D-173 模型 1，TK-729）：发送方只说明这是哪类消息，立即写出、唤醒、存盘都由这里决定。
 */
export type MessageKind =
  /** 用户的话：忙碌时也立即写出 */
  | 'user'
  /** 必须送达的通知：只发这一次，丢了没有别处会补 */
  | 'notice'
  /** 可以丢的提醒：之后会再查、再发，或过时就没有意义 */
  | 'reminder'
  /** 捎带的知会：不为它唤醒收件人，但要送到 */
  | 'passive'
  /** 急的调研报告：立即写出。落盘与重启补送由调研记录负责 */
  | 'report-urgent'
  /** 不急的调研报告：不为它唤醒。落盘与重启补送由调研记录负责 */
  | 'report'

export interface DeliveryRule {
  /** 会话忙碌时也写出 */
  immediate: boolean
  /** 会话休眠时唤醒它 */
  wake: boolean
  /** 由注入队列落盘，app 重启后仍在 */
  persist: boolean
}

export const DELIVERY_RULES: Readonly<Record<MessageKind, DeliveryRule>> = {
  user: { immediate: true, wake: true, persist: true },
  notice: { immediate: false, wake: true, persist: true },
  reminder: { immediate: false, wake: true, persist: false },
  passive: { immediate: false, wake: false, persist: true },
  'report-urgent': { immediate: true, wake: true, persist: false },
  report: { immediate: false, wake: false, persist: false }
}
