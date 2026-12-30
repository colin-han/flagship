import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayWatcher, MIN_POLL_MS, maskMac, parseArp, parseRouteGet, readDefaultGateway, readRouterMacFromStore, type RunCmd, type RunScutil } from '../../src/main/network/gateway'
import { createGatewayLog } from '../../src/main/controller/smartNetwork'
import { SMART_STATE_FILE, SmartProfileGate, type GatewaySource, type SmartGateHost } from '../../src/main/network/smartGate'
import type { NetworkStateView } from '../../src/shared/ipc/network'
import type { GatewayInfo, GatewayRule, SmartProfiles } from '../../src/shared/smartProfiles'
import { manualClock, type ManualClock } from '../helpers/clock'
import { waitFor } from '../helpers/waitFor'

const ROUTE = `   route to: default
destination: default
       mask: default
    gateway: 192.168.50.1
  interface: en0
      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>
`
const ARP = '? (192.168.50.1) at 02:00:5e:10:00:f9 on en0 ifscope [ethernet]\n'

describe('默认网关读取（route / arp）', () => {
  it('解析 route -n get default：gateway 与 interface；没有网关 IP（如只有网卡的 VPN）返回 undefined', () => {
    expect(parseRouteGet(ROUTE)).toEqual({ ip: '192.168.50.1', interface: 'en0' })
    expect(parseRouteGet('   route to: default\n  interface: utun4\n')).toBeUndefined()
    expect(parseRouteGet('    gateway: link#14\n')).toBeUndefined()
  })

  it('解析 arp -n：取 MAC 并规范化；incomplete / 没有条目返回 undefined', () => {
    expect(parseArp(ARP, '192.168.50.1')).toBe('02:00:5e:10:00:f9')
    expect(parseArp('? (10.0.0.1) at 0:1a:2b:3:4:5 on en0 ifscope [ethernet]', '10.0.0.1')).toBe('00:1a:2b:03:04:05')
    expect(parseArp('? (10.0.0.1) at (incomplete) on en0 ifscope [ethernet]', '10.0.0.1')).toBeUndefined()
    expect(parseArp('10.0.0.1 (10.0.0.1) -- no entry', '10.0.0.1')).toBeUndefined()
  })

  it('ARP 缓存为空：先 ping 一次网关再读；仍没有就只返回 IP', async () => {
    const calls: string[] = []
    let arpReads = 0
    const run = (macAfterPing: boolean): RunCmd => async (file, args) => {
      calls.push(`${file.split('/').pop()} ${args.join(' ')}`)
      if (file.endsWith('route')) return ROUTE
      if (file.endsWith('arp')) return ++arpReads > 1 && macAfterPing ? ARP : '? (192.168.50.1) at (incomplete) on en0'
      return ''
    }
    expect(await readDefaultGateway(run(true))).toEqual({ ip: '192.168.50.1', interface: 'en0', mac: '02:00:5e:10:00:f9' })
    expect(calls).toEqual(['route -n get default', 'arp -n 192.168.50.1', 'ping -c 1 -t 1 192.168.50.1', 'arp -n 192.168.50.1'])
    arpReads = 0
    expect(await readDefaultGateway(run(false))).toEqual({ ip: '192.168.50.1', interface: 'en0' })
  })

  it('TK-334：ARP 读不到时先由本进程向网关发探测包（触发 macOS 本地网络授权）再 ping 再读；第一次就读到 MAC 不探测', async () => {
    const order: string[] = []
    let arpReads = 0
    const run: RunCmd = async (file) => {
      if (file.endsWith('route')) return ROUTE
      if (file.endsWith('ping')) {
        order.push('ping')
        return ''
      }
      order.push('arp')
      return ++arpReads > 1 ? ARP : '192.168.50.1 (192.168.50.1) -- no entry'
    }
    const probe = async (ip: string): Promise<void> => void order.push(`probe ${ip}`)
    expect((await readDefaultGateway(run, probe))?.mac).toBe('02:00:5e:10:00:f9')
    expect(order).toEqual(['arp', 'probe 192.168.50.1', 'ping', 'arp'])
    // 已经读到 MAC：不探测
    order.length = 0
    arpReads = 5
    await readDefaultGateway(run, probe)
    expect(order).toEqual(['arp'])
  })

  it('TK-334：探测失败（被拒 / 抛错）不影响读取，仍按只有 IP 回退', async () => {
    const run: RunCmd = async (file) => (file.endsWith('route') ? ROUTE : file.endsWith('arp') ? '192.168.50.1 (192.168.50.1) -- no entry' : '')
    const probe = (): Promise<void> => Promise.reject(new Error('EHOSTUNREACH'))
    expect(await readDefaultGateway(run, probe)).toEqual({ ip: '192.168.50.1', interface: 'en0' })
  })

  it('没有默认路由（断网）返回 undefined', async () => {
    expect(await readDefaultGateway(() => Promise.reject(new Error('route: writing to routing socket: not in table')))).toBeUndefined()
  })
})

