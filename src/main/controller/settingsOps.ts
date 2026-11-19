import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { IPC_PUSH, type SettingsView } from '../../shared/ipc'
import type { SettingsPatch } from '../../shared/types'
import { configureProfiles, customProfiles, parseEnvLocal, profileNames, BUILTIN_PROFILES } from '../session/envProfile'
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

  constructor(h: SettingsServiceHost) {
    this.h = h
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

  listEnvProfiles(): string[] {
    return profileNames()
  }
}
