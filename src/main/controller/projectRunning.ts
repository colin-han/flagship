import type { ProjectContext } from './types'

/**
 * 项目有没有运行（TK-745）：独占和互斥资源只发给运行中的项目，共用这一处判断。
 * 运行 = 有上下文且已启动（activated）：有窗口、后台运行、会话休眠都算；停止项目后不算。
 */
export function runningProject(contexts: ReadonlyMap<string, ProjectContext>, slug: string): ProjectContext | undefined {
  const ctx = contexts.get(slug)
  return ctx?.activated ? ctx : undefined
}
