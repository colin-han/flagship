import { useMemo } from 'react'
import { useStore } from './store'
import { monitorRef } from '@shared/monitorIdentity'
import { workerRef } from '@shared/workerIdentity'
import { glossaryHint } from '@shared/glossary'
import { humanizeNames } from '@shared/humanizeNames'
import { EMPTY_REF_INDEX, memoRefIndex, type RefIndex } from './refLinks'
import { buildNameBook, displayNameMap, labelOf, type NameBook, type NameLabel } from './workerNames'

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
      {l.text} <span className="worker-ref" title={glossaryHint('workerNo')}>{l.ref}</span>
    </span>
  )
}

/** 编号（`W-n` / `M-n` / `S-n`）→ 当前显示名：时间线 / 讨论里把 `@W-1` 渲染成 `@显示名 (W-1)`（TK-294）。 */
export function useMentionDisplay(): (id: string) => string | undefined {
  const projects = useStore((s) => s.projects)
  const slug = useStore((s) => s.currentSlug)
  const monitors = useStore((s) => s.monitors)
  const schedulers = useStore((s) => s.schedulers)
  return useMemo(() => {
    const map = new Map<string, string>()
    for (const x of projects.find((p) => p.slug === slug)?.sessions ?? []) if (x.workerId !== undefined && x.displayName) map.set(workerRef(x.workerId), x.displayName)
    for (const m of monitors) if (m.config.monitorId !== undefined && m.config.displayName) map.set(monitorRef(m.config.monitorId), m.config.displayName)
    for (const x of schedulers) if (x.name) map.set(x.id.toUpperCase(), x.name)
    return (id: string) => map.get(id)
  }, [projects, slug, monitors, schedulers])
}

/** 系统文案里的会话名 / 内部角色名 / 编号 → 当前显示名（TK-446）；纯渲染期替换。 */
export function useHumanize(): (text: string) => string {
  const book = useNameBook()
  const displayOf = useMentionDisplay()
  return useMemo(() => {
    const names = displayNameMap(book)
    return (text: string) => humanizeNames(text, names, displayOf)
  }, [book, displayOf])
}

/** 当前项目里可被引用的对象（任务 / 讨论 / 阶段 / 计划任务 / worker / Monitor / 绑定文件）→ Markdown 引用链接用（TK-459）。 */
export function useRefIndex(): RefIndex {
  const tasks = useStore((s) => s.tasks)
  const discussions = useStore((s) => s.discussions)
  const phases = useStore((s) => s.phases)
  const schedulers = useStore((s) => s.schedulers)
  const monitors = useStore((s) => s.monitors)
  const runtimes = useStore((s) => s.sessions)
  const projects = useStore((s) => s.projects)
  const slug = useStore((s) => s.currentSlug)
  if (slug === null) return EMPTY_REF_INDEX
  const sessionConfigs = projects.find((p) => p.slug === slug)?.sessions ?? NO_SESSIONS
  return memoRefIndex({ tasks, discussions, phases, schedulers, monitors, runtimes, sessionConfigs })
}

const NO_SESSIONS: never[] = []
