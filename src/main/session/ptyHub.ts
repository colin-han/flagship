import { EventEmitter } from 'node:events'
import { Terminal } from '@xterm/headless'
import { SerializeAddon } from '@xterm/addon-serialize'
import type { ScreenSnapshot } from '../../shared/types'

/** 快照里保留的 scrollback 行数（TK-167）。 */
export const SNAPSHOT_SCROLLBACK = 500
/** attach 进程退出后、确认会话仍存活再重连的等待时间。 */
export const REATTACH_MS = 3000
/** 存活检查或 spawn 失败后的重试间隔从 REATTACH_MS 起翻倍，上限为此值。 */
export const MAX_RETRY_MS = 30_000
/** SIGHUP 后仍未退出时补发 SIGKILL 的等待时间（探针：停在 agent view 时 attach 可能不响应 SIGHUP）。 */
const KILL_GRACE_MS = 1000
/** claude attach 进入可输入状态的标志：开启 bracketed paste。 */
const BRACKETED_PASTE_ON = '\x1b[?2004h'
/** 一直等不到 BRACKETED_PASTE_ON 时的兜底：spawn 后这么久仍未出现，则以"首次输出 + READY_AFTER_OUTPUT_MS"为就绪。 */
export const READY_FALLBACK_MS = 6000
export const READY_AFTER_OUTPUT_MS = 1500
const DEFAULT_COLS = 120
const DEFAULT_ROWS = 40

/** node-pty IPty 的最小子集，便于测试注入。 */
export interface PtyProcess {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  onData(cb: (data: string) => void): void
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void
}

export interface SpawnRequest {
  name: string
  bgId: string
  /** 为什么挂载（view / inject / login ……，执行统计的来源标签，TK-116） */
  reason: string
  cols: number
  rows: number
}

/** 为会话启动 `claude attach <bgId>`（实现方负责最小环境与会话 cwd）。 */
export type SpawnFn = (req: SpawnRequest) => PtyProcess

export interface PtyHubOptions {
  /** R8：attach 会复活已停止的会话，因此每次（重新）挂载前都必须确认会话仍存活。 */
  isAlive: (name: string, bgId: string) => Promise<boolean>
}

interface ScreenState {
  term: Terminal
  ser: SerializeAddon
  cols: number
  rows: number
  /** 收到过输出：没有输出时快照退回 lastScreen（重新挂载后 attach 重绘前） */
  hasOutput: boolean
  updatedAt: number
}

function newScreen(cols: number, rows: number): ScreenState {
  const term = new Terminal({ cols, rows, scrollback: SNAPSHOT_SCROLLBACK, allowProposedApi: true })
  const ser = new SerializeAddon()
  term.loadAddon(ser)
  return { term, ser, cols, rows, hasOutput: false, updatedAt: Date.now() }
}

function serializeScreen(sc: ScreenState): ScreenSnapshot {
  return { data: sc.ser.serialize({ scrollback: SNAPSHOT_SCROLLBACK }), cols: sc.cols, rows: sc.rows, at: sc.updatedAt }
}

interface Attachment {
  bgId: string | undefined
  /** 断开前的 bgId：同一个会话重新挂载时保留回放缓冲，bgId 变了（重启）才清空 */
  prevBgId?: string
  /** 本次挂载的原因（随 spawn 传给实现方打统计标签） */
  reason: string
  pty: PtyProcess | undefined
  /** 每次 ensure 换目标 / detach / dispose 自增，使过期的异步回调失效。 */
  gen: number
  checking: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  /** 连续的挂载失败次数（存活检查抛错 / spawn 抛错），决定重试退避 */
  failures: number
  /** 与 pty 同尺寸的 headless 终端：只在挂载期间存在，输出与 resize 按同一顺序写入（TK-167） */
  screen?: ScreenState
  /** 断开 / 释放 headless 终端前序列化的最后画面 */
  lastScreen?: ScreenSnapshot
  /** 正在序列化并释放旧 headless 终端（等已写入的输出解析完）；snapshot 先等它 */
  saving?: Promise<void>
  /** 每次清空 lastScreen（bgId 变化）自增，使过期的 saving 结果作废 */
  saveEpoch: number
  /** 最近一次收到输出的时间（毫秒）；巡检用它判断会话是否长时间没有任何输出 */
  lastData?: number
  /** 当前 attach 进程已进入可输入状态（见 markReady） */
  ready: boolean
  readyTimer: ReturnType<typeof setTimeout> | undefined
  firstOutputAt: number | undefined
  fallbackExpired: boolean
  /** 上一块输出的尾部，用于识别跨块的 BRACKETED_PASTE_ON */
  probe: string
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * 每个会话至多一个 `claude attach` 进程，多个终端视图共享它的输出与尺寸；是否挂载由调用方按需决定（TK-116，见 AttachPolicy）。
 * 挂载期间 attach 意外退出会在 3s 后重连，但仅当会话仍存活（R8）。
 */
export class PtyHub extends EventEmitter {
  private readonly sessions = new Map<string, Attachment>()
  private readonly sizes = new Map<string, { cols: number; rows: number }>()
  private readonly exited = new WeakSet<PtyProcess>()
  private disposed = false

