import { usesGlmModels, withGlmContextWindows } from '../../shared/glmProfile'
import { DEFAULT_MODEL_PROVIDER, effectiveSlotProvider, USE_DEFAULT, type ModelDefaults, type ModelProfiles, type ModelSlot, type ModelSlotSpec } from '../../shared/modelProfiles'
import { CONTEXT_LIMIT_MAX, formatLimit } from '../../shared/contextLimit'
import { IPC_PUSH, type ConnectionResult, type CoserProfileInfo, type SettingsView } from '../../shared/ipc'
import type { SettingsPatch } from '../../shared/types'
import { normalizeRecentCustomModels, pushRecentCustomModel } from '../../shared/modelName'
import { configureProfiles, customProfiles, profileNames, resolveProfile, validateCustomProfile, BUILTIN_PROFILES } from '../session/modelProvider'
import { DEFAULT_CONTEXT_WINDOWS, resolveContextLimit } from '../session/contextUsage'
import { listCoserProfiles, readCoserProfile } from '../session/coserImport'
import { testConnection } from '../session/connectionTest'
import { SecretStore } from '../session/secretStore'
import { DEFAULT_RELEASE_BRANCH, DEFAULT_SELF_PROJECT, DEFAULT_TERMINAL, saveSettings, SETTING_EFFECTS, TERMINAL_LIMITS, type ModelProviderMigration } from '../settings'
import { DEFAULT_WATCHDOG } from '../watchdog'
import { DEFAULT_TASK_REVIEW_INTERVAL_MIN } from '../project/taskReview'
import { DEFAULT_RUN_MODE, type RunMode, modeRangesText, RUN_MODE_LABEL } from '../../shared/dispatchRules'
import { APP_EVENT_ACTOR, errMsg } from './constants'
import type { AppController } from '../appController'

/** SettingsService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type SettingsServiceHost = Pick<AppController, 'applyModelProfilesChange' | 'contexts' | 'coordinator' | 'deps' | 'resources' | 'sleepGuard' | 'smartNetwork' | 'store' | 'taskCycle' | 'workers'>

/** 设置页（D5）与密钥库读取 */
export class SettingsService {
  private settingsChain: Promise<unknown> = Promise.resolve()

  private readonly h: SettingsServiceHost

  /** coser profile 目录（测试可注入；缺省 ~/.config/coser/profiles） */
  private readonly coserDir: string | undefined

  constructor(h: SettingsServiceHost, opts: { coserDir?: string } = {}) {
    this.h = h
    this.coserDir = opts.coserDir
    this.secrets = new SecretStore(h.deps.paths.dataDir, h.deps.secretCipher, (m) => console.log(m))
  }

  /** 密钥库（safeStorage 加密，D-31）；旧 .env.local 首次读取时自动迁移 */
  readonly secrets: SecretStore

  /** 读密钥库里全部 token 类变量（变量名 → 值）；不可用时为空。 */
  readSecrets(): Record<string, string> {
    return this.secrets.getAll()
  }

  /** profile 名 → 正在使用它的会话（`<项目标识>/<角色>`），遍历磁盘上的全部项目。 */
  private async profileUsage(): Promise<Record<string, string[]>> {
    const usage: Record<string, string[]> = {}
    for (const p of await this.h.store.list()) {
      for (const s of p.sessions) (usage[s.modelProvider] ??= []).push(`${p.slug}/${s.role}`)
    }
    return usage
  }

  /** 模型 Profile 名 → 引用它的项目 slug（TK-278），遍历磁盘上的全部项目。 */
  private async modelProfileUsage(): Promise<Record<string, string[]>> {
    const usage: Record<string, string[]> = {}
    for (const p of await this.h.store.list()) {
      if (p.modelProfile !== undefined) (usage[p.modelProfile] ??= []).push(p.slug)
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
      secretKeys: this.secrets.keys(),
      secretStorageAvailable: this.secrets.available(),
      builtinProfiles: Object.keys(BUILTIN_PROFILES),
      profileUsage: await this.profileUsage(),
      modelProfileUsage: await this.modelProfileUsage()
    }
  }

