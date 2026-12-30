import { stat } from 'node:fs/promises'
import type { ClaudeMemoryView, MemoryView, SaveMemoryResult } from '../../shared/ipc'
import { writePromptFiles } from '../project/prompts'
import { MemoryConflictError } from '../store/memoryStore'
import { VERIFY_MEMORY } from '../../shared/verify'
import { claudeMemoryDir, readClaudeMemoryDir, repoRootFromCommonDir } from '../project/claudeMemory'
import { realRun } from '../git/gitStatus'

import { MEMORY_UPDATED_MESSAGE, USER, errMsg } from './constants'
import type { ProjectContext, WindowId } from './types'
import type { AppController } from '../appController'

/** MemoryOpsService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type MemoryOpsServiceHost = Pick<AppController, 'deps' | 'gitDeps' | 'injectorFor' | 'promptVarsOf' | 'requireBound'>

/** 各角色专属 memory 与 claude 自带 memory（TK-34） */
export class MemoryOpsService {
  /** 会话 cwd 对应的 git 主仓库根（worktree 也指向主仓库）；按 cwd 缓存，求不出时回退项目 repoPath。 */
  private readonly repoRootCache = new Map<string, string>()

  private readonly h: MemoryOpsServiceHost

  constructor(h: MemoryOpsServiceHost) {
    this.h = h
  }

  /** 验证 agent 没有常驻会话，memory 用保留名存。 */
  private isVerifier(ctx: ProjectContext, role: string): boolean {
    return role === VERIFY_MEMORY && !ctx.cfg.sessions.some((s) => s.role === role)
  }

  private requireRole(ctx: ProjectContext, role: string): void {
    if (!ctx.cfg.sessions.some((s) => s.role === role)) throw new Error(`角色 ${role} 不属于当前项目`)
  }

  private async claudeMemoryDirOf(ctx: ProjectContext, role: string): Promise<string> {
    const cwd = ctx.sessions.list().find((r) => r.role === role)?.cwd || ctx.cfg.repoPath
    let root = this.repoRootCache.get(cwd)
    if (root === undefined) {
      try {
        root = repoRootFromCommonDir(await (this.h.gitDeps()?.run ?? realRun)(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
      } catch {
        root = ctx.cfg.repoPath
      }
      this.repoRootCache.set(cwd, root)
    }
    return claudeMemoryDir(root)
  }

  async readClaudeMemory(windowId: WindowId, role: string): Promise<ClaudeMemoryView> {
    const ctx = this.h.requireBound(windowId)
    this.requireRole(ctx, role)
    return readClaudeMemoryDir(await this.claudeMemoryDirOf(ctx, role))
  }

  async openClaudeMemoryDir(windowId: WindowId, role: string): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    this.requireRole(ctx, role)
    const dir = await this.claudeMemoryDirOf(ctx, role)
    if (await stat(dir).then((s) => s.isDirectory(), () => false)) this.h.deps.host.openPath?.(dir)
  }

  async getMemory(windowId: WindowId, role: string): Promise<MemoryView> {
    const ctx = this.h.requireBound(windowId)
    if (this.isVerifier(ctx, role)) return ctx.verifyMemory()
    this.requireRole(ctx, role)
    return ctx.memory.read(role)
  }

  /**
   * 用户在界面保存某角色的 memory：version 不符（agent 刚改过）时不覆盖，带回当前内容；
   * 成功后重写该角色的提示词（重启后生效）、记 memory_updated 事件，并通知该会话重新读取（它忙时排队）。
   */
  async saveMemory(windowId: WindowId, role: string, content: string, version: string): Promise<SaveMemoryResult> {
    const ctx = this.h.requireBound(windowId)
    const verifier = this.isVerifier(ctx, role)
    if (!verifier) this.requireRole(ctx, role)
    let memory: MemoryView
    try {
      memory = await ctx.memory.update(role, content, version, USER)
    } catch (e) {
      if (e instanceof MemoryConflictError) return { ok: false, current: e.current }
      throw e
    }
    await ctx.events.append({ actor: USER, kind: 'memory_updated', ref: role, text: `用户修改了 ${verifier ? '验证 agent' : role} 的 memory` })
    if (verifier) return { ok: true, memory } // 每次验证都是新会话，直接读最新的
    await this.refreshPromptOf(ctx, role)
    const name = ctx.sessionNames[role]
    if (name) this.h.injectorFor(ctx, name).enqueueOnce('memory-updated', MEMORY_UPDATED_MESSAGE)
    return { ok: true, memory }
  }

  /** memory 变化后重写该角色的提示词文件：之后启动 / 重启的会话读到最新内容。 */
  async refreshPromptOf(ctx: ProjectContext, role: string): Promise<void> {
    try {
      await writePromptFiles(ctx.dir, [role], this.h.promptVarsOf(ctx.cfg))
    } catch (e) {
      console.error(`[memory] 重写 ${role} 的提示词失败：`, errMsg(e))
    }
  }
}
