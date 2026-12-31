import { visibleRuntimes } from '../../shared/roleSwitches'
import type { SessionRuntime } from '../../shared/types'
import type { ProjectContext } from './types'

type Source = Pick<ProjectContext, 'cfg' | 'sessionNames' | 'manuallyStopped'>

/** 预期离线的会话名：手动停止的，和被停用的。 */
export function expectedOfflineNames(ctx: Source): Set<string> {
  const out = new Set(ctx.manuallyStopped)
  for (const s of ctx.cfg.sessions) {
    const name = ctx.sessionNames[s.role]
    if (s.disabled !== undefined && name) out.add(name)
  }
  return out
}

/** 给界面 / 总览 / 总协调者看的会话列表：去掉停用角色，标上是否预期离线（TK-731）。 */
export function sessionViews(ctx: Source, list: readonly SessionRuntime[]): SessionRuntime[] {
  const expected = expectedOfflineNames(ctx)
  return visibleRuntimes(ctx.cfg, list).map((s) => (expected.has(s.name) ? { ...s, expectedOffline: true } : s))
}
