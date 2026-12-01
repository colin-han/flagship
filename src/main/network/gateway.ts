import { execFile } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { readFile } from 'node:fs/promises'
import { isGatewayIp, normalizeMac, sameGateway, type GatewayInfo } from '../../shared/smartProfiles'

/**
 * 默认网关检测（TK-333 智能 Profile）：读取当前默认网关（IP + MAC + 网卡），检测网络变化。
 * - macOS：`route -n get default` 取 gateway / interface；MAC 先从系统动态配置（scutil，configd 对路由器的 ARP 结果）读（TK-348），
 *   读不到再 `arp -n <网关>`，ARP 缓存为空时先发 UDP 包 + ping 一次网关再读（D-62）；
 *   app 拉起的 arp 会被 macOS 隐私脱敏（TK-334 / TK-344，授权后实测仍如此），所以 arp 只作回退；都读不到按只用 IP 回退；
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

/** MAC 脱敏：只留首尾各一段（`02:**:**:**:**:59`），写日志用。 */
export function maskMac(mac: string | undefined): string {
  const parts = mac?.split(':')
  if (!parts || parts.length !== 6) return mac ? '<异常>' : '无'
  return `${parts[0]}:**:**:**:**:${parts[5]}`
}

/** 命令输出压成一行并截断（日志用；MAC 一律脱敏）。 */
function brief(text: string): string {
  const one = text.replace(/[0-9a-f]{1,2}(?::[0-9a-f]{1,2}){5}/gi, (m) => maskMac(normalizeMac(m))).replace(/\s+/g, ' ').trim()
  return one === '' ? '<空>' : one.length > 160 ? `${one.slice(0, 160)}…` : one
}

/** 执行 `scutil`，commands 从 stdin 传入（`show <key>` 等），返回 stdout。 */
export type RunScutil = (commands: string) => Promise<string>

export const runScutil: RunScutil = (commands) =>
  new Promise((resolve, reject) => {
    const child = execFile('/usr/sbin/scutil', [], { timeout: CMD_TIMEOUT_MS }, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout))
    })
    child.stdin?.end(commands)
  })

/** 解析 scutil `show` 输出里的一个字符串字段（`  Key : value`）。 */
function scutilField(text: string, key: string): string | undefined {
  return new RegExp(`^\\s*${key}\\s*:\\s*(\\S+)\\s*$`, 'm').exec(text)?.[1]
}

/**
 * 从系统动态配置（SCDynamicStore，configd）读网关 MAC（TK-348）：
 * configd 联网时会对路由器做 ARP，结果记在 `State:/Network/Service/<主服务>/IPv4` 的
 * `ARPResolvedIPAddress` / `ARPResolvedHardwareAddress`（也用于 NetworkSignature）。
 * 实测 macOS 27 对 app 拉起的 `arp` / sysctl 一律隐私脱敏（ARP 表为空），而 scutil 读这里不受影响，与终端 `arp -n` 一致。
 * 只有记录的 IP 等于当前默认网关时才采用（VPN / 多服务时主服务的路由器可能不是默认网关）。
 */
export async function readRouterMacFromStore(scutil: RunScutil, gwIp: string): Promise<{ mac?: string; detail: string }> {
  const global = await scutil('show State:/Network/Global/IPv4\n')
  const svc = scutilField(global, 'PrimaryService')
  if (!svc || !/^[\w-]+$/.test(svc)) return { detail: '没有主服务' }
  const ipv4 = await scutil(`show State:/Network/Service/${svc}/IPv4\n`)
  const ip = scutilField(ipv4, 'ARPResolvedIPAddress')
  const mac = normalizeMac(scutilField(ipv4, 'ARPResolvedHardwareAddress'))
  if (!ip || !mac) return { detail: `主服务 ${svc} 没有路由器 ARP 记录` }
  if (ip !== gwIp) return { detail: `主服务记录的路由器是 ${ip}，不是默认网关` }
  return { mac, detail: `主服务 ${svc}` }
}

