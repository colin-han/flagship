import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { usesGlmModels, withGlmContextWindows } from '../../shared/glmProfile'
import { IPC_PUSH, type ConnectionResult, type CoserProfileInfo, type SettingsView } from '../../shared/ipc'
import type { SettingsPatch } from '../../shared/types'
import { configureProfiles, customProfiles, parseEnvLocal, profileNames, resolveProfile, validateCustomProfile, BUILTIN_PROFILES } from '../session/envProfile'
import { listCoserProfiles, readCoserProfile } from '../session/coserImport'
import { testConnection } from '../session/connectionTest'
import { writeEnvLocal } from '../session/envLocalFile'
import { DEFAULT_RELEASE_BRANCH, DEFAULT_SELF_PROJECT, DEFAULT_TERMINAL, saveSettings, SETTING_EFFECTS, TERMINAL_LIMITS } from '../settings'
import { DEFAULT_WATCHDOG } from '../watchdog'
import { DEFAULT_TASK_REVIEW_INTERVAL_MIN } from '../project/taskReview'
import type { AppController } from '../appController'

/** SettingsService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type SettingsServiceHost = Pick<AppController, 'deps' | 'sleepGuard' | 'store'>

/** 设置页（D5）与 .env.local 读取 */
export class SettingsService {
  private settingsChain: Promise<unknown> = Promise.resolve()

  private readonly h: SettingsServiceHost

  /** coser profile 目录（测试可注入；缺省 ~/.config/coser/profiles） */
  private readonly coserDir: string | undefined

  constructor(h: SettingsServiceHost, opts: { coserDir?: string } = {}) {
    this.h = h
    this.coserDir = opts.coserDir
  }

  private envLocalPath(): string {
    return join(this.h.deps.paths.dataDir, '.env.local')
  }

  /** 读数据目录下的 .env.local（token 类变量的存放处）；不存在视为空。 */
  readEnvLocal(): Record<string, string> {
    try {
      return parseEnvLocal(readFileSync(this.envLocalPath(), 'utf8'))
    } catch {
      return {}
    }
  }

  /** profile 名 → 正在使用它的会话（`<项目标识>/<角色>`），遍历磁盘上的全部项目。 */
  private async profileUsage(): Promise<Record<string, string[]>> {
    const usage: Record<string, string[]> = {}
    for (const p of await this.h.store.list()) {
      for (const s of p.sessions) (usage[s.envProfile] ??= []).push(`${p.slug}/${s.role}`)
    }
    return usage
  }

  async getSettings(): Promise<SettingsView> {
    return {
      settings: structuredClone(this.h.deps.settings),
      defaults: {
        mcpPort: this.h.deps.paths.mcpPort,
        selfProject: DEFAULT_SELF_PROJECT,
        releaseBranch: DEFAULT_RELEASE_BRANCH,
        taskReviewIntervalMin: DEFAULT_TASK_REVIEW_INTERVAL_MIN,
        gitAutoFetchMin: 0,
        watchdog: { ...DEFAULT_WATCHDOG },
        terminal: { ...DEFAULT_TERMINAL },
        defaultModel: 'sonnet'
      },
      limits: { terminal: TERMINAL_LIMITS },
      effects: SETTING_EFFECTS,
      dataDir: this.h.deps.paths.dataDir,
      envLocalPath: this.envLocalPath(),
      envLocalKeys: Object.keys(this.readEnvLocal()).sort(),
      builtinProfiles: Object.keys(BUILTIN_PROFILES),
      profileUsage: await this.profileUsage()
    }
  }