  /**
   * 合并补丁并保存到 settings.json（null = 恢复默认）。整体校验通过才写入；被会话使用中的自定义 profile 不能删除。
   * 保存后就地更新内存里的设置（惰性读取的项立即生效，其余见 SETTING_EFFECTS），并推送给所有窗口。
   */
  updateSettings(patch: SettingsPatch): Promise<SettingsView> {
    const run = async (): Promise<SettingsView> => {
      this.validateDefaults(patch)
      if (patch.modelProfiles) this.checkSlotContextLimits(patch.modelProfiles)
      let prevModelProfiles: ModelProfiles | undefined
      // 变化前的默认值与智能 Profile（TK-332 / TK-333）：对比前后有效配置用
      const prevDefaults: ModelDefaults = { ...this.h.smartNetwork.defaults(), smart: { profiles: structuredClone(this.h.deps.settings.smartProfiles ?? {}), confirmed: { ...this.h.smartNetwork.gate.confirmedMap() } } }
      const defaultsTouched = patch.defaultModelProfile !== undefined || patch.defaultModelProvider !== undefined || patch.smartProfiles !== undefined
      if (patch.modelProfiles !== undefined || defaultsTouched) {
        prevModelProfiles = structuredClone(this.h.deps.settings.modelProfiles)
        // 删除被项目引用的 Profile 不拦截：applyModelProfilesChange 会清除引用并让项目回退为不使用（TK-278 设计）
      }
      if (patch.modelProviders !== undefined) {
        const next = patch.modelProviders ?? {}
        const usage = await this.profileUsage()
        for (const name of Object.keys(customProfiles())) {
          if (Object.hasOwn(next, name)) continue
          const users = usage[name] ?? []
          if (users.length > 0) throw new Error(`Model Provider ${name} 正被会话使用，不能删除：${users.join('、')}`)
        }
      }
      const prevMode = this.h.deps.settings.runMode ?? DEFAULT_RUN_MODE
      const saved = await saveSettings(this.h.deps.paths.dataDir, patch)
      const live = this.h.deps.settings as Record<string, unknown>
      for (const k of Object.keys(live)) delete live[k]
      Object.assign(live, saved)
      configureProfiles({ custom: saved.modelProviders ?? {} })
      // 模型 Profile（TK-278）：删除的项目引用清理 + 运行中会话的「任务完成后自动重启」标记
      // 默认 Model Provider / 默认 Profile 变化（TK-332）同样走这里：只有有效模型 / provider 真的变了的会话才被标记
      if (patch.modelProfiles !== undefined || defaultsTouched) {
        await this.h.applyModelProfilesChange(prevModelProfiles, prevDefaults)
        void this.h.smartNetwork.refresh() // 智能 Profile 的定义 / 引用可能变了（TK-333）
      }
      const view = await this.getSettings()
      this.h.deps.host.broadcast(IPC_PUSH.settingsChanged, view)
      void this.h.sleepGuard.refresh() // 开关 / 阈值可能变了
      this.h.deps.onSettingsChanged?.()
      this.h.coordinator.settingsChanged()
      this.h.resources.settingsChanged()
      const mode = saved.runMode ?? DEFAULT_RUN_MODE
      if (mode !== prevMode) await this.onRunModeChanged(prevMode, mode)
      return view
    }
    const result = this.settingsChain.then(run, run)
    this.settingsChain = result.catch(() => undefined)
    return result
  }

