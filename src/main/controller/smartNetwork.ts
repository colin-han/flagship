import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { IPC_PUSH, type NetworkStateView } from '../../shared/ipc'
import { effectiveProfileName, resolveSessionRuntime, smartProfileOf, type ModelDefaults } from '../../shared/modelProfiles'
import { formatLimit } from '../../shared/contextLimit'

/** 解析结果里的 context 上限的时间线写法：0 / undefined = 不限，其余紧凑 token 数。 */
const limitText = (v: number | undefined): string => (v === undefined || v <= 0 ? '不限' : formatLimit(v))
import type { GatewayInfo, GatewayRule } from '../../shared/smartProfiles'
import { GatewayWatcher, probeGateway, readDefaultGateway, readGatewayFile, runCmd, runScutil } from '../network/gateway'
import { SmartProfileGate } from '../network/smartGate'
import { resolveProfile } from '../session/modelProvider'
import { APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'

/** SmartNetworkService 依赖的 AppController 成员。 */
export type SmartNetworkHost = Pick<AppController, 'contexts' | 'deps' | 'store' | 'updateSettings'>

const providerExists = (name: string): boolean => {
  try {
    return resolveProfile(name) !== undefined
  } catch {
    return false
  }
}

const GATEWAY_LOG_MAX_BYTES = 512 * 1024

/** 网关检测的持久日志（TK-344）：追加写 `<数据目录>/logs/gateway.log`，超过 512KB 轮转成 `.1`；写失败不影响检测。 */
export function createGatewayLog(file: string, now: () => Date = () => new Date()): (msg: string) => void {
  return (msg) => {
    try {
      mkdirSync(dirname(file), { recursive: true })
      try {
        if (statSync(file).size > GATEWAY_LOG_MAX_BYTES) renameSync(file, `${file}.1`)
      } catch {
        // 文件还不存在
      }
      appendFileSync(file, `${now().toISOString()} ${msg}\n`)
    } catch {
      // 日志写不了就算了
    }
  }
}

/**
 * 智能 Profile 的网络检测与确认（TK-333）：GatewayWatcher（检测）+ SmartProfileGate（确认状态与流程），
 * 这里实现它们对项目 / 会话 / 设置 / 窗口的操作。
 */
export class SmartNetworkService {
  readonly watcher: GatewayWatcher
  readonly gate: SmartProfileGate
  /** 最近一次取不到网关 MAC 时，整张 ARP 表是否对本 app 隐藏（true = 本地网络权限；undefined = 还没判断 / 取到过 MAC） */
  private arpTableHidden: boolean | undefined

  constructor(private readonly h: SmartNetworkHost) {
    const g = h.deps.gateway ?? {}
    const file = process.env['FLAGSHIP_GATEWAY_FILE']
    const fileLog = createGatewayLog(join(h.deps.paths.dataDir, 'logs', 'gateway.log'))
    const log = (m: string): void => {
      console.log(m)
      fileLog(m)
    }
    const read =
      g.read ??
      (file
        ? () => readGatewayFile(file)
        : () =>
            readDefaultGateway(runCmd, probeGateway, {
              log: (m) => log(`[网关] ${m}`),
              ...(process.platform === 'darwin' ? { scutil: runScutil } : {}),
              onDiag: (d) => {
                this.arpTableHidden = d.arpTableHidden
              }
            }))
    this.watcher = new GatewayWatcher({
      read,
      onChange: (gw, prev) => void this.gate.onGateway(gw, prev),
      setTimer: g.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimer: g.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)),
      log,
      ...(g.pollMs !== undefined ? { pollMs: g.pollMs } : {}),
      ...(g.confirmDelayMs !== undefined ? { confirmDelayMs: g.confirmDelayMs } : {}),
      allowFastPoll: g.allowFastPoll === true
    })
    this.gate = new SmartProfileGate(h.deps.paths.dataDir, {
      smartProfiles: () => this.h.deps.settings.smartProfiles ?? {},
      staticExists: (n) => this.h.deps.settings.modelProfiles?.[n] !== undefined,
      referencedSmart: () => this.referencedSmart(),
      pause: (smart, reason) => this.pause(smart, reason),
      resume: (smart, prev, next) => this.resume(smart, prev, next),
      saveRules: (smart, rules) => this.saveRules(smart, rules),
      timeline: (smart, text) => this.timeline(smart, text),
      broadcast: (state) => this.h.deps.host.broadcast(IPC_PUSH.networkState, state),
      localNetworkRelevant: () => process.platform === 'darwin' || process.env['FLAGSHIP_GATEWAY_FILE'] !== undefined,
      arpTableHidden: () => this.arpTableHidden,
      ensureVisible: () => {
        // 没有可见窗口（项目都在后台运行）时打开总览窗口，确认框在那里弹出
        if (this.h.deps.host.anyVisible && !this.h.deps.host.anyVisible()) this.h.deps.host.openOverviewWindow?.()
      },
      quitStopAll: () => this.h.deps.quitStopAll?.(),
      now: () => Date.now(),
      log
    }, this.watcher)
  }

  /** 解析链用的默认值（含智能 Profile 与当前已确认的选择）。 */
  defaults(confirmed?: Readonly<Record<string, string>>): ModelDefaults {
    const s = this.h.deps.settings
    return { profile: s.defaultModelProfile, provider: s.defaultModelProvider, smart: { profiles: s.smartProfiles ?? {}, confirmed: confirmed ?? this.gate.confirmedMap() } }
  }

  /** 启动检测（app 启动后调用一次）；引用 / 定义变化后再调 refresh。 */
  start(): void {
    void this.refresh()
  }

  refresh(): Promise<void> {
    return this.gate.refresh().catch((e: unknown) => console.error('[智能 Profile] 刷新失败：', errMsg(e)))
  }

  /** 系统从睡眠唤醒 / 网络在线状态变化：立即检测一次。 */
  trigger(reason: string): void {
    void this.watcher.trigger(reason)
  }

  dispose(): void {
    this.watcher.stop()
  }

  view(): NetworkStateView {
    return this.gate.view()
  }

  /** 打开系统设置的「本地网络」隐私页（TK-334）。 */
  openLocalNetworkSettings(): void {
    this.h.deps.host.openLocalNetworkSettings?.()
  }

  /** 被项目引用（含经 @default）的智能 Profile：遍历磁盘上的全部项目。 */
  private async referencedSmart(): Promise<Set<string>> {
    const smart = this.h.deps.settings.smartProfiles ?? {}
    const out = new Set<string>()
    if (Object.keys(smart).length === 0) return out
    const defaults = this.defaults()
    for (const p of await this.h.store.list()) {
      const name = effectiveProfileName(p.modelProfile, defaults)
      if (name !== undefined && smart[name] !== undefined) out.add(name)
    }
    return out
  }

  /** 已启动（含后台运行）且实际使用该智能 Profile 的项目。 */
  private usingCtxs(smart: string): ProjectContext[] {
    const defaults = this.defaults()
    return [...this.h.contexts.values()].filter((ctx) => ctx.activated && smartProfileOf(ctx.cfg.modelProfile, defaults) === smart)
  }

  private async pause(smart: string, reason: string): Promise<string[]> {
    const paused: string[] = []
    for (const ctx of this.usingCtxs(smart)) {
      for (const s of ctx.cfg.sessions) {
        if (!s.profileSlot) continue // 写死模型的会话不受智能 Profile 影响
        const name = ctx.sessionNames[s.role] ?? s.role
        try {
          if (await ctx.sessions.holdForNetwork(s.role, smart, reason)) paused.push(`${ctx.cfg.slug}/${name}`)
        } catch (e) {
          console.error(`[智能 Profile] 暂停 ${ctx.cfg.slug}/${name} 失败：`, errMsg(e))
        }
      }
    }
    return paused
  }

  /** 解除等待：静态 Profile 变了且有效模型 / provider 变了的会话先标记新会话（TK-218 规则，名下有进行中任务的仍 --resume），再拉起。 */
  private async resume(smart: string, prev: string | undefined, next: string | undefined): Promise<void> {
    const opts = (confirmed: string) => ({
      profiles: this.h.deps.settings.modelProfiles,
      modelProviderExists: providerExists,
      defaultModel: this.h.deps.settings.defaultModel ?? 'sonnet',
      defaults: this.defaults({ ...this.gate.confirmedMap(), [smart]: confirmed })
    })
    for (const ctx of [...this.h.contexts.values()].filter((c) => c.activated)) {
      for (const rt of ctx.sessions.list()) {
        if (rt.networkHold !== smart) continue
        const cfg = ctx.cfg.sessions.find((s) => s.role === rt.role)
        if (cfg?.profileSlot && prev !== undefined && next !== undefined && prev !== next) {
          const a = resolveSessionRuntime(cfg, { ...opts(prev), projectProfile: ctx.cfg.modelProfile })
          const b = resolveSessionRuntime(cfg, { ...opts(next), projectProfile: ctx.cfg.modelProfile })
          if (a.model !== b.model || a.modelProvider !== b.modelProvider || a.contextLimit !== b.contextLimit) {
            await ctx.sessions.markFreshOnNextStart(rt.role)
            await ctx.events
              .append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text: `${rt.name} 网络切换后改用静态 Profile ${next}：模型 ${a.model} → ${b.model}${a.modelProvider !== b.modelProvider ? `，Model Provider ${a.modelProvider} → ${b.modelProvider}` : ''}${a.contextLimit !== b.contextLimit ? `，context 上限 ${limitText(a.contextLimit)} → ${limitText(b.contextLimit)}` : ''}` })
              .catch((e: unknown) => console.error('[智能 Profile] 写入事件失败：', errMsg(e)))
          }
        }
        await ctx.sessions.releaseNetworkHold(rt.role).catch((e: unknown) => console.error(`[智能 Profile] 恢复 ${rt.name} 失败：`, errMsg(e)))
      }
    }
  }

  private async saveRules(smart: string, rules: GatewayRule[]): Promise<void> {
    const cur = this.h.deps.settings.smartProfiles ?? {}
    const def = cur[smart]
    if (!def) throw new Error(`智能 Profile ${smart} 不存在`)
    await this.h.updateSettings({ smartProfiles: { ...cur, [smart]: { ...def, gateways: rules } } })
  }

  private async timeline(smart: string, text: string): Promise<void> {
    for (const ctx of this.usingCtxs(smart)) {
      await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text }).catch((e: unknown) => console.error('[智能 Profile] 写入事件失败：', errMsg(e)))
    }
  }

  /** 当前网关（设置页卡片展示用）。 */
  get gateway(): GatewayInfo | undefined {
    return this.watcher.gateway
  }
}