  /**
   * 合并补丁并保存到 settings.json（null = 恢复默认）。整体校验通过才写入；被会话使用中的自定义 profile 不能删除。
   * 保存后就地更新内存里的设置（惰性读取的项立即生效，其余见 SETTING_EFFECTS），并推送给所有窗口。
   */
  updateSettings(patch: SettingsPatch): Promise<SettingsView> {
    const run = async (): Promise<SettingsView> => {
      if (patch.envProfiles !== undefined) {
        const next = patch.envProfiles ?? {}
        const usage = await this.profileUsage()
        for (const name of Object.keys(customProfiles())) {
          if (Object.hasOwn(next, name)) continue
          const users = usage[name] ?? []
          if (users.length > 0) throw new Error(`env profile ${name} 正被会话使用，不能删除：${users.join('、')}`)
        }
      }
      const saved = await saveSettings(this.h.deps.paths.dataDir, patch)
      const live = this.h.deps.settings as Record<string, unknown>
      for (const k of Object.keys(live)) delete live[k]
      Object.assign(live, saved)
      configureProfiles({ custom: saved.envProfiles ?? {} })
      const view = await this.getSettings()
      this.h.deps.host.broadcast(IPC_PUSH.settingsChanged, view)
      void this.h.sleepGuard.refresh() // 开关 / 阈值可能变了
      return view
    }
    const result = this.settingsChain.then(run, run)
    this.settingsChain = result.catch(() => undefined)
    return result
  }

  /** 把密钥变量写进数据目录下的 .env.local（权限 0600）；值不进日志、不进设置、不回传界面。 */
  async setEnvSecret(key: string, value: string): Promise<void> {
    if (value.trim() === '') throw new Error('密钥不能为空')
    await writeEnvLocal(this.envLocalPath(), { [key]: value.trim() })
    this.h.deps.host.broadcast(IPC_PUSH.settingsChanged, await this.getSettings()) // 视图里的"已配置"状态随之更新
  }

  /** 检测 ~/.config/coser/profiles/*.toml：只返回文件名、端点与密钥变量名。 */
  listCoserProfiles(): Promise<CoserProfileInfo[]> {
    return listCoserProfiles(this.coserDir)
  }

  /**
   * 从 coser profile 导入（TK-189）：`[env]` 的非敏感项进自定义 profile；TOKEN / KEY / SECRET 类变量的值只写 .env.local，
   * profile 里登记键名。.env.local 里已有同名但不同值的密钥时拒绝，除非 overwriteSecrets（所有 profile 共用 .env.local 的同名变量）。
   */
  async importCoserProfile(file: string, opts: { name?: string; overwriteSecrets?: boolean } = {}): Promise<{ name: string; secretKeys: string[] }> {
    const name = (opts.name ?? file).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    const { profile, secrets } = await readCoserProfile(file, this.coserDir)
    if (Object.hasOwn(customProfiles(), name)) throw new Error(`profile ${name} 已存在，请换一个名字或先删除它`)
    validateCustomProfile(name, profile)
    const existing = this.readEnvLocal()
    const conflicts = Object.keys(secrets).filter((k) => existing[k] !== undefined && existing[k] !== secrets[k])
    if (conflicts.length > 0 && !opts.overwriteSecrets) {
      throw new Error(`.env.local 里已有不同的 ${conflicts.join('、')}（别的 profile 在用）；确认覆盖后再导入`)
    }
    if (Object.keys(secrets).length > 0) await writeEnvLocal(this.envLocalPath(), secrets)
    const windows = usesGlmModels(profile.set) ? withGlmContextWindows(this.h.deps.settings.contextWindow) : undefined
    await this.updateSettings({ envProfiles: { ...this.h.deps.settings.envProfiles, [name]: profile }, ...(windows ? { contextWindow: windows } : {}) })
    return { name, secretKeys: profile.secretKeys }
  }

  /** 测试连接：用该 profile 的 env（密钥取自 .env.local）发一次最小请求；结果与错误里没有密钥值。 */
  async testProfileConnection(name: string): Promise<ConnectionResult> {
    let profile
    try {
      profile = resolveProfile(name)
    } catch (e) {
      return { ok: false, latencyMs: 0, model: '', error: e instanceof Error ? e.message : String(e) }
    }
    if (!profile) throw new Error(`profile ${name} 不存在`)
    if (Object.hasOwn(BUILTIN_PROFILES, name)) return { ok: false, latencyMs: 0, model: '', error: '内置 profile 走官方订阅，没有端点可测' }
    const secrets = Object.values(this.readEnvLocal())
    return testConnection(profile, secrets)
  }

  listEnvProfiles(): string[] {
    return profileNames()
  }
}
