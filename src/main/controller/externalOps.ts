import { visibleRuntimes } from '../../shared/roleSwitches'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { EXTERNAL_BODY_MAX, type CliInstallState, type ExternalPendingCard } from '../../shared/externalMessages'
import { IPC_PUSH } from '../../shared/ipc'
import { monitorRef } from '../../shared/monitorIdentity'
import { workerRef } from '../../shared/workerIdentity'
import { cliInstallState, installCli, uninstallCli, type CliInstallOptions } from '../external/cliInstall'
import { ExternalMessageService, type ExternalTarget } from '../external/externalMessageService'
import type { ExternalApi } from '../mcp/mcpServer'
import { scanParents } from '../procScan'
import { USER_INPUT_QUIET_MS } from '../staleRestart'
import { APP_EVENT_ACTOR } from './constants'
import type { AppController } from '../appController'

/** ExternalOps 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type ExternalOpsHost = Pick<AppController, 'baseEnv' | 'claudeRuntime' | 'contexts' | 'deps' | 'interventions' | 'notifier' | 'ptyHub' | 'terminals'>

/**
 * 选择框（提问 / 权限提示）底部的操作提示。实测这类画面上写入会被当成用户的回答；
 * 会话列表的状态与写入之间有极短的间隔，写之前再看一眼画面兜底。
 */
const DIALOG_HINT = /\besc to cancel\b|\benter to select\b|\benter to confirm\b/i
export const isDialogScreen = (tail: readonly string[]): boolean => tail.some((l) => DIALOG_HINT.test(l))

const pidSchema = z.number().int().positive()
const sessionsSchema = z.object({ callerPid: pidSchema })
const sendSchema = z.object({
  callerPid: pidSchema,
  pid: pidSchema.optional(),
  project: z.string().max(200).optional(),
  to: z.string().max(200).optional(),
  from: z.string().max(200),
  // 只防超大输入；准确的字数限制由服务检查并返回说明
  message: z.string().max(EXTERNAL_BODY_MAX * 100),
  key: z.string().max(1000).optional(),
  expiresMs: z.number().int().optional(),
  retryAfterMs: z.number().int().optional()
})

/** 外部消息（D-117）的接线：把投递服务接到各项目的会话、终端、时间线与界面。 */
export class ExternalOps {
  readonly service: ExternalMessageService

  constructor(private readonly h: ExternalOpsHost) {
    this.service = new ExternalMessageService({
      dataDir: h.deps.paths.dataDir,
      now: () => h.deps.now?.() ?? Date.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
      clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      targets: () => this.targets(),
      listAlive: () => h.claudeRuntime.cli().listAlive(),
      parents: () => scanParents(),
      userTyping: (name) => {
        if (h.interventions.isActive(name)) return true
        const at = h.ptyHub.lastUserInputAt(name)
        return at !== undefined && Date.now() - at < USER_INPUT_QUIET_MS
      },
      ready: (name) => h.terminals.readyOrAttach(name),
      dialogOpen: async (name) => isDialogScreen(await h.ptyHub.screenTail(name, 4)),
      write: (name, data) => h.ptyHub.write(name, data),
      timeline: async (slug, session, text) => {
        await h.contexts.get(slug)?.events.append({ actor: APP_EVENT_ACTOR, kind: 'external_message', ref: session, text })
      },
      onChange: () => h.deps.host.broadcast(IPC_PUSH.externalChanged, this.service.snapshot()),
      onPending: (card) => this.onPending(card)
    })
  }

  /** 本地接口（mcpServer 校验凭证后调用）；参数形状不对时抛错。 */
  api(token: string): ExternalApi {
    return {
      token,
      send: async (body) => this.service.send(sendSchema.parse(body)),
      sessions: async (body) => this.service.sessions(sessionsSchema.parse(body).callerPid)
    }
  }

  cliState(): Promise<CliInstallState> {
    return cliInstallState(this.cliOptions())
  }

  async cliInstall(): Promise<CliInstallState> {
    const o = this.cliOptions()
    const st = await installCli(o)
    await this.service.setCliTarget(o.cliPath)
    return st
  }

  async cliUninstall(): Promise<CliInstallState> {
    const st = await uninstallCli(this.cliOptions())
    await this.service.setCliTarget(undefined)
    return st
  }

  private cliOptions(): CliInstallOptions {
    const cliPath = this.h.deps.paths.isDev ? join(__dirname, '../../resources/bin/flagship') : join(process.resourcesPath, 'bin', 'flagship')
    return { home: homedir(), cliPath, pathEnv: this.h.baseEnv.PATH ?? '', ...(this.service.cliTarget ? { previousTarget: this.service.cliTarget } : {}) }
  }

  /** 全部正在运行的项目的会话。 */
  private async targets(): Promise<ExternalTarget[]> {
    const out: ExternalTarget[] = []
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      const names = new Map<string, { label?: string; id?: string }>()
      for (const s of ctx.cfg.sessions) names.set(s.role, { ...(s.displayName ? { label: s.displayName } : {}), ...(s.workerId === undefined ? {} : { id: workerRef(s.workerId) }) })
      for (const m of await ctx.monitors.list().catch(() => [])) names.set(m.name, { label: m.config.displayName ?? m.name, ...(m.config.monitorId === undefined ? {} : { id: monitorRef(m.config.monitorId) }) })
      for (const rt of visibleRuntimes(ctx.cfg, ctx.sessions.list())) {
        const n = names.get(rt.role)
        out.push({
          project: ctx.cfg.slug,
          projectName: ctx.cfg.name,
          session: rt.name,
          label: n?.label ?? rt.role,
          ...(n?.id ? { id: n.id } : {}),
          role: rt.role,
          status: rt.status,
          ...(rt.bgId ? { bgId: rt.bgId } : {}),
          ...(rt.pid === undefined ? {} : { pid: rt.pid })
        })
      }
    }
    return out
  }

  private onPending(card: ExternalPendingCard): void {
    this.h.notifier.notify(card.project, {
      key: `external:${card.source}`,
      title: `${card.projectName}：新的外部程序想给会话发消息`,
      body: `「${card.source}」→ ${card.session}：${card.body}`,
      ref: card.source
    })
  }
}
