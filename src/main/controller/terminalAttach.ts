import { AttachPolicy, DEFAULT_ATTACH_POLICY, type PolicySession } from '../session/attachPolicy'
import { isAliveStatus, isDownStatus } from '../../shared/sessionState'
import { ATTACH_CHECK_MS, PENDING_WRITE_TTL_MS, errMsg } from './constants'
import type { ProjectContext, WindowId } from './types'
import type { AppController } from '../appController'

/** TerminalAttachService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type TerminalAttachServiceHost = Pick<AppController, 'contexts' | 'deps' | 'external' | 'ptyHub' | 'requireSessionName' | 'watchdog'>

/** 终端按需挂载（TK-116）：挂载策略、可见终端、待写入文本、定时对账 */
export class TerminalAttachService {
  /** 终端按需挂载（TK-116）：策略 + 各窗口正在看的会话 + 等 attach 就绪后再写的文本（登录 /login 等） */
  private readonly attachPolicy = new AttachPolicy(
    () => ({
      ...DEFAULT_ATTACH_POLICY,
      ...(this.h.deps.settings.terminalAttach?.idleMin === undefined ? {} : { idleMs: this.h.deps.settings.terminalAttach.idleMin * 60_000 }),
      ...(this.h.deps.settings.terminalAttach?.maxResident === undefined ? {} : { maxResident: this.h.deps.settings.terminalAttach.maxResident })
    }),
    Date.now()
  )
  readonly viewedSessions = new Map<WindowId, string>()
  private readonly pendingWrites = new Map<string, { text: string; at: number }[]>()
  attachTimer: ReturnType<typeof setInterval> | undefined
  private attachSoon = false

  private readonly h: TerminalAttachServiceHost

  constructor(h: TerminalAttachServiceHost) {
    this.h = h
  }

  /** 按需挂载终端（TK-116）：见 reconcileAttach。 */
  syncPty(ctx: ProjectContext): void {
    if (!ctx.activated) return
    this.reconcileAttach()
  }

  /** 终端已可输入返回 true；否则登记"需要挂载"（待注入消息会让策略挂载它）并返回 false，就绪后由 'attached' 触发 flush。 */
  readyOrAttach(name: string): boolean {
    if (this.h.ptyHub.isReady(name)) return true
    this.reconcileSoon()
    return false
  }

  /** 合并同一轮里的多次触发（队列里刚加入消息 → flush → isReady）：下一个 tick 统一对账一次。 */
  private reconcileSoon(): void {
    if (this.attachSoon) return
    this.attachSoon = true
    setTimeout(() => {
      this.attachSoon = false
      this.reconcileAttach()
    }, 0)
  }

  /** 登录流程等需要写终端的场景：就绪就写，否则排队、触发挂载，就绪后写出（60 秒内没就绪就丢弃并记录）。 */
  writeOrQueue(name: string, text: string): void {
    if (this.h.ptyHub.isReady(name)) return this.h.ptyHub.write(name, text)
    const q = this.pendingWrites.get(name) ?? []
    q.push({ text, at: Date.now() })
    this.pendingWrites.set(name, q)
    this.reconcileSoon()
  }

  flushPendingWrites(name: string): void {
    const q = this.pendingWrites.get(name)
    if (!q || !this.h.ptyHub.isReady(name)) return
    this.pendingWrites.delete(name)
    for (const w of q) {
      if (Date.now() - w.at > PENDING_WRITE_TTL_MS) {
        console.error(`[终端] 向 ${name} 的待写入文本等待挂载超时，已丢弃`)
        continue
      }
      try {
        this.h.ptyHub.write(name, w.text)
      } catch (e) {
        console.error(`[终端] 向 ${name} 写入失败：`, errMsg(e))
      }
    }
  }

  /**
   * 对账全部项目的会话终端：需要的挂载（可见 / 待注入 / 登录中 / 刚启动 / 忙很久），保留最近用过的几个，其余断开。
   * 断开只结束 attach 进程，bg 会话继续运行；回放缓冲保留，重新挂载后先显示缓存、attach 重绘随后跟上。
   */
  private reconcileAttach(): void {
    const now = Date.now()
    const sessions: PolicySession[] = []
    const bgIds = new Map<string, string>()
    const injecting = new Set<string>()
    const login = new Set<string>()
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      for (const rt of ctx.sessions.list()) {
        const alive = isAliveStatus(rt.status) && Boolean(rt.bgId)
        sessions.push({ name: rt.name, alive, status: rt.status })
        if (alive && rt.bgId) bgIds.set(rt.name, rt.bgId)
        else if (isDownStatus(rt.status)) this.h.ptyHub.detach(rt.name)
      }
      if (ctx.bridge.pending > 0) injecting.add(ctx.triageName)
      for (const [n, inj] of ctx.injectors) if (inj.pending > 0) injecting.add(n)
      for (const n of ctx.login.activeSessions()) login.add(n)
    }
    for (const n of this.h.external.service.pendingSessions()) injecting.add(n)
    for (const n of this.pendingWrites.keys()) login.add(n)
    const decision = this.attachPolicy.decide(now, sessions, {
      viewed: new Set(this.viewedSessions.values()),
      injecting,
      login,
      probe: this.h.watchdog.longBusy(now)
    })
    for (const [name, reason] of decision) {
      const bgId = bgIds.get(name)
      if (bgId) this.h.ptyHub.ensure(name, bgId, reason)
    }
    const known = new Set(sessions.map((s) => s.name))
    for (const name of this.h.ptyHub.attachedNames()) if (known.has(name) && !decision.has(name)) this.h.ptyHub.detach(name)
    // 定时对账：到期断开不依赖会话状态变化（只读内存，不起子进程）
    this.attachTimer ??= setInterval(() => this.reconcileAttach(), ATTACH_CHECK_MS)
    this.attachTimer.unref?.()
  }

  /** 窗口里正在看哪个会话的终端（null = 没有）。只有可见的终端才会挂载 attach。 */
  async setTerminalViewed(windowId: WindowId, name: string | null): Promise<void> {
    if (name !== null) this.h.requireSessionName(windowId, name)
    if (name === null) this.viewedSessions.delete(windowId)
    else this.viewedSessions.set(windowId, name)
    this.reconcileAttach()
  }
}
