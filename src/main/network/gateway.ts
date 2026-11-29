import { execFile } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { readFile } from 'node:fs/promises'
import { isGatewayIp, normalizeMac, sameGateway, type GatewayInfo } from '../../shared/smartProfiles'

/**
 * 默认网关检测（TK-333 智能 Profile）：读取当前默认网关（IP + MAC + 网卡），检测网络变化。
 * - macOS：`route -n get default` 取 gateway / interface；`arp -n <网关>` 取 MAC，ARP 缓存为空时先发 UDP 包 + ping 一次网关再读（D-62）；
 *   子进程读 ARP 受 macOS「本地网络」隐私权限限制（TK-334）：app 须获授权，没授权时读不到 MAC，按只用 IP 回退；
 * - 连续两次读到相同的新网关才判定为变化（防抖）；读不到默认网关（断网）不算变化，只记日志；
 * - 兜底轮询间隔不小于 30 秒（TK-81：降低进程创建频率）。
 */

export type RunCmd = (file: string, args: readonly string[]) => Promise<string>
/** 向网关发一个本地 UDP 包（失败 / 被拒都不抛）。 */
export type ProbeGateway = (ip: string) => Promise<void>

/** macOS「本地网络」隐私权限的系统设置页（隐私与安全性 → 本地网络）。 */
export const LOCAL_NETWORK_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork'

const CMD_TIMEOUT_MS = 5000

/**
 * 执行命令取 stdout。非 0 退出但 stdout 有内容时仍返回 stdout：实测由 Electron / node 子进程调用 `arp -n <ip>`
 * 会以退出码 1 结束、却照常输出 ARP 记录（终端里退出码为 0）；没有默认路由时 `route` 的 stdout 为空，仍按失败处理。
 */
export const runCmd: RunCmd = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: CMD_TIMEOUT_MS }, (err, stdout) => {
      const out = String(stdout)
      if (err && out.trim() === '') reject(err)
      else resolve(out)
    })
  })

/**
 * 向网关发一个 UDP 包（discard 端口，对端不需要回应）：由 app 主进程自己发起本地网络访问——
 * macOS 首次会弹「本地网络」授权（Info.plist 的 NSLocalNetworkUsageDescription 提供说明），同时让网关的 ARP 记录就位。
 * 授权后，由 app 拉起的子进程（`arp`）才读得到链路层地址（TK-334）。
 */
export const probeGateway: ProbeGateway = (ip) =>
  new Promise((resolve) => {
    let done = false
    const socket = createSocket('udp4')
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        // 已关闭
      }
      resolve()
    }
    const timer = setTimeout(finish, 1000)
    socket.on('error', finish)
    try {
      socket.send(Buffer.from([0]), 9, ip, finish)
    } catch {
      finish()
    }
  })

/** 解析 `route -n get default`：gateway 必须是 IP（VPN 等只有网卡、没有网关 IP 时返回 undefined）。 */
export function parseRouteGet(text: string): { ip: string; interface?: string } | undefined {
  const ip = /^\s*gateway:\s*(\S+)/m.exec(text)?.[1]
  if (ip === undefined || !isGatewayIp(ip)) return undefined
  const iface = /^\s*interface:\s*(\S+)/m.exec(text)?.[1]
  return { ip, ...(iface ? { interface: iface } : {}) }
}

/** 解析 `arp -n <ip>`：`? (192.168.50.1) at 02:00:5e:10:00:f9 on en0 …`；`(incomplete)` / no entry 返回 undefined。 */
export function parseArp(text: string, ip: string): string | undefined {
  for (const line of text.split('\n')) {
    if (!line.includes(`(${ip})`)) continue
    const m = / at (\S+)/.exec(line)
    if (m) return normalizeMac(m[1])
  }
  return undefined
}

/** 读当前默认网关；没有默认网关（断网）返回 undefined。 */
export async function readDefaultGateway(run: RunCmd = runCmd, probe: ProbeGateway = probeGateway): Promise<GatewayInfo | undefined> {
  let route: string
  try {
    route = await run('/sbin/route', ['-n', 'get', 'default'])
  } catch {
    return undefined // 没有默认路由时 route 以非 0 退出
  }
  const gw = parseRouteGet(route)
  if (!gw) return undefined
  const arp = async (): Promise<string | undefined> => parseArp(await run('/usr/sbin/arp', ['-n', gw.ip]).catch(() => ''), gw.ip)
  let mac = await arp()
  if (mac === undefined) {
    // 刚切网络时 ARP 缓存可能是空的：先由本进程向网关发一个 UDP 包（触发 macOS 本地网络授权，TK-334），再 ping 一次，然后再读（失败不要紧）
    await probe(gw.ip).catch(() => undefined)
    await run('/sbin/ping', ['-c', '1', '-t', '1', gw.ip]).catch(() => '')
    mac = await arp()
  }
  return { ...gw, ...(mac ? { mac } : {}) }
}

/**
 * e2e / 调试用：从文件读网关（JSON `{ "ip": "…", "mac": "…", "interface": "…" }`，空文件或 `null` = 断网），
 * 由环境变量 FLAGSHIP_GATEWAY_FILE 指定；不碰真实网络命令。
 */