  /** 运行模式切换（TK-365）：时间线记一条事件，并立即重跑一轮派单（执行中的任务不收回）。 */
  private async onRunModeChanged(prev: RunMode, next: RunMode): Promise<void> {
    const text = `运行模式：${RUN_MODE_LABEL[prev]} → ${RUN_MODE_LABEL[next]}（${modeRangesText(next)}）；下一轮派单起生效，执行中的任务不收回`
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: 'session_status', text }).catch((e: unknown) => console.error('[运行模式] 写入事件失败：', errMsg(e)))
    }
    void this.h.taskCycle.checkDispatch()
  }

  /**
   * 保存 Profile 前校验槽位的 context 上限（TK-59）：超过该槽位模型的窗口（按该槽位 provider 解析后的模型推断）就拒绝；
   * 0 = 不限，跳过。patch.modelProfiles 在界面与 agent 两个入口都是保存后的完整集合，直接整体校验。
   * 运行时不在这里拦：模型窗口推断变小只会把实际上限截到窗口（sessionManager 的有效上限），不让会话启动失败。
   */
  private checkSlotContextLimits(profiles: ModelProfiles): void {
    const windows = { ...DEFAULT_CONTEXT_WINDOWS, ...this.h.deps.settings.contextWindow }
    const defaults = this.h.smartNetwork.defaults()
    for (const [name, slots] of Object.entries(profiles)) {
      for (const slot of Object.keys(slots) as ModelSlot[]) {
        const spec: ModelSlotSpec = slots[slot]
        if (spec.contextLimit === undefined || spec.contextLimit <= 0) continue
        const provider = effectiveSlotProvider(spec.modelProvider, defaults)
        let official = true
        try {
          const p = resolveProfile(provider)
          if (p) official = p.set['ANTHROPIC_BASE_URL'] === undefined
        } catch {
          official = provider === 'claude-official'
        }
        const window = Math.min(CONTEXT_LIMIT_MAX, resolveContextLimit({ configured: spec.model, officialProfile: official }, windows).limit)
        if (spec.contextLimit > window) throw new Error(`Profile ${name} 的槽位 ${slot} 的 context 上限超过模型窗口，最多可设 ${formatLimit(window)}`)
      }
    }
  }

  /**
   * 默认 Model Provider / 默认 Profile 的保存前校验（TK-332，按合并后的结果判断）：
   * 默认值必须存在；默认 Profile / 默认 provider 不可删除，需先改设其他为默认。
   */
  private validateDefaults(patch: SettingsPatch): void {
    const cur = this.h.deps.settings
    const profiles = patch.modelProfiles !== undefined ? (patch.modelProfiles ?? {}) : (cur.modelProfiles ?? {})
    const smart = patch.smartProfiles !== undefined ? (patch.smartProfiles ?? {}) : (cur.smartProfiles ?? {})
    // 智能 Profile 引用的静态 Profile 不能删除（TK-333，同默认 Profile 的删除限制）
    for (const [name, def] of Object.entries(smart)) {
      const missing = [...new Set([...def.gateways.map((g) => g.profile), ...(def.fallback ? [def.fallback] : [])])].filter((p) => !Object.hasOwn(profiles, p))
      if (missing.length === 0) continue
      throw new Error(
        patch.modelProfiles !== undefined && patch.smartProfiles === undefined
          ? `静态 Profile ${missing.join('、')} 正被智能 Profile ${name} 的网络映射使用，不能删除：请先在 ${name} 里改掉这些映射`
          : `智能 Profile ${name} 映射到的静态 Profile ${missing.join('、')} 不存在`
      )
    }
    const defaultProfile = patch.defaultModelProfile !== undefined ? (patch.defaultModelProfile ?? undefined) : cur.defaultModelProfile
    if (defaultProfile !== undefined && !Object.hasOwn(profiles, defaultProfile) && !Object.hasOwn(smart, defaultProfile)) {
      throw new Error(
        patch.modelProfiles !== undefined && patch.defaultModelProfile === undefined
          ? `默认模型 Profile ${defaultProfile} 不能删除：请先把其他 Profile 设为默认`
          : patch.smartProfiles !== undefined && patch.defaultModelProfile === undefined
          ? `默认模型 Profile ${defaultProfile}（智能 Profile）不能删除：请先把其他 Profile 设为默认`
          : `默认模型 Profile ${defaultProfile} 不存在`
      )
    }
    const providers = patch.modelProviders !== undefined ? (patch.modelProviders ?? {}) : (cur.modelProviders ?? {})
    const defaultProvider = (patch.defaultModelProvider !== undefined ? patch.defaultModelProvider : cur.defaultModelProvider) ?? DEFAULT_MODEL_PROVIDER
    if (!Object.hasOwn(BUILTIN_PROFILES, defaultProvider) && !Object.hasOwn(providers, defaultProvider)) {
      throw new Error(
        patch.modelProviders !== undefined && patch.defaultModelProvider === undefined
          ? `默认 Model Provider ${defaultProvider} 不能删除：请先把其他 Model Provider 设为默认`
          : `默认 Model Provider ${defaultProvider} 不存在`
      )
    }
  }

  /** 把密钥变量加密写进密钥库；值不进日志、不进设置、不回传界面。 */
  async setEnvSecret(key: string, value: string): Promise<void> {
    if (value.trim() === '') throw new Error('密钥不能为空')
    this.secrets.set({ [key]: value.trim() })
    this.h.deps.host.broadcast(IPC_PUSH.settingsChanged, await this.getSettings()) // 视图里的"已配置"状态随之更新
  }

  /**
   * 迁移历史遗留的不合法 profile 变量名（TK-206）：启动时 loadSettings 已在内存里清理；这里把取出的密钥值写进密钥库
   * （已有同名密钥不覆盖；密钥库不可用时值直接丢弃，不退回明文），再把清理后的 modelProviders 落盘。日志里没有任何值。
   */
  async migrateModelProviders(m: ModelProviderMigration): Promise<void> {
    const existing = this.readSecrets()
    const fresh = Object.fromEntries(Object.entries(m.secrets).filter(([k]) => existing[k] === undefined))
    let stored = 0
    if (Object.keys(fresh).length > 0) {
      try {
        this.secrets.set(fresh)
        stored = Object.keys(fresh).length
      } catch {
        console.log('[设置] 密钥库不可用，profile 中误填的密钥值已丢弃，请在设置页重新填写')
      }
    }
    try {
      await this.updateSettings({ modelProviders: this.h.deps.settings.modelProviders ?? null })
    } catch (e) {
      console.log(`[设置] 清理 profile 中不合法的变量名后保存失败：${e instanceof Error ? e.message : String(e)}`)
      return
    }
    console.log(`[设置] 已清理 ${m.profiles.join('、')} 中 ${m.dropped} 个不合法的变量名项，${stored} 个密钥值已移入密钥库`)
  }

  /** 检测 ~/.config/coser/profiles/*.toml：只返回文件名、端点与密钥变量名。 */
  listCoserProfiles(): Promise<CoserProfileInfo[]> {
    return listCoserProfiles(this.coserDir)
  }

  /**
   * 从 coser profile 导入（TK-189）：`[env]` 的非敏感项进自定义 profile；TOKEN / KEY / SECRET 类变量的值只写密钥库，
   * profile 里登记键名。密钥库里已有同名但不同值的密钥时拒绝，除非 overwriteSecrets（所有 profile 共用密钥库的同名变量）。
   */
  async importCoserProfile(file: string, opts: { name?: string; overwriteSecrets?: boolean } = {}): Promise<{ name: string; secretKeys: string[] }> {
    const name = (opts.name ?? file).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    const { profile, secrets } = await readCoserProfile(file, this.coserDir)
    if (Object.hasOwn(customProfiles(), name)) throw new Error(`profile ${name} 已存在，请换一个名字或先删除它`)
    validateCustomProfile(name, profile)
    const existing = this.readSecrets()
    const conflicts = Object.keys(secrets).filter((k) => existing[k] !== undefined && existing[k] !== secrets[k])
    if (conflicts.length > 0 && !opts.overwriteSecrets) {
      throw new Error(`密钥库里已有不同的 ${conflicts.join('、')}（别的 profile 在用）；确认覆盖后再导入`)
    }
    if (Object.keys(secrets).length > 0) this.secrets.set(secrets)
    const windows = usesGlmModels(profile.set) ? withGlmContextWindows(this.h.deps.settings.contextWindow) : undefined
    await this.updateSettings({ modelProviders: { ...this.h.deps.settings.modelProviders, [name]: profile }, ...(windows ? { contextWindow: windows } : {}) })
    return { name, secretKeys: profile.secretKeys }
  }

  /** 测试连接：用该 profile 的 env（密钥取自密钥库）发一次最小请求；结果与错误里没有密钥值。 */
  async testProfileConnection(name: string): Promise<ConnectionResult> {
    let profile
    try {
      profile = resolveProfile(name)
    } catch (e) {
      return { ok: false, latencyMs: 0, model: '', error: e instanceof Error ? e.message : String(e) }
    }
    if (!profile) throw new Error(`profile ${name} 不存在`)
    if (Object.hasOwn(BUILTIN_PROFILES, name)) return { ok: false, latencyMs: 0, model: '', error: '内置 profile 走官方订阅，没有端点可测' }
    const secrets = Object.values(this.readSecrets())
    return testConnection(profile, secrets)
  }

  /**
   * 记录一个刚在会话配置里使用的模型（TK-217）：非预设时进入 recentCustomModels（去重、最近使用的在前、上限 10）。
   * 纯记忆性质，失败不影响会话配置的保存，只在日志里说明。
   */
  async recordCustomModel(model: string): Promise<void> {
    try {
      const cur = this.h.deps.settings.recentCustomModels
      const next = pushRecentCustomModel(cur, model)
      if (next.length === (cur?.length ?? 0) && next.every((m, i) => m === cur?.[i])) return // 无变化不写盘
      await this.updateSettings({ recentCustomModels: next })
    } catch (e) {
      console.log(`[设置] 记录自定义模型失败：${errMsg(e)}`)
    }
  }

  /**
   * 首次补齐（TK-217）：settings 里还没有 recentCustomModels 时，从全部项目的会话配置收集正在使用的
   * 非预设模型补进列表（空列表也落盘一次，标记已初始化，避免每次启动都扫描）。
   */
  async backfillRecentCustomModels(): Promise<void> {
    try {
      if (this.h.deps.settings.recentCustomModels !== undefined) return
      const models = new Set<string>()
      for (const p of await this.h.store.list()) for (const s of p.sessions) models.add(s.model)
      // 先 normalize 再落盘：settings.json 里的内容与内存中的生效值一致（预设别名等不进盘）
      await this.updateSettings({ recentCustomModels: normalizeRecentCustomModels([...models]) })
    } catch (e) {
      console.log(`[设置] 补齐自定义模型列表失败：${errMsg(e)}`)
    }
  }

  listModelProviders(): string[] {
    return profileNames()
  }

  /**
   * 把引用 name 的项目一键改为「使用默认 Profile」（TK-332，删除被引用的 Profile 前的迁移）：返回迁移的项目 slug。
   * 没有默认 Profile、或 name 本身就是默认 Profile 时报错。
   */
  async migrateProfileRefsToDefault(name: string): Promise<string[]> {
    const def = this.h.deps.settings.defaultModelProfile
    if (def === undefined || this.h.deps.settings.modelProfiles?.[def] === undefined) throw new Error('还没有设置默认模型 Profile')
    if (def === name) throw new Error(`${name} 本身就是默认 Profile，无需迁移`)
    const migrated: string[] = []
    for (const p of await this.h.store.list()) {
      if (p.modelProfile !== name) continue
      const ctx = this.h.contexts.get(p.slug)
      if (ctx) await this.h.workers.updateProjectSettingsOnCtx(ctx, { modelProfile: USE_DEFAULT })
      else await this.h.store.update(p.slug, (cfg) => ({ ...cfg, modelProfile: USE_DEFAULT }))
      migrated.push(p.slug)
    }
    return migrated
  }
}
