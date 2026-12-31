import { AgentControlService, type AgentToolHandler } from '../agentControl/agentControlService'
import { SESSION_UPDATE_TOOL, sessionUpdateHandler, type SessionUpdateDeps } from '../agentControl/sessionUpdate'
import { PROJECT_UPDATE_TOOL, projectUpdateHandler, type ProjectUpdateDeps } from '../agentControl/projectUpdate'
import { APP_SETTINGS_TOOL, MODEL_UPSERT_TOOL, settingsHandler, type SettingsDeps } from '../agentControl/settingsTools'
import {
  miscHandler,
  PROJECT_ARCHIVE_TOOL,
  PROJECT_CLOSE_TOOL,
  PROJECT_CREATE_TOOL,
  RESTART_ALL_TOOL,
  SECRET_SET_TOOL,
  WORKER_ADD_TOOL,
  WORKER_REMOVE_TOOL,
  type MiscDeps
} from '../agentControl/miscTools'
import { sessionLabel } from '../../shared/workerIdentity'
import { isWorker } from '../../shared/roles'
import { describeReport } from '../../shared/restartPlan'
import { IPC_PUSH } from '../../shared/ipc/channels'
import { defaultSessions, validateSlug } from '../store/projectStore'
import { unfinishedTasksOf } from '../project/workers'
import type { ProjectContext } from './types'
import type { WorkerConfigService } from './workerConfig'
import type { AppController } from '../appController'

/** agent 操控（TK-356）的装配：每个项目一个 AgentControlService，工具执行器按工具名查找。 */
export interface AgentControlHost {
  workers: WorkerConfigService
  /** 写入类工具的依赖（TK-358）：按项目上下文装配，复用界面入口的实现 */
  writeDeps: (ctx: ProjectContext) => AgentWriteDeps
  deliver: (ctx: ProjectContext, name: string, key: string, text: string) => void
  pushProject: (slug: string, channel: string, ...args: unknown[]) => void
}

/** `flagship_session_update` 的读写依赖（落配置、写事件都复用界面入口的实现） */
export function sessionUpdateDeps(ctx: ProjectContext, workers: WorkerConfigService): SessionUpdateDeps {
  return {
    sessions: () => ctx.cfg.sessions,
    label: (role) => {
      const s = ctx.cfg.sessions.find((x) => x.role === role)
      return s && s.workerId !== undefined ? sessionLabel(s) : (ctx.sessionNames[role] ?? role)
    },
    validate: async (role, patch) => {
      await workers.validateSessionPatch(ctx, role, patch)
    },
    update: async (role, patch) => {
      await workers.updateSessionOnCtx(ctx, role, patch)
    },
    setDisabled: async (role, input, actor) => {
      await workers.setDisabled(ctx, role, input, actor)
    }
  }
}

/** 全部写入类工具的依赖（TK-358）：MCP 工具层生成改动、执行器读写都用它 */
export interface AgentWriteDeps {
  session: SessionUpdateDeps
  project: ProjectUpdateDeps
  settings: SettingsDeps
  misc: MiscDeps
}

/** AppController 里装配写入依赖需要的成员 */
export type AgentWriteHost = Pick<AppController, 'archiveRequests' | 'workers' | 'lifecycle' | 'settingsOps' | 'store' | 'deps' | 'agentVault'>