describe('GatewayWatcher：防抖、断网、轮询下限', () => {
  let clock: ManualClock
  let current: GatewayInfo | undefined
  let reads: number
  let changes: Array<{ gw: GatewayInfo; prev?: GatewayInfo }>
  const make = (pollMs?: number): GatewayWatcher =>
    new GatewayWatcher({
      read: async () => {
        reads++
        return current
      },
      onChange: (gw, prev) => void changes.push({ gw, ...(prev ? { prev } : {}) }),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: () => undefined,
      ...(pollMs !== undefined ? { pollMs } : {}),
      confirmDelayMs: 1000
    })
  beforeEach(() => {
    clock = manualClock(0)
    current = { ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff' }
    reads = 0
    changes = []
  })

  it('启动：读两次相同才判定；之后同一网络不再触发', async () => {
    const w = make()
    w.start()
    await waitFor(() => expect(reads).toBe(1))
    expect(changes).toHaveLength(0)
    clock.advance(1000)
    await waitFor(() => expect(changes).toHaveLength(1))
    expect(changes[0]).toEqual({ gw: current })
    await w.check('again')
    expect(changes).toHaveLength(1)
    w.stop()
  })

  it('抖动：只读到一次的新网关不算变化；连续两次相同的新网关才算', async () => {
    const w = make()
    w.start()
    await waitFor(() => expect(reads).toBe(1))
    clock.advance(1000)
    await waitFor(() => expect(changes).toHaveLength(1))
    current = { ip: '192.168.1.1', mac: '11:22:33:44:55:66' }
    await w.check('blip')
    current = { ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff' } // 又回来了
    clock.advance(1000)
    await waitFor(() => expect(reads).toBe(4))
    expect(changes).toHaveLength(1)
    current = { ip: '192.168.1.1', mac: '11:22:33:44:55:66' }
    await w.check('switch')
    await w.check('switch-2')
    expect(changes).toHaveLength(2)
    expect(changes[1]?.prev).toEqual({ ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff' })
    w.stop()
  })

  it('同 IP 不同 MAC 视为网络变化；之前没取到 MAC、现在取到时不算变化', async () => {
    const w = make()
    current = { ip: '10.0.0.1' }
    w.start()
    await w.check('2')
    expect(changes).toHaveLength(1)
    current = { ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff' }
    await w.check('mac-appears')
    expect(changes).toHaveLength(1)
    expect(w.gateway?.mac).toBe('aa:bb:cc:dd:ee:ff')
    current = { ip: '10.0.0.1', mac: '11:22:33:44:55:66' }
    await w.check('other')
    await w.check('other-2')
    expect(changes).toHaveLength(2)
    w.stop()
  })

  it('断网（没有默认网关）不视为变化；恢复到同一网络也不触发', async () => {
    const w = make()
    w.start()
    await w.check('2')
    expect(changes).toHaveLength(1)
    current = undefined
    await w.check('offline')
    await w.check('offline-2')
    current = { ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff' }
    await w.check('back')
    expect(changes).toHaveLength(1)
    w.stop()
  })

  it('兜底轮询间隔不小于 30 秒', async () => {
    const w = make(1000)
    w.start()
    await waitFor(() => expect(reads).toBe(1))
    clock.advance(1000) // 防抖的确认读
    await waitFor(() => expect(reads).toBe(2))
    clock.advance(MIN_POLL_MS - 1001)
    expect(reads).toBe(2)
    clock.advance(1)
    await waitFor(() => expect(reads).toBe(3))
    w.stop()
    expect(w.isRunning).toBe(false)
  })
})

describe('SmartProfileGate：暂停 / 确认 / 取消', () => {
  let dir: string
  let smart: SmartProfiles
  let refs: Set<string>
  let log: string[]
  let quits: number
  let states: NetworkStateView[]
  let source: GatewaySource & { gw: GatewayInfo | undefined; running: boolean }
  const statics = new Set(['公司', '家里'])
  let relevant = true
  let hidden: boolean | undefined
  const GW_A: GatewayInfo = { ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff', interface: 'en0' }
  const GW_B: GatewayInfo = { ip: '192.168.1.1', mac: '11:22:33:44:55:66', interface: 'en0' }

  const host = (): SmartGateHost => ({
    smartProfiles: () => smart,
    staticExists: (n) => statics.has(n),
    referencedSmart: async () => new Set(refs),
    pause: async (s) => {
      log.push(`pause ${s}`)
      return [`alpha/w-${s}`]
    },
    resume: async (s, prev, next) => void log.push(`resume ${s} ${prev ?? '-'}→${next ?? '-'}`),
    saveRules: async (s, rules: GatewayRule[]) => {
      const def = smart[s]
      if (def) smart = { ...smart, [s]: { ...def, gateways: rules } }
      log.push(`save ${s}`)
    },
    timeline: async () => undefined,
    broadcast: (st) => void states.push(st),
    ensureVisible: () => void log.push('visible'),
    quitStopAll: () => void quits++,
    localNetworkRelevant: () => relevant,
    arpTableHidden: () => hidden,
    now: () => Date.UTC(2026, 10, 27),
    log: () => undefined
  })
  const gate = (): SmartProfileGate => new SmartProfileGate(dir, host(), source)

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fs-smartgate-'))
    smart = { 自动: { kind: 'smart', gateways: [{ ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff', profile: '公司' }] }, 其他: { kind: 'smart', gateways: [] } }
    refs = new Set(['自动'])
    log = []
    quits = 0
    states = []
    source = {
      gw: undefined,
      running: false,
      get gateway() {
        return this.gw
      },
      get isRunning() {
        return this.running
      },
      start() {
        this.running = true
      },
      stop() {
        this.running = false
      }
    }
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('没有被引用的智能 Profile：不检测网络', async () => {
    refs = new Set()
    const g = gate()
    await g.refresh()
    expect(source.running).toBe(false)
  })

  it('有映射：只暂停使用该智能 Profile 的会话并弹确认框；确认后恢复、记住确认', async () => {
    const g = gate()
    await g.refresh()
    expect(source.running).toBe(true)
    expect(g.confirmedMap()).toEqual({})
    await g.onGateway(GW_A, undefined)
    expect(log).toEqual(['pause 自动', 'visible'])
    expect(g.view().pending).toEqual([{ smart: '自动', gateway: GW_A, mapped: '公司', paused: ['alpha/w-自动'] }])
    await g.confirm('自动', '公司')
    expect(log.at(-1)).toBe('resume 自动 -→公司')
    expect(log).not.toContain('save 自动') // 已有映射，无需保存
    expect(g.confirmedMap()).toEqual({ 自动: '公司' })
    expect(g.view().pending).toEqual([])
    const saved = JSON.parse(await readFile(join(dir, SMART_STATE_FILE), 'utf8')) as { confirmations: Record<string, { staticProfile: string; gateway: unknown }> }
    expect(saved.confirmations['自动']).toMatchObject({ staticProfile: '公司', gateway: { ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff' } })
  })

  it('没有映射：确认时保存映射；手填的映射第一次仍要确认；都确认过后来回切换自动进行（D-148）', async () => {
    const g = gate()
    await g.refresh()
    await g.onGateway(GW_B, undefined)
    expect(g.view().pending[0]?.mapped).toBeUndefined()
    await g.confirm('自动', '家里')
    expect(log).toContain('save 自动')
    expect(smart['自动']?.gateways).toContainEqual({ ip: '192.168.1.1', mac: '11:22:33:44:55:66', profile: '家里' })
    await g.onGateway(GW_A, GW_B)
    expect(g.view().pending[0]?.mapped).toBe('公司')
    await g.confirm('自动', '公司')
    expect(log.at(-1)).toBe('resume 自动 家里→公司')
    log = []
    await g.onGateway(GW_B, GW_A)
    expect(g.view().pending).toEqual([])
    expect(g.confirmedMap()).toEqual({ 自动: '家里' })
    expect(log).toEqual(['pause 自动', 'resume 自动 公司→家里'])
    // 重启 app 后仍然记得
    const g2 = gate()
    await g2.refresh()
    await g2.onGateway(GW_A, undefined)
    expect(g2.view().pending).toEqual([])
    expect(g2.confirmedMap()).toEqual({ 自动: '公司' })
  })

  it('D-148：两个确认过的网络用同一个静态 Profile，切换时不暂停会话', async () => {
    const g = gate()
    await g.refresh()
    await g.onGateway(GW_A, undefined)
    await g.confirm('自动', '公司')
    await g.onGateway(GW_B, GW_A)
    await g.confirm('自动', '公司')
    log = []
    await g.onGateway(GW_A, GW_B)
    expect(log.filter((l) => l.startsWith('pause'))).toEqual([])
    expect(g.confirmedMap()).toEqual({ 自动: '公司' })
  })

  it('D-148：没取到 MAC 的网络每次切换都要确认；映射改了静态 Profile 也要重新确认', async () => {
    const ipOnly: GatewayInfo = { ip: '192.168.1.1', interface: 'en0' }
    const g = gate()
    await g.refresh()
    await g.onGateway(ipOnly, undefined)
    await g.confirm('自动', '家里')
    await g.onGateway(GW_A, ipOnly)
    await g.confirm('自动', '公司')
    await g.onGateway(ipOnly, GW_A)
    expect(g.view().pending[0]).toMatchObject({ gateway: ipOnly, mapped: '家里' })
    await g.confirm('自动', '家里')
    smart = { ...smart, 自动: { kind: 'smart', gateways: [{ ip: '10.0.0.1', mac: 'aa:bb:cc:dd:ee:ff', profile: '家里' }] } }
    await g.onGateway(GW_A, ipOnly)
    expect(g.view().pending[0]).toMatchObject({ gateway: GW_A, mapped: '家里' })
  })

  it('D-148：等待确认时回到确认过的网络，确认框撤掉并恢复会话；旧状态文件里最近一次确认也算', async () => {
    await writeFile(join(dir, SMART_STATE_FILE), JSON.stringify({ version: 1, confirmations: { 自动: { gateway: { ip: GW_A.ip, mac: GW_A.mac }, staticProfile: '公司', confirmedAt: '2026-11-27T00:00:00.000Z' } } }))
    const g = gate()
    await g.refresh()
    await g.onGateway(GW_B, undefined)
    expect(g.view().pending).toHaveLength(1)
    await g.onGateway(GW_A, GW_B)
    expect(g.view().pending).toEqual([])
    expect(g.confirmedMap()).toEqual({ 自动: '公司' })
    expect(log.filter((l) => l.startsWith('pause'))).toHaveLength(1)
    expect(log.at(-1)).toBe('resume 自动 公司→公司')
  })

  it('同 IP 不同 MAC：视为没有映射的新网络', async () => {
    const g = gate()
    await g.refresh()
    await g.onGateway({ ip: '10.0.0.1', mac: '99:99:99:99:99:99' }, undefined)
    expect(g.view().pending[0]?.mapped).toBeUndefined()
  })

  it('上次确认的就是当前网络（重启 app）：直接生效，不弹确认框', async () => {
    const g1 = gate()
    await g1.refresh()
    await g1.onGateway(GW_A, undefined)
    await g1.confirm('自动', '公司')
    log = []
    const g2 = gate()
    await g2.refresh()
    expect(g2.confirmedMap()).toEqual({}) // 网关还没判定：未确认（会话不启动）
    await g2.onGateway(GW_A, undefined)
    expect(g2.confirmedMap()).toEqual({ 自动: '公司' })
    expect(log).toEqual(['resume 自动 公司→公司'])
    expect(g2.view().pending).toEqual([])
  })

  it('取消：清除确认、终止全部 agent 并退出；下次启动仍在这个网络时再次弹确认框，回到确认过的网络则自动切换', async () => {
    const g1 = gate()
    await g1.refresh()
    await g1.onGateway(GW_A, undefined)
    await g1.confirm('自动', '公司')
    await g1.onGateway(GW_B, GW_A)
    await g1.cancel()
    expect(quits).toBe(1)
    expect(g1.view().pending).toEqual([])
    const g2 = gate()
    await g2.refresh()
    await g2.onGateway(GW_B, undefined)
    expect(g2.confirmedMap()).toEqual({})
    expect(g2.view().pending.map((p) => p.smart)).toEqual(['自动'])
    await g2.onGateway(GW_A, GW_B)
    expect(g2.confirmedMap()).toEqual({ 自动: '公司' })
    expect(g2.view().pending).toEqual([])
  })

  it('多个智能 Profile 各弹一个确认框；不再被引用的撤掉确认框并解除等待', async () => {
    refs = new Set(['自动', '其他'])
    const g = gate()
    await g.refresh()
    await g.onGateway(GW_B, undefined)
    expect(g.view().pending.map((p) => p.smart)).toEqual(['自动', '其他'])
    refs = new Set(['自动'])
    await g.refresh()
    expect(g.view().pending.map((p) => p.smart)).toEqual(['自动'])
    expect(log).toContain('resume 其他 -→-')
  })

  it('确认框等待期间网络又变了：确认框换成新网络', async () => {
    const g = gate()
    await g.refresh()
    await g.onGateway(GW_B, undefined)
    await g.onGateway(GW_A, GW_B)
    expect(g.view().pending).toHaveLength(1)
    expect(g.view().pending[0]).toMatchObject({ gateway: GW_A, mapped: '公司' })
    expect(log.filter((l) => l.startsWith('pause'))).toHaveLength(1)
  })

  it('TK-334：localNetwork 状态——取到 MAC = granted；检测到网关却没有 MAC = unavailable（只按 IP 回退）；不相关平台 / 还没网关时缺省', async () => {
    const g = gate()
    expect(g.view().localNetwork).toBeUndefined() // 还没检测出网关
    source.gw = GW_A
    expect(g.view().localNetwork).toBe('granted')
    source.gw = { ip: '10.0.0.1', interface: 'en0' }
    expect(g.view().localNetwork).toBe('unavailable')
    relevant = false
    expect(g.view().localNetwork).toBeUndefined()
  })

  it('TK-344：取不到 MAC 时按 ARP 表是否被隐藏区分——表为空 = unavailable（提示授权）；表里有别的记录 = unresolved（不提示授权）', () => {
    const g = gate()
    relevant = true
    source.gw = { ip: '10.0.0.1', interface: 'en0' }
    hidden = true
    expect(g.view().localNetwork).toBe('unavailable')
    hidden = false
    expect(g.view().localNetwork).toBe('unresolved')
    source.gw = GW_A
    expect(g.view().localNetwork).toBe('granted')
  })
})

describe('网关检测日志（TK-344）', () => {
  it('maskMac 只留首尾各一段', () => {
    expect(maskMac('02:00:5e:20:00:59')).toBe('02:**:**:**:**:59')
    expect(maskMac(undefined)).toBe('无')
  })

  it('取不到 MAC：逐步记录 route / arp / 探测 / ping，并回报整张 ARP 表是否为空；日志里没有完整 MAC', async () => {
    const lines: string[] = []
    const run: RunCmd = async (file, args) => {
      if (file.endsWith('route')) return ROUTE
      if (file.endsWith('arp') && args[0] === '-an') return ''
      if (file.endsWith('arp')) return '192.168.50.1 (192.168.50.1) -- no entry'
      return '64 bytes from 192.168.50.1: icmp_seq=0'
    }
    let hidden: boolean | undefined
    await readDefaultGateway(run, async () => undefined, { log: (m) => lines.push(m), onDiag: (d) => (hidden = d.arpTableHidden) })
    expect(hidden).toBe(true)
    const text = lines.join('\n')
    expect(text).toContain('网关 192.168.50.1')
    expect(text).toContain('arp 第一次：没取到 MAC')
    expect(text).toContain('探测：已向网关发 UDP 包')
    expect(text).toContain('ping：收到应答')
    expect(text).toContain('整张 ARP 表为空')
  })

  it('ARP 表有别的记录：回报 arpTableHidden=false；取到 MAC 时日志脱敏', async () => {
    const run: RunCmd = async (file, args) => {
      if (file.endsWith('route')) return ROUTE
      if (file.endsWith('arp') && args[0] === '-an') return '? (192.168.50.9) at 11:22:33:44:55:66 on en0 ifscope [ethernet]\n'
      if (file.endsWith('arp')) return '192.168.50.1 (192.168.50.1) -- no entry'
      return ''
    }
    let hidden: boolean | undefined
    await readDefaultGateway(run, async () => undefined, { onDiag: (d) => (hidden = d.arpTableHidden) })
    expect(hidden).toBe(false)
    const lines: string[] = []
    await readDefaultGateway(async (f) => (f.endsWith('route') ? ROUTE : ARP), async () => undefined, { log: (m) => lines.push(m) })
    expect(lines.join('\n')).toContain('MAC 02:**:**:**:**:f9')
    expect(lines.join('\n')).not.toContain('02:00:5e:10:00:f9')
  })

  describe('TK-348：先从系统动态配置（scutil）读网关 MAC', () => {
    const GLOBAL = '<dictionary> {\n  PrimaryInterface : en0\n  PrimaryService : 7FAF713C-2F3F-4548-A927-D26ABC8564FC\n  Router : 192.168.50.1\n}\n'
    const svcIpv4 = (ip: string, mac: string): string =>
      `<dictionary> {\n  ARPResolvedHardwareAddress : ${mac}\n  ARPResolvedIPAddress : ${ip}\n  Router : ${ip}\n  NetworkSignature : IPv4.Router=${ip};IPv4.RouterHardwareAddress=${mac}\n}\n`
    const fakeScutil = (ipv4: string, global = GLOBAL) => {
      const inputs: string[] = []
      const fn: RunScutil = async (cmd) => {
        inputs.push(cmd)
        return cmd.includes('Global') ? global : ipv4
      }
      return { fn, inputs }
    }

    it('读到 IP 与默认网关一致的记录：直接用它（补零规范化），不再调 arp / 探测；日志脱敏', async () => {
      const calls: string[] = []
      const run: RunCmd = async (file, args) => {
        calls.push(`${file} ${args.join(' ')}`)
        return ROUTE
      }
      const s = fakeScutil(svcIpv4('192.168.50.1', '02:00:5e:10:00:9'))
      const lines: string[] = []
      const probe = vi.fn(async () => undefined)
      expect(await readDefaultGateway(run, probe, { scutil: s.fn, log: (m) => lines.push(m) })).toEqual({ ip: '192.168.50.1', interface: 'en0', mac: '02:00:5e:10:00:09' })
      expect(calls).toEqual(['/sbin/route -n get default'])
      expect(probe).not.toHaveBeenCalled()
      expect(s.inputs).toEqual(['show State:/Network/Global/IPv4\n', 'show State:/Network/Service/7FAF713C-2F3F-4548-A927-D26ABC8564FC/IPv4\n'])
      expect(lines.join('\n')).toContain('系统网络配置：MAC 02:**:**:**:**:09')
      expect(lines.join('\n')).not.toContain('02:00:5e')
    })

    it('记录的路由器不是默认网关 / 没有记录 / scutil 失败：回退到 arp', async () => {
      const run: RunCmd = async (file) => (file.endsWith('route') ? ROUTE : ARP)
      for (const scutil of [
        fakeScutil(svcIpv4('10.8.0.1', '11:22:33:44:55:66')).fn,
        fakeScutil('<dictionary> {\n  Router : 192.168.50.1\n}\n').fn,
        fakeScutil('', '<dictionary> {\n}\n').fn,
        (() => Promise.reject(new Error('boom'))) as RunScutil
      ]) {
        const lines: string[] = []
        expect((await readDefaultGateway(run, async () => undefined, { scutil, log: (m) => lines.push(m) }))?.mac).toBe('02:00:5e:10:00:f9')
        expect(lines.join('\n')).toContain('改用 arp')
      }
    })

    it('readRouterMacFromStore 拒绝不合法的服务 id', async () => {
      const s = fakeScutil(svcIpv4('192.168.50.1', '02:00:5e:10:00:f9'), '  PrimaryService : ../x\n')
      expect((await readRouterMacFromStore(s.fn, '192.168.50.1')).mac).toBeUndefined()
      expect(s.inputs).toHaveLength(1)
    })
  })

  it('createGatewayLog 追加写文件，超过上限轮转', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fs-gwlog-'))
    try {
      const write = createGatewayLog(join(dir, 'logs', 'gateway.log'), () => new Date('2026-12-01T00:00:00Z'))
      write('[网关] 一')
      write('[网关] 二')
      expect(await readFile(join(dir, 'logs', 'gateway.log'), 'utf8')).toBe('2026-12-01T00:00:00.000Z [网关] 一\n2026-12-01T00:00:00.000Z [网关] 二\n')
      write('x'.repeat(600 * 1024))
      write('[网关] 三')
      expect(await readFile(join(dir, 'logs', 'gateway.log.1'), 'utf8')).toContain('xxxx')
      expect(await readFile(join(dir, 'logs', 'gateway.log'), 'utf8')).toContain('[网关] 三')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
