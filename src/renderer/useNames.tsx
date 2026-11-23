import { useMemo } from 'react'
import { useStore } from './store'
import { buildNameBook, labelOf, type NameBook, type NameLabel } from './workerNames'

/** 当前项目的名字表（会话名 / 角色名 → 显示名与 W-n）。 */
export function useNameBook(): NameBook {
  const projects = useStore((s) => s.projects)
  const slug = useStore((s) => s.currentSlug)
  const runtimes = useStore((s) => s.sessions)
  const monitors = useStore((s) => s.monitors)
  return useMemo(() => {
    const p = projects.find((x) => x.slug === slug)
    return buildNameBook(p?.sessions ?? [], Object.fromEntries(runtimes.map((r) => [r.role, r.name])), monitors)
  }, [projects, slug, runtimes, monitors])
}

/**
 * 同项目内其他 worker / Monitor / 计划任务的显示名（三类合起来不能重名，D-56）：用于界面即时校验。
 * exceptRole 排除某个 worker 会话自己，exceptMonitor 排除某个 Monitor 自己，exceptScheduler 排除某个计划任务（S-n）自己。
 */
export function useOtherDisplayNames(except: { role?: string; monitor?: string; scheduler?: string } = {}): string[] {
  const projects = useStore((s) => s.projects)
  const slug = useStore((s) => s.currentSlug)
  const monitors = useStore((s) => s.monitors)
  const schedulers = useStore((s) => s.schedulers)
  const { role, monitor, scheduler } = except
  return useMemo(() => {
    const p = projects.find((x) => x.slug === slug)
    return [
      ...(p?.sessions ?? []).filter((x) => x.role !== role).flatMap((x) => (x.displayName ? [x.displayName] : [])),
      ...monitors.filter((m) => !m.config.archived && m.name !== monitor).map((m) => m.config.displayName ?? m.name),
      ...schedulers.filter((x) => !x.archived && x.id !== scheduler).map((x) => x.name)
    ]
  }, [projects, slug, monitors, schedulers, role, monitor, scheduler])
}

/** 返回 `name → 标签` 的函数（纯文本场景，如 title / 拼接字符串）。 */
export function useLabel(): (name: string) => NameLabel {
  const book = useNameBook()
  return (name) => labelOf(name, book)
}

/** 行内人名：显示名 + 弱化的 `W-n`；非会话名原样显示。 */
export function Who({ name, plain }: { name: string; plain?: boolean }): React.JSX.Element {
  const l = useLabel()(name)
  if (plain || !l.ref) return <span title={l.full}>{l.text}</span>
  return (
    <span title={l.full}>
      {l.text} <span className="worker-ref">{l.ref}</span>
    </span>
  )
}