  constructor(
    private readonly spawn: SpawnFn,
    private readonly opts: PtyHubOptions
  ) {
    super()
  }

  override on(eventName: 'data', listener: (name: string, chunk: string) => void): this
  /** attach 进程已就绪、可以注入输入（见 isReady） */
  override on(eventName: 'attached', listener: (name: string) => void): this
  override on(eventName: string | symbol, listener: (...args: never[]) => void): this {
    return super.on(eventName, listener as (...args: unknown[]) => void)
  }

  /** 确保会话已挂载到 bgId；幂等。bgId 变化（如重启）时断开旧连接并清空回放缓冲。 */
  ensure(name: string, bgId: string, reason = 'auto'): void {
    if (this.disposed) return
    let s = this.sessions.get(name)
    if (s && s.bgId === bgId && (s.pty || s.checking || s.timer)) {
      s.reason = reason
      return
    }
    if (!s) {
      s = {
        bgId,
        reason,
        pty: undefined,
        gen: 0,
        checking: false,
        timer: undefined,
        failures: 0,
        saveEpoch: 0,
        ready: false,
        readyTimer: undefined,
        firstOutputAt: undefined,
        fallbackExpired: false,
        probe: ''
      }
      this.sessions.set(name, s)
    } else {
      if ((s.bgId ?? s.prevBgId) !== bgId) {
        s.lastScreen = undefined
        s.saveEpoch++
        this.releaseScreen(s, false) // 换了会话：旧画面不属于新会话
      }
      this.teardown(s)
      s.bgId = bgId
      s.reason = reason
    }
    this.attach(name, s)
  }

  /**
   * attach 进程已进入可输入状态（开启 bracketed paste，或兜底超时）。'attached' 事件在此时才发出；
   * 在此之前注入的 `\r` 会变成换行，文本停在输入框里不提交（I1）。
   */
  isReady(name: string): boolean {
    const s = this.sessions.get(name)
    return Boolean(s?.pty && s.ready)
  }

  write(name: string, data: string): void {
    const pty = this.sessions.get(name)?.pty
    if (!pty) throw new Error(`会话 ${name} 的终端尚未挂载`)
    pty.write(data)
  }

  /** 调整尺寸；与当前尺寸相同时做一次 rows-1 再恢复的微调，触发 TUI 整屏重绘（回放后视图可能从序列中间开始）。 */
  resize(name: string, cols: number, rows: number): void {
    const prev = this.sizes.get(name) ?? { cols: DEFAULT_COLS, rows: DEFAULT_ROWS }
    this.sizes.set(name, { cols, rows })
    const s = this.sessions.get(name)
    const pty = s?.pty
    if (!pty) return
    const resizeBoth = (c: number, r: number): void => {
      // headless 终端的 resize 排在已写入的输出之后，保证每块输出都按它被画出时的尺寸解析
      if (s.screen) this.resizeScreen(s.screen, c, r)
      pty.resize(c, r)
    }
    if (prev.cols === cols && prev.rows === rows) {
      if (rows > 1) resizeBoth(cols, rows - 1)
      resizeBoth(cols, rows)
    } else {
      resizeBoth(cols, rows)
    }
  }

  private resizeScreen(sc: ScreenState, cols: number, rows: number): void {
    sc.cols = cols
    sc.rows = rows
    sc.term.write('', () => sc.term.resize(cols, rows))
  }

  private readonly userInputAt = new Map<string, number>()

  /** 记下用户在该会话终端里键入（区别于 app 自己的注入）；自动重启据此避开用户正在输入的会话。 */
  noteUserInput(name: string): void {
    this.userInputAt.set(name, Date.now())
  }

  /** 用户最近一次在该会话终端里键入的时间；没有记录返回 undefined。 */
  lastUserInputAt(name: string): number | undefined {
    return this.userInputAt.get(name)
  }

  /** 会话 attach 进程最近一次输出的时间；未挂载或从未输出返回 undefined。 */
  lastOutputAt(name: string): number | undefined {
    return this.sessions.get(name)?.lastData
  }

