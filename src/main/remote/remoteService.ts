import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../store/atomicFile'
import type { RemoteQuota } from '../../shared/quotaUsage'
import { normalizeRelayUrl, pairingUrl, REMOTE_ACKS_MAX, type RemoteAck, type RemoteCommand } from '../../shared/remote'
import type { RemoteDeviceView, RemotePairResult, RemoteStateView } from '../../shared/ipc/remote'
import { decryptMessage, encryptMessage, newPairingSecrets, sha256Hex } from './remoteCrypto'
import { parseCommand, ReplayGuard } from './commandGuard'
import { RelayClient, type FetchFn } from './relayClient'
import { buildRemoteSnapshot, type SnapshotProjectInput } from './remoteSnapshot'
import { UploadScheduler } from './uploadScheduler'

/** 拉指令失败后的退避：5 秒起翻倍，上限 60 秒。 */
const POLL_BACKOFF_MS = 5_000
const POLL_BACKOFF_MAX_MS = 60_000
/** 中继很快返回空（不支持长轮询的部署，如云函数短轮询）时，隔这么久再拉，避免空转。 */
export const SHORT_POLL_MS = 10_000
const FAST_RETURN_MS = 3_000

const CONFIG_FILE = 'remote.json'
const SECRET_FILE_KEY_ADMIN = 'RELAY_ADMIN_TOKEN'

type Timer = ReturnType<typeof setTimeout>

/** 远程密钥库的最小接口（SecretStore 的子集，单独的 remote-secrets.json）。 */
export interface RemoteSecretStore {
  available(): boolean
  getAll(): Record<string, string>
  set(entries: Record<string, string>): void
  delete(keys: readonly string[]): void
}

export interface RemoteDevice {
  channelId: string
  label: string
  createdAt: string
}

interface RemoteConfigFile {
  relayUrl?: string
  devices: RemoteDevice[]
}

export interface RemoteServiceDeps {
  dataDir: string
  secrets: RemoteSecretStore
  fetch: FetchFn
  /** 汇总各项目（快照的原料） */
  collect: () => Promise<SnapshotProjectInput[]>
  /** Claude 额度读数（TK-266，只有数字）；没有数字返回 undefined，快照省略 quota */
  quota?: () => RemoteQuota | undefined
  /** 执行一条已通过校验的指令，返回 ack 文案；失败抛错（错误信息进 ack） */
  execute: (cmd: RemoteCommand) => Promise<string>
  /** 在项目时间线记审计事件（项目不存在 / 未打开时忽略） */
  audit: (project: string, text: string) => Promise<void>
  /** 二维码 SVG（本地生成） */
  qrSvg: (text: string) => string
  appVersion: string
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => Timer
  clearTimer?: (t: Timer) => void
  log?: (msg: string) => void
  /** 状态变化（设置页刷新） */
  onState?: (state: RemoteStateView) => void
}

interface DeviceRuntime {
  device: RemoteDevice
  key: string
  deskToken: string
  scheduler: UploadScheduler
  seq: number
  abort: AbortController | undefined
  pollTimer: Timer | undefined
  pollFailures: number
  lastUploadAt?: string
  lastError?: string
  stopped: boolean
}

/** channelId → 密钥库键名（键名只允许字母数字下划线；用 channelId 的哈希前缀） */
function secretKeyOf(channelId: string): string {
  return `CH_${sha256Hex(channelId).slice(0, 24)}`
}

/** 指令的一行摘要（审计事件用；不含答复全文以外的敏感内容——都是用户自己在手机上输入的文字）。 */
export function describeCommand(c: RemoteCommand): string {
  switch (c.type) {
    case 'answer':
      return `回答 ${c.discussionId}${c.text ? `：${c.text.slice(0, 80)}` : ''}`
    case 'message':
      return `主入口消息：${c.text.slice(0, 80)}`
    case 'session':
      return `${{ pause: '暂停', resume: '恢复', restart: '重启' }[c.action]}会话 ${c.session}`
  }
}

/**
 * 手机远程的电脑端（D-48 / TK-267，mobile.md 第 4、5、7、10 节）：
 * - 配对 / 撤销：本地生成 channelId / K / token，中继只拿到 token 的 SHA-256，二维码在本地生成；
 * - 上传：每台已配对手机一份加密快照，按 {@link UploadScheduler} 的节奏；
 * - 指令：长轮询取回（中继不支持长轮询时退化为短轮询），解密 → 白名单 → 防重放 → 执行 → 审计 → ack。
 * 没有配对时不发任何请求。K / deskToken / 管理口令只在 remote-secrets.json（safeStorage 加密），不进 settings.json、日志或界面。
 */