export function buildAgentWriteDeps(ctx: ProjectContext, h: AgentWriteHost): AgentWriteDeps {
  const label = (role: string): string => {
    const s = ctx.cfg.sessions.find((x) => x.role === role)
    return s && s.workerId !== undefined ? sessionLabel(s) : (ctx.sessionNames[role] ?? role)
  }
  const hasProfile = (name: string): boolean => h.deps.settings.modelProfiles?.[name] !== undefined || h.deps.settings.smartProfiles?.[name] !== undefined
  const secretIsSet = (name: string): boolean => (h.settingsOps.readSecrets()[name] ?? '') !== ''
  return {
    session: sessionUpdateDeps(ctx, h.workers),
    project: {
      project: () => ctx.cfg,
      hasProfile,
      update: async (patch) => {
        await h.workers.updateProjectSettingsOnCtx(ctx, patch)
      },
      hold: ctx.checkSetup.hold
    },
    settings: {
      settings: () => h.deps.settings,
      update: async (patch) => {
        await h.settingsOps.updateSettings(patch)
      }
    },
    misc: {
      project: () => ctx.cfg,
      label,
      vault: h.agentVault,
      validateNewWorker: (input) => h.workers.validateNewWorker(ctx, input),
      addWorker: (input) => h.workers.addWorkerOnCtx(ctx, input),
      checkRemovable: async (role) => {
        const s = ctx.cfg.sessions.find((x) => x.role === role)
        if (!s) throw new Error(`角色 ${role} 不属于当前项目`)
        if (!isWorker(s)) throw new Error(`只能删除 worker，不能删除 ${role}`)
        const blocking = unfinishedTasksOf(await ctx.board.listTasks(), ctx.sessionNames[role] ?? role)
        if (blocking.length > 0) throw new Error(`${ctx.sessionNames[role]} 还有未完成的任务，无法删除：${blocking.map((t) => `${t.id}（${t.status}）`).join('、')}`)
      },
      removeWorker: async (role) => {
        await h.workers.removeWorkerOnCtx(ctx, role)
      },
      projectExists: async (slug) => (await h.store.get(slug)) !== undefined,
      validateSlug,
      defaultWorktreeRoot: (slug) => h.lifecycle.defaultWorktreeRoot(slug),
      defaultSessions,
      hasProfile,
      createProject: (cfg, opts) => h.lifecycle.createProject(undefined, cfg, opts),
      isClosedOrArchived: () => ({ closed: !ctx.activated, archived: ctx.cfg.archived === true }),
      closeProject: async () => {
        await h.lifecycle.stopProjectAndClose(undefined, ctx.cfg.slug, { skipConfirm: true })
      },
      archivePreview: () => h.lifecycle.archivePreview(ctx.cfg.slug),
      archiveViaRequest: () => ctx.cfg.sessions.some((s) => s.role === 'architect'),
      setArchived: async (archived) => {
        // 有 architect 的项目先走归档前沟通（§11）：建归档请求与讨论，定论后弹确认框；没有 architect 才直接归档
        if (archived && (await h.archiveRequests.start(undefined, ctx.cfg.slug)).kind === 'request') return
        await h.lifecycle.setProjectArchived(undefined, ctx.cfg.slug, archived, { skipConfirm: true })
      },
      roster: () => ctx.sessions.list().map((r) => r.name).sort(),
      restartAll: async (opts, actor) => describeReport(await h.workers.restartSessionsOf(ctx, { ...opts, callerRole: 'architect', actor })),
      secretIsSet,
      setSecret: (name, value) => h.settingsOps.setEnvSecret(name, value)
    }
  }
}

export function agentToolHandler(write: AgentWriteDeps, tool: string): AgentToolHandler | undefined {
  switch (tool) {
    case SESSION_UPDATE_TOOL:
      return sessionUpdateHandler(write.session)
    case PROJECT_UPDATE_TOOL:
      return projectUpdateHandler(write.project)
    case APP_SETTINGS_TOOL:
    case MODEL_UPSERT_TOOL:
      return settingsHandler(write.settings, tool)
    case WORKER_ADD_TOOL:
    case WORKER_REMOVE_TOOL:
    case PROJECT_CREATE_TOOL:
    case PROJECT_CLOSE_TOOL:
    case PROJECT_ARCHIVE_TOOL:
    case RESTART_ALL_TOOL:
    case SECRET_SET_TOOL:
      return miscHandler(write.misc, tool)
    default:
      return undefined
  }
}

export function createAgentControl(ctx: ProjectContext, h: AgentControlHost): AgentControlService {
  return new AgentControlService({
    dir: ctx.dir,
    project: () => ({ slug: ctx.cfg.slug, name: ctx.cfg.name }),
    handler: (tool) => agentToolHandler(h.writeDeps(ctx), tool),
    inject: (session, key, text) => h.deliver(ctx, session, key, text),
    timeline: async (e) => {
      await ctx.events.append({ actor: e.actor, kind: e.kind, ref: e.ref, text: e.text, ...(e.action ? { action: e.action } : {}) })
    },
    onRequest: (req) => (req.tool === PROJECT_UPDATE_TOOL ? ctx.checkSetup.onRequest(req) : Promise.resolve()),
    onChange: () => h.pushProject(ctx.cfg.slug, IPC_PUSH.agentRequestsChanged),
    // 会话本次运行的标识：后台会话 id（重启即变化），没有时退回进程号
    sessionEpoch: (session) => {
      const rt = ctx.sessions.list().find((r) => r.name === session)
      if (!rt) return undefined
      return rt.bgId ?? (rt.pid !== undefined ? `pid:${rt.pid}` : '-')
    },
    setTimer: (fn, ms) => setInterval(fn, ms).unref(),
    clearTimer: (t) => clearInterval(t as ReturnType<typeof setInterval>)
  })
}
