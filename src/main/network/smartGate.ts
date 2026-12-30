import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { findGatewayRule, gatewayText, sameGateway, upsertGatewayRule, type GatewayId, type GatewayInfo, type GatewayRule, type SmartConfirmation, type SmartProfiles } from '../../shared/smartProfiles'
import type { NetworkPrompt, NetworkStateView } from '../../shared/ipc/network'
import { writeFileAtomic } from '../store/atomicFile'

/**
 * 智能 Profile 的网络确认（TK-333，docs/requirements/model-profiles.md「智能 Profile」）：
 * - 网络（默认网关）判定后，逐个检查被项目引用的智能 Profile：上次确认的就是这个网络 → 直接生效；
 *   IP 和 MAC 都与以前确认过的映射相同 → 自动切换（D-148）；否则暂停使用它的会话并弹确认框；
 * - 确认：保存映射（网关 → 静态 Profile）与「当前已确认」状态，恢复暂停的会话；
 * - 取消：清除这些智能 Profile 的确认状态（下次启动重新确认），终止全部 agent 并退出 app。
 * 「当前已确认」持久化在数据目录 smart-profiles-state.json。会话的暂停 / 恢复、映射保存、时间线由宿主实现（便于测试注入）。
 */

export interface SmartGateHost {
  smartProfiles: () => SmartProfiles
  staticExists: (name: string) => boolean
  /** 被项目引用（含经 @default）的智能 Profile */
  referencedSmart: () => Promise<Set<string>>
  /** 暂停使用该智能 Profile 的全部会话（跨所有已启动 / 后台运行的项目）；返回被暂停的会话（`项目/会话名`） */
  pause: (smart: string, reason: string) => Promise<string[]>
  /** 解除等待并恢复会话；prev / next 是网络变化前后的静态 Profile（不同时按配置变化规则处理） */
  resume: (smart: string, prev: string | undefined, next: string | undefined) => Promise<void>
  /** 保存智能 Profile 的映射表 */
  saveRules: (smart: string, rules: GatewayRule[]) => Promise<void>
  /** 写时间线（使用该智能 Profile 的已启动项目） */
  timeline: (smart: string, text: string) => Promise<void>
  broadcast: (state: NetworkStateView) => void
  /** 网关 MAC 的可读性与系统「本地网络」权限有关（macOS）；缺省视为不相关（view 不带 localNetwork） */
  localNetworkRelevant?: () => boolean
  /** 取不到 MAC 时，整张 ARP 表是否被系统隐藏（true = 本地网络权限；false = 表里有别的记录、只是没有网关；undefined = 未知） */
  arpTableHidden?: () => boolean | undefined
  /** 有确认框要弹时确保有窗口可见 */
  ensureVisible: () => void
  /** 终止全部 agent 并退出 app */
  quitStopAll: () => void
  now: () => number
  log: (msg: string) => void
}

/** 网关来源：GatewayWatcher 的子集（测试可注入）。 */
export interface GatewaySource {
  readonly gateway: GatewayInfo | undefined
  readonly isRunning: boolean
  start: () => void
  stop: () => void
}

interface StateFile {
  version: 1
  confirmations: Record<string, SmartConfirmation>
  /** 确认过的全部「IP + MAC → 静态 Profile」（D-148）：再遇到时自动切换；没有 MAC 的不记。旧文件没有这个字段 */
  known?: Record<string, GatewayRule[]>
}

export const SMART_STATE_FILE = 'smart-profiles-state.json'

export class SmartProfileGate {
  /** 持久化的确认记录（智能 Profile → 最近一次确认的网络与静态 Profile） */
  private confirmations: Record<string, SmartConfirmation> = {}
  private known: Record<string, GatewayRule[]> = {}
  /** 当前网络下已生效的选择（解析链用） */
  private confirmed: Record<string, string> = {}
  private pending: NetworkPrompt[] = []
  private chain: Promise<unknown> = Promise.resolve()
  private loaded = false

  constructor(
    private readonly dataDir: string,
    private readonly host: SmartGateHost,
    private readonly source: GatewaySource
  ) {}

  private get file(): string {
    return join(this.dataDir, SMART_STATE_FILE)
  }