  /**
   * 当前屏幕状态（TK-167）：挂载中取 headless 终端序列化（先等已写入的输出解析完），否则取断开时保存的最后画面；
   * 都没有返回 undefined。屏幕状态与尺寸绑定，renderer 须先把 xterm 调成该尺寸再写入。
   */
  async snapshot(name: string): Promise<ScreenSnapshot | undefined> {
    const s = this.sessions.get(name)
    if (!s) return undefined
    await s.saving
    const sc = s.screen
    if (sc?.hasOutput) {
      await new Promise<void>((resolve) => sc.term.write('', resolve))
      return serializeScreen(sc)
    }
    return s.lastScreen
  }

  /** 当前画面底部最后 n 行非空文字；没有挂载返回空数组。 */
  async screenTail(name: string, n: number): Promise<string[]> {
    const sc = this.sessions.get(name)?.screen
    if (!sc) return []
    await new Promise<void>((resolve) => sc.term.write('', resolve))
    const buf = sc.term.buffer.active
    const lines: string[] = []
    for (let y = buf.baseY; y < buf.baseY + sc.term.rows; y++) lines.push(buf.getLine(y)?.translateToString(true).trim() ?? '')
    return lines.filter((l) => l !== '').slice(-n)
  }

  /** 此刻持有 headless 终端的会话名（测试与内存巡检用）。 */
  screenNames(): string[] {
    return [...this.sessions].filter(([, s]) => s.screen !== undefined).map(([n]) => n)
  }

  /** 断开会话（会话停止 / 项目切换 / 按需策略到期时调用）：结束 attach 进程、取消重连，序列化最后画面后释放 headless 终端。 */
  detach(name: string): void {
    const s = this.sessions.get(name)
    if (!s) return
    this.teardown(s)
    this.releaseScreen(s)
    s.prevBgId = s.bgId ?? s.prevBgId
    s.bgId = undefined
    // 断开后没有输出可言：不保留旧的输出时间，否则巡检会把"没挂载"误判成"长时间没有输出"
    s.lastData = undefined
  }

  /** 此刻有 attach 进程（或正在建立）的会话。 */
  attachedNames(): string[] {
    return [...this.sessions].filter(([, s]) => s.pty !== undefined || s.checking || s.timer !== undefined).map(([n]) => n)
  }

  dispose(): void {
    this.disposed = true
    for (const s of this.sessions.values()) {
      this.teardown(s)
      this.releaseScreen(s, false)
    }
    this.sessions.clear()
  }

  /** 序列化最后画面（有输出时）并释放 headless 终端。 */
  private releaseScreen(s: Attachment, save = true): void {
    const sc = s.screen
    if (!sc) return
    s.screen = undefined
    if (!save || !sc.hasOutput) {
      sc.term.dispose()
      return
    }
    // 已写入但还没解析完的输出要计入最后画面：排在它们之后序列化，再释放
    const epoch = s.saveEpoch
    const prev = s.saving
    const saving: Promise<void> = new Promise<void>((resolve) => {
      sc.term.write('', () => {
        if (s.saveEpoch === epoch) s.lastScreen = serializeScreen(sc)
        sc.term.dispose()
        resolve()
      })
    }).then(async () => {
      await prev
      if (s.saving === saving) s.saving = undefined
    })
    s.saving = saving
  }

  private teardown(s: Attachment): void {
    s.gen++
    s.checking = false
    s.failures = 0
    if (s.timer) clearTimeout(s.timer)
    s.timer = undefined
    this.resetReady(s)
    if (s.pty) this.kill(s.pty)
    s.pty = undefined
  }

  private resetReady(s: Attachment): void {
    s.ready = false
    if (s.readyTimer) clearTimeout(s.readyTimer)
    s.readyTimer = undefined
    s.firstOutputAt = undefined
    s.fallbackExpired = false
    s.probe = ''
  }

  private markReady(name: string, s: Attachment, pty: PtyProcess): void {
    if (s.pty !== pty || s.ready) return
    s.ready = true
    if (s.readyTimer) clearTimeout(s.readyTimer)
    s.readyTimer = undefined
    this.emit('attached', name)
  }

  private readyAfter(name: string, s: Attachment, pty: PtyProcess, delay: number): void {
    if (delay <= 0) return this.markReady(name, s, pty)
    if (s.readyTimer) clearTimeout(s.readyTimer)
    s.readyTimer = setTimeout(() => {
      s.readyTimer = undefined
      this.markReady(name, s, pty)
    }, delay)
  }