export interface ReadGatewayOptions {
  /** 逐步记录检测过程（route / arp / 探测 / ping，MAC 已脱敏），写入持久日志 */
  log?: (msg: string) => void
  /** 先从系统动态配置读网关 MAC（TK-348，macOS）；没给或没读到时回退到 arp */
  scutil?: RunScutil
  /** 取不到网关 MAC 时回报：系统整张 ARP 表是否对本 app 隐藏（`arp -an` 一条记录都没有 = 被「本地网络」隐私过滤） */
  onDiag?: (diag: { arpTableHidden: boolean }) => void
}

/** 读当前默认网关；没有默认网关（断网）返回 undefined。 */
export async function readDefaultGateway(run: RunCmd = runCmd, probe: ProbeGateway = probeGateway, opts: ReadGatewayOptions = {}): Promise<GatewayInfo | undefined> {
  const log = opts.log ?? ((): void => undefined)
  let route: string
  try {
    route = await run('/sbin/route', ['-n', 'get', 'default'])
  } catch (e) {
    log(`route：没有默认路由（${e instanceof Error ? e.message : String(e)}）`)
    return undefined // 没有默认路由时 route 以非 0 退出
  }
  const gw = parseRouteGet(route)
  if (!gw) {
    log(`route：默认路由没有网关 IP（${brief(route)}）`)
    return undefined
  }
  log(`route：网关 ${gw.ip}，网卡 ${gw.interface ?? '未知'}`)
  if (opts.scutil) {
    const r = await readRouterMacFromStore(opts.scutil, gw.ip).catch((e: unknown) => ({ mac: undefined, detail: `执行失败（${e instanceof Error ? e.message : String(e)}）` }))
    log(`系统网络配置：${r.mac ? `MAC ${maskMac(r.mac)}（${r.detail}）` : `没取到 MAC，${r.detail}；改用 arp`}`)
    if (r.mac) return { ...gw, mac: r.mac }
  }
  const arp = async (tag: string): Promise<string | undefined> => {
    const out = await run('/usr/sbin/arp', ['-n', gw.ip]).catch((e: unknown) => {
      log(`arp ${tag}：执行失败（${e instanceof Error ? e.message : String(e)}）`)
      return ''
    })
    const mac = parseArp(out, gw.ip)
    log(`arp ${tag}：${mac ? `MAC ${maskMac(mac)}` : `没取到 MAC，输出：${brief(out)}`}`)
    return mac
  }
  let mac = await arp('第一次')
  if (mac === undefined) {
    // 刚切网络时 ARP 缓存可能是空的：先由本进程向网关发一个 UDP 包（触发 macOS 本地网络授权，TK-334），再 ping 一次，然后再读（失败不要紧）
    await probe(gw.ip).then(
      () => log('探测：已向网关发 UDP 包（端口 9）'),
      (e: unknown) => log(`探测：发送失败（${e instanceof Error ? e.message : String(e)}）`)
    )
    const ping = await run('/sbin/ping', ['-c', '1', '-t', '1', gw.ip]).then(
      (o) => (/1 packets received|bytes from/.test(o) ? '收到应答' : '无应答'),
      () => '执行失败'
    )
    log(`ping：${ping}`)
    mac = await arp('第二次')
    if (mac === undefined && opts.onDiag) {
      // 网关明明能 ping 通却没有 ARP 记录：看整张 ARP 表是否被系统隐藏（本地网络权限，TK-344）
      const all = await run('/usr/sbin/arp', ['-an']).catch(() => '')
      const entries = all.split('\n').filter((l) => / at \S+ on /.test(l)).length
      log(`arp -an：${entries} 条记录${entries === 0 ? '（整张 ARP 表为空，判定被系统「本地网络」隐私过滤）' : '（有其它记录，但没有网关）'}`)
      opts.onDiag({ arpTableHidden: entries === 0 })
    }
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