export async function readGatewayFile(file: string): Promise<GatewayInfo | undefined> {
  const text = await readFile(file, 'utf8').catch(() => '')
  if (text.trim() === '' || text.trim() === 'null') return undefined
  let raw: Partial<GatewayInfo>
  try {
    raw = JSON.parse(text) as Partial<GatewayInfo>
  } catch {
    return undefined // 写到一半 / 格式错：按读不到处理（断网不算变化）
  }
  if (typeof raw.ip !== 'string' || !isGatewayIp(raw.ip)) return undefined
  const mac = normalizeMac(raw.mac)
  return { ip: raw.ip, ...(mac ? { mac } : {}), ...(typeof raw.interface === 'string' ? { interface: raw.interface } : {}) }
}

/** 兜底轮询的最小间隔（TK-81）。 */
export const MIN_POLL_MS = 30_000
/** 读到不同网关后，隔多久再读一次确认（防抖）。 */
export const CONFIRM_DELAY_MS = 3000

export interface GatewayWatcherDeps {
  read: () => Promise<GatewayInfo | undefined>
  /** 网络变化（已防抖）：prev 为之前的网关（启动后第一次为 undefined） */
  onChange: (gw: GatewayInfo, prev: GatewayInfo | undefined) => void
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  log: (msg: string) => void
  /** 兜底轮询间隔，默认 60 秒；小于 30 秒按 30 秒（e2e 可用 allowFastPoll 放开） */
  pollMs?: number
  allowFastPoll?: boolean
  confirmDelayMs?: number
}

export class GatewayWatcher {
  private current: GatewayInfo | undefined
  private candidate: GatewayInfo | undefined
  private pollTimer: unknown
  private confirmTimer: unknown
  private running = false
  private chain: Promise<void> = Promise.resolve()
  private offline = false

  constructor(private readonly deps: GatewayWatcherDeps) {}

  /** 当前已判定的网关（还没判定出来时为 undefined）。 */
  get gateway(): GatewayInfo | undefined {
    return this.current
  }

  get isRunning(): boolean {
    return this.running
  }

  private get pollMs(): number {
    const ms = this.deps.pollMs ?? 60_000
    return this.deps.allowFastPoll ? ms : Math.max(MIN_POLL_MS, ms)
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.deps.log('[网关] 开始检测网络变化（有项目引用智能 Profile）')
    void this.check('启动')
    this.schedulePoll()
  }

  stop(): void {
    if (!this.running) return
    this.running = false
    this.deps.clearTimer(this.pollTimer)
    this.deps.clearTimer(this.confirmTimer)
    this.pollTimer = this.confirmTimer = undefined
    this.candidate = undefined
    this.deps.log('[网关] 停止检测（没有项目引用智能 Profile）')
  }

  /** 立即检测一次（系统唤醒、网络在线状态变化）。 */
  trigger(reason: string): Promise<void> {
    if (!this.running) return Promise.resolve()
    return this.check(reason)
  }

  private schedulePoll(): void {
    this.pollTimer = this.deps.setTimer(() => {
      if (!this.running) return
      void this.check('轮询').finally(() => {
        if (this.running) this.schedulePoll()
      })
    }, this.pollMs)
  }

  /** 串行检测：读到不同网关先记为候选，隔一会儿再读一次，相同才判定为变化。 */
  check(reason: string): Promise<void> {
    const run = async (): Promise<void> => {
      let gw: GatewayInfo | undefined
      try {
        gw = await this.deps.read()
      } catch (e) {
        this.deps.log(`[网关] 读取默认网关失败（${reason}）：${e instanceof Error ? e.message : String(e)}`)
        return
      }
      if (!this.running) return
      if (gw === undefined) {
        if (!this.offline) this.deps.log(`[网关] 没有默认网关（断网），不视为网络变化（${reason}）`)
        this.offline = true
        this.candidate = undefined
        return
      }
      this.offline = false
      if (this.current && sameGateway(this.current, gw)) {
        this.candidate = undefined
        if (this.current.mac === undefined && gw.mac !== undefined) this.current = { ...this.current, mac: gw.mac } // 之前没取到 MAC，补上
        return
      }
      if (this.candidate && sameGateway(this.candidate, gw)) {
        const prev = this.current
        this.current = { ...gw, ...(gw.mac === undefined && this.candidate.mac ? { mac: this.candidate.mac } : {}) }
        this.candidate = undefined
        this.deps.log(`[网关] 网络${prev ? '变化' : '已识别'}：${prev ? `${prev.ip} → ` : ''}${this.current.ip}${this.current.mac ? `（${this.current.mac}）` : '（未取到 MAC）'}`)
        this.deps.onChange(this.current, prev)
        return
      }
      this.candidate = gw
      this.deps.clearTimer(this.confirmTimer)
      this.confirmTimer = this.deps.setTimer(() => void this.check('确认'), this.deps.confirmDelayMs ?? CONFIRM_DELAY_MS)
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }
}
