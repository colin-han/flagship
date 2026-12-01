import { AgentControlService, type AgentToolHandler } from '../agentControl/agentControlService'
import { SESSION_UPDATE_TOOL, sessionUpdateHandler, type SessionUpdateDeps } from '../agentControl/sessionUpdate'
import { sessionLabel } from '../../shared/workerIdentity'
import { IPC_PUSH } from '../../shared/ipc/channels'
import type { ProjectContext } from './types'
import type { WorkerConfigService } from './workerConfig'

/** agent 操控（TK-356）的装配：每个项目一个 AgentControlService，工具执行器按工具名查找。 */
export interface AgentControlHost {
  workers: WorkerConfigService
  wakeSession: (ctx: ProjectContext, name: string) => boolean
  enqueue: (ctx: ProjectContext, name: string, key: string, text: string) => void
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

export function agentToolHandler(ctx: ProjectContext, workers: WorkerConfigService, tool: string): AgentToolHandler | undefined {
  if (tool === SESSION_UPDATE_TOOL) return sessionUpdateHandler(sessionUpdateDeps(ctx, workers))
  return undefined
}

export function createAgentControl(ctx: ProjectContext, h: AgentControlHost): AgentControlService {
  return new AgentControlService({
    dir: ctx.dir,
    project: () => ({ slug: ctx.cfg.slug, name: ctx.cfg.name }),
    handler: (tool) => agentToolHandler(ctx, h.workers, tool),
    inject: (session, key, text) => {
      h.wakeSession(ctx, session)
      h.enqueue(ctx, session, key, text)
    },
    timeline: async (e) => {
      await ctx.events.append({ actor: e.actor, kind: e.kind, ref: e.ref, text: e.text })
    },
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