  /** 串行执行（网络变化、确认、取消、引用变化不交错）。 */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn)
    this.chain = next.catch((e: unknown) => this.host.log(`[智能 Profile] 处理失败：${e instanceof Error ? e.message : String(e)}`))
    return next
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<StateFile>
      if (raw && typeof raw.confirmations === 'object' && raw.confirmations !== null) this.confirmations = raw.confirmations
      if (raw && typeof raw.known === 'object' && raw.known !== null) this.known = raw.known
      // 旧文件只记了最近一次确认：把它也算作确认过
      for (const [s, c] of Object.entries(this.confirmations)) this.remember(s, c.gateway, c.staticProfile)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.host.log(`[智能 Profile] 读取 ${SMART_STATE_FILE} 失败，按未确认处理：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  private async persist(): Promise<void> {
    const data: StateFile = { version: 1, confirmations: this.confirmations, known: this.known }
    await writeFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`)
  }

  private remember(smart: string, gw: GatewayId, profile: string): void {
    if (gw.mac !== undefined) this.known[smart] = upsertGatewayRule(this.known[smart] ?? [], gw, profile)
  }

  /** 以前确认过这个网络（IP 和 MAC 都相同）使用这个静态 Profile */
  private isKnown(smart: string, gw: GatewayId, profile: string): boolean {
    return gw.mac !== undefined && (this.known[smart] ?? []).some((r) => r.ip === gw.ip && r.mac === gw.mac && r.profile === profile)
  }

  /** 选定静态 Profile：记下确认状态，恢复会话。 */
  private async apply(smart: string, gw: GatewayInfo, profile: string, prev: string | undefined, text: string): Promise<void> {
    this.confirmations[smart] = { gateway: { ip: gw.ip, ...(gw.mac ? { mac: gw.mac } : {}) }, staticProfile: profile, confirmedAt: new Date(this.host.now()).toISOString() }
    this.remember(smart, gw, profile)
    await this.persist()
    this.confirmed[smart] = profile
    this.pending = this.pending.filter((x) => x.smart !== smart)
    await this.host.timeline(smart, `${text}${prev && prev !== profile ? `，之前是 ${prev}` : ''}；会话继续运行`)
    await this.host.resume(smart, prev, profile)
  }

  /** 解析链用：智能 Profile → 当前网络已确认的静态 Profile。 */
  confirmedMap(): Readonly<Record<string, string>> {
    return this.confirmed
  }

  view(): NetworkStateView {
    const confirmed = Object.fromEntries(Object.keys(this.confirmed).flatMap((s) => (this.confirmations[s] ? [[s, this.confirmations[s]]] : []))) as Record<string, SmartConfirmation>
    const gw = this.source.gateway
    const localNetwork =
      gw && this.host.localNetworkRelevant?.()
        ? { localNetwork: gw.mac ? ('granted' as const) : this.host.arpTableHidden?.() === false ? ('unresolved' as const) : ('unavailable' as const) }
        : {}
    return { ...(gw ? { gateway: gw } : {}), watching: this.source.isRunning, confirmed, pending: this.pending.map((p) => ({ ...p })), ...localNetwork }
  }

  private publish(): void {
    this.host.broadcast(this.view())
    if (this.pending.length > 0) this.host.ensureVisible()
  }

  /**
   * 引用或定义变化（启动、设置保存、项目引用变化、项目启动）后调用：有被引用的智能 Profile 才检测网络；
   * 网络已判定时，对新引用的智能 Profile 立即判断；不再被引用的撤掉确认框并解除会话等待。
   */
  refresh(): Promise<void> {
    return this.serial(async () => {
      await this.load()
      const refs = await this.host.referencedSmart()
      for (const p of [...this.pending]) {
        if (refs.has(p.smart) && this.host.smartProfiles()[p.smart] !== undefined) continue
        this.pending = this.pending.filter((x) => x.smart !== p.smart)
        await this.host.resume(p.smart, undefined, undefined)
      }
      for (const s of Object.keys(this.confirmed)) if (!refs.has(s)) delete this.confirmed[s]
      if (refs.size === 0) {
        this.source.stop()
        this.publish()
        return
      }
      if (!this.source.isRunning) this.source.start()
      const gw = this.source.gateway
      if (gw) await this.evaluate(gw, [...refs].filter((s) => this.confirmed[s] === undefined && !this.pending.some((p) => p.smart === s)), '项目开始使用智能 Profile')
      this.publish()
    })
  }

  /** 网络变化（已防抖）：所有被引用的智能 Profile 重新判断。 */
  onGateway(gw: GatewayInfo, prev: GatewayInfo | undefined): Promise<void> {
    return this.serial(async () => {
      await this.load()
      const refs = [...(await this.host.referencedSmart())]
      await this.evaluate(gw, refs, prev ? `网络变化：${gatewayText(prev)} → ${gatewayText(gw)}` : `识别到当前网络 ${gatewayText(gw)}`)
      this.publish()
    })
  }

  private async evaluate(gw: GatewayInfo, smarts: readonly string[], reason: string): Promise<void> {
    for (const s of smarts) {
      const def = this.host.smartProfiles()[s]
      if (!def) continue
      const conf = this.confirmations[s]
      const pendingIdx = this.pending.findIndex((p) => p.smart === s)
      const rule = findGatewayRule(def.gateways, gw)
      const mapped = rule && this.host.staticExists(rule.profile) ? rule.profile : undefined
      const auto = mapped !== undefined && this.isKnown(s, gw, mapped)
      if (pendingIdx >= 0 && !auto) {
        // 还在等确认时网络又变了：确认框换成新网络
        const p = this.pending[pendingIdx] as NetworkPrompt
        this.pending[pendingIdx] = { smart: s, gateway: gw, paused: p.paused, ...(p.previous ? { previous: p.previous } : {}), ...(mapped ? { mapped } : {}) }
        continue
      }
      if (pendingIdx < 0 && conf && sameGateway(conf.gateway, gw) && this.host.staticExists(conf.staticProfile)) {
        // 上次确认的就是这个网络：直接生效（启动时被挡下的会话随之拉起）
        if (this.confirmed[s] !== conf.staticProfile) {
          this.confirmed[s] = conf.staticProfile
          await this.host.resume(s, conf.staticProfile, conf.staticProfile)
        }
        continue
      }
      if (auto) {
        const prev = conf?.staticProfile ?? this.pending[pendingIdx]?.previous
        // 静态 Profile 没变时会话不用停；等待确认时会话已经停下
        if (this.confirmed[s] !== mapped && pendingIdx < 0) {
          delete this.confirmed[s]
          await this.host.pause(s, `${reason}，智能 Profile ${s} 自动切换到静态 Profile ${mapped}`)
        }
        await this.apply(s, gw, mapped, prev, `${reason}：以前确认过这个网络，智能 Profile ${s} 自动使用静态 Profile ${mapped}`)
        continue
      }
      const previous = this.confirmed[s] ?? conf?.staticProfile
      delete this.confirmed[s]
      const paused = await this.host.pause(s, `${reason}，等待确认智能 Profile ${s} 使用哪个静态 Profile`)
      await this.host.timeline(s, `${reason}：智能 Profile ${s} 暂停了 ${paused.length} 个会话${paused.length > 0 ? `（${paused.join('、')}）` : ''}，等待确认${mapped ? `（已有映射：${mapped}）` : '（当前网络还没有映射）'}`)
      this.pending.push({ smart: s, gateway: gw, ...(mapped ? { mapped } : {}), ...(previous ? { previous } : {}), paused })
    }
  }

  /** 用户确认：使用 staticProfile 继续（没有映射或改选时保存映射）。 */
  confirm(smart: string, staticProfile: string): Promise<NetworkStateView> {
    return this.serial(async () => {
      const p = this.pending.find((x) => x.smart === smart)
      if (!p) throw new Error(`智能 Profile ${smart} 当前没有待确认的网络`)
      if (!this.host.staticExists(staticProfile)) throw new Error(`静态 Profile ${staticProfile} 不存在`)
      const def = this.host.smartProfiles()[smart]
      if (!def) throw new Error(`智能 Profile ${smart} 不存在`)
      const rule = findGatewayRule(def.gateways, p.gateway)
      const saveRule = !rule || rule.profile !== staticProfile || (rule.mac === undefined && p.gateway.mac !== undefined)
      if (saveRule) await this.host.saveRules(smart, upsertGatewayRule(def.gateways, p.gateway, staticProfile))
      const prev = this.confirmations[smart]?.staticProfile ?? p.previous
      await this.apply(smart, p.gateway, staticProfile, prev, `已确认网络 ${gatewayText(p.gateway)}：智能 Profile ${smart} 使用静态 Profile ${staticProfile}${saveRule ? '（已保存映射）' : ''}`)
      this.publish()
      return this.view()
    })
  }

  /** 用户取消：清除待确认的智能 Profile 的确认状态（下次启动重新确认），终止全部 agent 并退出 app。 */
  cancel(): Promise<void> {
    return this.serial(async () => {
      const smarts = this.pending.map((p) => p.smart)
      for (const s of smarts) {
        delete this.confirmations[s]
        await this.host.timeline(s, `用户取消了智能 Profile ${s} 的网络确认：终止全部 agent 并退出 app，下次启动时重新确认`)
      }
      await this.persist()
      this.pending = []
      this.publish()
      this.host.quitStopAll()
    })
  }
}
