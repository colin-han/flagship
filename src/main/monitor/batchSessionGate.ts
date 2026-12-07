/** Monitor 会话的状态（SessionManager 的会话状态子集）。 */
export type MonitorSessionStatus = string | undefined

export interface BatchSessionGateDeps {
  /** Monitor 当前会话状态；会话不存在返回 undefined */
  status: (name: string) => MonitorSessionStatus
  /** 唤醒休眠的会话（以新会话启动） */
  wake: (name: string) => void
  /** 以全新会话重启 */
  restartFresh: (name: string) => Promise<void>
  /** 注入队列里排队中的消息数 */
  pending: (name: string) => number
  onError?: (name: string, e: unknown) => void
}

/**
 * 每批开新会话（D-82 q2）：Monitor 会话收过一批后，下一批到来前先换成全新的会话（不 --resume），
 * 批次间的状态只靠 memory 延续；休眠的会话被唤醒时本来就是新会话。
 * `canInject` 给 MonitorRunner：返回 false 时 runner 稍后重试，不丢批次。
 */
export class BatchSessionGate {
  /** 已收过批次的会话实例 */
  private readonly used = new Set<string>()

  constructor(private readonly d: BatchSessionGateDeps) {}

  canInject(name: string): boolean {
    const status = this.d.status(name)
    if (status === 'dormant') {
      this.used.delete(name) // 唤醒后是新会话
      this.d.wake(name)
      return false
    }
    if (status === 'idle' && this.used.has(name)) {
      this.used.delete(name)
      this.d.restartFresh(name).catch((e: unknown) => this.d.onError?.(name, e))
      return false
    }
    return status === 'idle' && this.d.pending(name) === 0
  }

  /** 已向该会话注入一批：它不再是干净的新会话 */
  markInjected(name: string): void {
    this.used.add(name)
  }
}