export class RemoteService {
  private cfg: RemoteConfigFile = { devices: [] }
  private readonly devices = new Map<string, DeviceRuntime>()
  private acks: RemoteAck[] = []
  private readonly guard: ReplayGuard
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => Timer
  private readonly clearTimer: (t: Timer) => void
  private started = false

  constructor(private readonly deps: RemoteServiceDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t))
    this.guard = new ReplayGuard(this.now)
  }

  private log(msg: string): void {
    ;(this.deps.log ?? ((m: string) => console.log(m)))(`[手机远程] ${msg}`)
  }

  private get configPath(): string {
    return join(this.deps.dataDir, CONFIG_FILE)
  }

  private loadConfig(): void {
    try {
      const raw = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<RemoteConfigFile>
      const devices = Array.isArray(raw.devices)
        ? raw.devices.filter((d): d is RemoteDevice => !!d && typeof d.channelId === 'string' && typeof d.label === 'string' && typeof d.createdAt === 'string')
        : []
      this.cfg = { ...(typeof raw.relayUrl === 'string' ? { relayUrl: raw.relayUrl } : {}), devices }
    } catch {
      this.cfg = { devices: [] }
    }
  }

  private async saveConfig(): Promise<void> {
    await writeFileAtomic(this.configPath, `${JSON.stringify(this.cfg, null, 2)}\n`)
  }

  private client(): RelayClient {
    if (!this.cfg.relayUrl) throw new Error('请先填写中继地址')
    return new RelayClient(this.cfg.relayUrl, this.deps.fetch)
  }

  private secretsOf(channelId: string): { key: string; deskToken: string } | undefined {
    const raw = this.deps.secrets.getAll()[secretKeyOf(channelId)]
    if (!raw) return undefined
    try {
      const v = JSON.parse(raw) as { key?: unknown; deskToken?: unknown }
      return typeof v.key === 'string' && typeof v.deskToken === 'string' ? { key: v.key, deskToken: v.deskToken } : undefined
    } catch {
      return undefined
    }
  }

  /** app 启动：读配置，为每台已配对手机开始上传与拉指令。 */
  start(): void {
    if (this.started) return
    this.started = true
    this.loadConfig()
    this.syncDevices()
  }

  dispose(): void {
    this.started = false
    for (const rt of this.devices.values()) this.stopDevice(rt)
    this.devices.clear()
  }

  /** 有项目状态变化：所有设备合批上传。 */
  markDirty(): void {
    for (const rt of this.devices.values()) rt.scheduler.markDirty()
  }

  state(): RemoteStateView {
    const devices: RemoteDeviceView[] = this.cfg.devices.map((d) => {
      const rt = this.devices.get(d.channelId)
      return {
        id: d.channelId.slice(0, 8),
        label: d.label,
        createdAt: d.createdAt,
        ...(rt?.lastUploadAt ? { lastUploadAt: rt.lastUploadAt } : {}),
        ...(rt?.lastError ? { lastError: rt.lastError } : {}),
        ...(rt ? {} : { lastError: '本机缺少该手机的密钥（可能来自别的机器），请撤销后重新配对' })
      }
    })
    const all = this.deps.secrets.available() ? this.deps.secrets.getAll() : {}
    return {
      ...(this.cfg.relayUrl ? { relayUrl: this.cfg.relayUrl } : {}),
      adminTokenSet: Boolean(all[SECRET_FILE_KEY_ADMIN]),
      secretsAvailable: this.deps.secrets.available(),
      devices,
      acks: this.acks.slice(-5)
    }
  }

  private emitState(): void {
    this.deps.onState?.(this.state())
  }

  async setRelayUrl(raw: string): Promise<RemoteStateView> {
    const url = raw.trim() === '' ? undefined : normalizeRelayUrl(raw)
    if (url !== this.cfg.relayUrl && this.cfg.devices.length > 0) throw new Error('已有配对的手机：更换中继前请先撤销全部配对')
    this.cfg = { ...this.cfg, ...(url ? { relayUrl: url } : {}) }
    if (!url) delete this.cfg.relayUrl
    await this.saveConfig()
    this.emitState()
    return this.state()
  }

  setAdminToken(token: string): RemoteStateView {
    const t = token.trim()
    if (t === '') this.deps.secrets.delete([SECRET_FILE_KEY_ADMIN])
    else this.deps.secrets.set({ [SECRET_FILE_KEY_ADMIN]: t })
    this.emitState()
    return this.state()
  }

  /** 配对新手机：登记通道 → 保存密钥 → 返回二维码（SVG）。二维码内容只出现在 SVG 里，不以文字返回。 */
  async pair(label: string): Promise<RemotePairResult> {
    if (!this.deps.secrets.available()) throw new Error('系统钥匙串不可用，无法保存手机远程的密钥')
    const name = label.trim().slice(0, 40) || `手机 ${this.cfg.devices.length + 1}`
    const admin = this.deps.secrets.getAll()[SECRET_FILE_KEY_ADMIN]
    if (!admin) throw new Error('请先填写中继的管理口令')
    const client = this.client()
    const s = newPairingSecrets()
    await client.createChannel(admin, s.channelId, sha256Hex(s.deskToken), sha256Hex(s.phoneToken))
    this.deps.secrets.set({ [secretKeyOf(s.channelId)]: JSON.stringify({ key: s.key, deskToken: s.deskToken }) })
    const device: RemoteDevice = { channelId: s.channelId, label: name, createdAt: new Date(this.now()).toISOString() }
    this.cfg = { ...this.cfg, devices: [...this.cfg.devices, device] }
    await this.saveConfig()
    this.syncDevices()
    this.log(`已配对新手机「${name}」`)
    this.emitState()
    const relayUrl = this.cfg.relayUrl as string
    return { id: s.channelId.slice(0, 8), label: name, qrSvg: this.deps.qrSvg(pairingUrl(relayUrl, s.channelId, s.key, s.phoneToken)) }
  }

  /** 撤销配对：中继删除通道（失败也继续），本地删除密钥与设备记录。返回中继侧是否成功。 */
  async revoke(id: string): Promise<{ relayOk: boolean; message: string }> {
    const device = this.cfg.devices.find((d) => d.channelId.slice(0, 8) === id || d.channelId === id)
    if (!device) throw new Error('没有这台手机的配对记录')
    const rt = this.devices.get(device.channelId)
    const sec = this.secretsOf(device.channelId)
    let relayOk = true
    let message = '已撤销配对'
    if (sec && this.cfg.relayUrl) {
      try {
        await this.client().deleteChannel(device.channelId, sec.deskToken)
      } catch (e) {
        relayOk = false
        message = `本地密钥已删除；中继侧删除失败（${e instanceof Error ? e.message : String(e)}），该手机已无法解密新数据`
      }
    }
    if (rt) this.stopDevice(rt)
    this.devices.delete(device.channelId)
    this.deps.secrets.delete([secretKeyOf(device.channelId)])
    this.cfg = { ...this.cfg, devices: this.cfg.devices.filter((d) => d !== device) }
    await this.saveConfig()
    this.log(`已撤销手机「${device.label}」的配对${relayOk ? '' : '（中继侧删除失败）'}`)
    this.emitState()
    return { relayOk, message }
  }

  /** 中继提供的手机网页（/m/）的 SHA-256，供与发布版本手动核对。 */
  async pageHash(): Promise<string> {
    const html = await this.client().fetchPage('/m/')
    return sha256Hex(html)
  }

  /** 让运行中的设备与配置一致：新配对的启动，撤销的停止。 */
  private syncDevices(): void {
    if (!this.started) return
    for (const d of this.cfg.devices) {
      if (this.devices.has(d.channelId)) continue
      const sec = this.secretsOf(d.channelId)
      if (!sec) continue
      const rt: DeviceRuntime = {
        device: d,
        key: sec.key,
        deskToken: sec.deskToken,
        seq: 0,
        abort: undefined,
        pollTimer: undefined,
        pollFailures: 0,
        stopped: false,
        scheduler: new UploadScheduler({ upload: () => this.upload(rt), now: this.now, setTimer: this.setTimer, clearTimer: this.clearTimer })
      }
      this.devices.set(d.channelId, rt)
      rt.scheduler.start()
      this.schedulePoll(rt, 0)
    }
  }

  private stopDevice(rt: DeviceRuntime): void {
    rt.stopped = true
    rt.scheduler.stop()
    rt.abort?.abort()
    if (rt.pollTimer) this.clearTimer(rt.pollTimer)
    rt.pollTimer = undefined
  }

  private nextSeq(rt: DeviceRuntime): number {
    rt.seq = Math.max(rt.seq + 1, this.now())
    return rt.seq
  }

  private async upload(rt: DeviceRuntime): Promise<void> {
    if (rt.stopped) return
    try {
      const snapshot = buildRemoteSnapshot({ projects: await this.deps.collect(), acks: this.acks, appVersion: this.deps.appVersion, now: this.now(), quota: this.deps.quota?.() })
      const msg = encryptMessage(rt.key, rt.device.channelId, 'snapshot', this.nextSeq(rt), JSON.stringify(snapshot))
      await this.client().putSnapshot(rt.device.channelId, rt.deskToken, msg)
      rt.lastUploadAt = new Date(this.now()).toISOString()
      if (rt.lastError) {
        rt.lastError = undefined
        this.emitState()
      }
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e)
      if (rt.lastError !== m) {
        rt.lastError = m
        this.log(`上传快照失败（${rt.device.label}）：${m}`)
        this.emitState()
      }
      throw e
    }
  }

  private schedulePoll(rt: DeviceRuntime, ms: number): void {
    if (rt.stopped) return
    if (rt.pollTimer) this.clearTimer(rt.pollTimer)
    rt.pollTimer = this.setTimer(() => {
      rt.pollTimer = undefined
      void this.poll(rt)
    }, ms)
  }

  private async poll(rt: DeviceRuntime): Promise<void> {
    if (rt.stopped) return
    const started = this.now()
    rt.abort = new AbortController()
    let next: number
    try {
      const msgs = await this.client().pollCommands(rt.device.channelId, rt.deskToken, rt.abort.signal)
      rt.pollFailures = 0
      for (const m of msgs) await this.handle(rt, m)
      // 很快返回且没有指令：中继不支持长轮询（或刚被唤醒），隔一会儿再拉
      next = msgs.length === 0 && this.now() - started < FAST_RETURN_MS ? SHORT_POLL_MS : 0
    } catch (e) {
      if (rt.stopped) return
      rt.pollFailures++
      next = Math.min(POLL_BACKOFF_MS * 2 ** (rt.pollFailures - 1), POLL_BACKOFF_MAX_MS)
      if (rt.pollFailures === 1 || rt.pollFailures % 10 === 0) this.log(`拉取指令失败（${rt.device.label}，第 ${rt.pollFailures} 次）：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      rt.abort = undefined
    }
    this.schedulePoll(rt, next)
  }

  private pushAck(ack: RemoteAck): void {
    this.acks = [...this.acks, ack].slice(-REMOTE_ACKS_MAX)
    this.markDirty()
    this.emitState()
  }

  /** 处理一条指令：解密（AAD 校验）→ 白名单 → 防重放 → 执行 → 审计 → ack。 */
  private async handle(rt: DeviceRuntime, wire: Parameters<typeof decryptMessage>[3]): Promise<void> {
    let raw: unknown
    try {
      raw = JSON.parse(decryptMessage(rt.key, rt.device.channelId, 'command', wire))
    } catch (e) {
      // 解密失败：可能是伪造或旧密钥的消息；没有可信的 id，不回 ack，只记日志
      this.log(`丢弃一条无法解密的指令（${rt.device.label}）：${e instanceof Error ? e.message : String(e)}`)
      return
    }
    const rawId = raw && typeof raw === 'object' && 'id' in raw && typeof raw.id === 'string' ? raw.id.slice(0, 64) : 'unknown'
    const at = (): string => new Date(this.now()).toISOString()
    let cmd: RemoteCommand
    try {
      cmd = parseCommand(raw)
    } catch (e) {
      this.pushAck({ cmdId: rawId, ok: false, message: `拒绝：${e instanceof Error ? e.message : String(e)}`, at: at() })
      return
    }
    const rejected = this.guard.admit(cmd.id, cmd.ts)
    if (rejected) {
      // 重复的指令不再审计（第一次已记过）；过期等原因记一次
      if (rejected !== '重复的指令') await this.deps.audit(cmd.project, `来自手机（${rt.device.label}）：${describeCommand(cmd)} —— 已拒绝：${rejected}`).catch(() => undefined)
      this.pushAck({ cmdId: cmd.id, ok: false, message: `拒绝：${rejected}`, at: at() })
      return
    }
    let ok = true
    let message: string
    try {
      message = await this.deps.execute(cmd)
    } catch (e) {
      ok = false
      message = e instanceof Error ? e.message : String(e)
    }
    await this.deps.audit(cmd.project, `来自手机（${rt.device.label}）：${describeCommand(cmd)} —— ${ok ? '已执行' : '失败'}：${message}`).catch((e: unknown) => {
      this.log(`记审计事件失败：${e instanceof Error ? e.message : String(e)}`)
    })
    this.pushAck({ cmdId: cmd.id, ok, message, at: at() })
  }
}
