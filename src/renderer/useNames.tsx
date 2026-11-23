import { useMemo } from 'react'
import { useStore } from './store'
import { buildNameBook, labelOf, type NameBook, type NameLabel } from './workerNames'

/** 当前项目的名字表（会话名 / 角色名 → 显示名与 W-n）。 */
export function useNameBook(): NameBook {
  const projects = useStore((s) => s.projects)
  const slug = useStore((s) => s.currentSlug)
  const runtimes = useStore((s) => s.sessions)
  return useMemo(() => {
    const p = projects.find((x) => x.slug === slug)
    return buildNameBook(p?.sessions ?? [], Object.fromEntries(runtimes.map((r) => [r.role, r.name])))
  }, [projects, slug, runtimes])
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