  /** 每块输出都用来判断是否就绪（attach 首屏 0.5–4.5s，见探针笔记）。 */
  private trackReady(name: string, s: Attachment, pty: PtyProcess, chunk: string): void {
    if (s.ready) return
    const seen = s.probe + chunk
    if (seen.includes(BRACKETED_PASTE_ON)) return this.markReady(name, s, pty)
    s.probe = seen.slice(-(BRACKETED_PASTE_ON.length - 1))
    if (s.firstOutputAt === undefined) {
      s.firstOutputAt = Date.now()
      if (s.fallbackExpired) this.readyAfter(name, s, pty, READY_AFTER_OUTPUT_MS)
    }
  }

  private kill(pty: PtyProcess): void {
    try {
      pty.kill('SIGHUP')
    } catch {
      return // 进程已不存在
    }
    const t = setTimeout(() => {
      if (this.exited.has(pty)) return
      try {
        pty.kill('SIGKILL')
      } catch {
        // 进程已不存在
      }
    }, KILL_GRACE_MS)
    t.unref?.()
  }

  private attach(name: string, s: Attachment): void {
    const gen = s.gen
    const bgId = s.bgId
    if (bgId === undefined) return
    s.checking = true
    this.opts
      .isAlive(name, bgId)
      .then((alive) => {
        if (this.disposed || s.gen !== gen) return
        s.checking = false
        if (!alive) {
          console.warn(`[PtyHub] 会话 ${name}（${bgId}）未存活，不挂载终端`)
          return
        }
        this.spawnFor(name, s, bgId)
      })
      .catch((e: unknown) => {
        if (s.gen !== gen) return
        s.checking = false
        console.error(`[PtyHub] 检查会话 ${name} 是否存活失败，稍后重试：`, errMsg(e))
        this.scheduleRetry(name, s)
      })
  }

  /** 挂载失败（瞬时错误）时按退避重试，直到成功或目标变化（gen 变化即作废）。 */
  private scheduleRetry(name: string, s: Attachment): void {
    if (this.disposed) return
    const gen = s.gen
    const delay = Math.min(REATTACH_MS * 2 ** s.failures, MAX_RETRY_MS)
    s.failures++
    s.timer = setTimeout(() => {
      s.timer = undefined
      if (this.disposed || s.gen !== gen) return
      this.attach(name, s)
    }, delay)
  }

  private spawnFor(name: string, s: Attachment, bgId: string): void {
    const size = this.sizes.get(name) ?? { cols: DEFAULT_COLS, rows: DEFAULT_ROWS }
    let pty: PtyProcess
    try {
      pty = this.spawn({ name, bgId, reason: s.reason, cols: size.cols, rows: size.rows })
    } catch (e) {
      console.error(`[PtyHub] 为会话 ${name} 启动 claude attach 失败，稍后重试：`, errMsg(e))
      this.scheduleRetry(name, s)
      return
    }
    const gen = s.gen
    s.failures = 0
    this.resetReady(s)
    // 重新挂载：旧画面存为 lastScreen，换一个与当前 pty 同尺寸的新终端（attach 会整屏重绘）
    this.releaseScreen(s)
    s.screen = newScreen(size.cols, size.rows)
    s.pty = pty
    s.readyTimer = setTimeout(() => {
      s.readyTimer = undefined
      if (s.pty !== pty || s.ready) return
      s.fallbackExpired = true
      if (s.firstOutputAt !== undefined) this.readyAfter(name, s, pty, s.firstOutputAt + READY_AFTER_OUTPUT_MS - Date.now())
    }, READY_FALLBACK_MS)
    pty.onData((chunk) => {
      if (s.pty !== pty) return
      s.lastData = Date.now()
      this.trackReady(name, s, pty, chunk)
      if (s.screen) {
        s.screen.hasOutput = true
        s.screen.updatedAt = Date.now()
        s.screen.term.write(chunk)
      }
      this.emit('data', name, chunk)
    })
    pty.onExit(({ exitCode }) => {
      this.exited.add(pty)
      if (s.pty !== pty) return
      s.pty = undefined
      this.resetReady(s)
      if (this.disposed || s.gen !== gen) return
      // attach 退出但会话可能仍在：保留 headless 终端，直到重新挂载换成新的（画面期间照常可看）
      console.warn(`[PtyHub] 会话 ${name} 的 attach 进程已退出（退出码 ${exitCode}），${REATTACH_MS / 1000} 秒后确认存活再重连`)
      s.timer = setTimeout(() => {
        s.timer = undefined
        if (this.disposed || s.gen !== gen) return
        this.attach(name, s)
      }, REATTACH_MS)
    })
  }
}
