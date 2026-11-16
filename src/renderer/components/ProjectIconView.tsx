import { useEffect, useState } from 'react'
import type { ProjectConfig } from '@shared/types'
import { defaultColorOf, defaultLetterOf, isFileIcon, normalizeIcon, type IconDataResult, type ProjectIcon } from '@shared/projectIcon'
import { PROJECT_ICON_COMPONENTS } from '../projectIcons'

/** 读取仓库文件图标（data URL）：挂载时取一次，窗口重新获得焦点时再校验（主进程按 mtime 缓存，文件没变不会重新读取）。 */
export function useFileIconData(source: { slug: string } | { repoPath: string; path: string } | undefined): IconDataResult | null {
  const [state, setState] = useState<{ key: string; result: IconDataResult } | null>(null)
  const [tick, setTick] = useState(0)
  const key = !source ? '' : 'slug' in source ? `s:${source.slug}` : `p:${source.repoPath}\n${source.path}`
  useEffect(() => {
    const onFocus = (): void => setTick((t) => t + 1)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])
  useEffect(() => {
    if (!source) return
    let alive = true
    const p = 'slug' in source ? window.flagship.projectIconData(source.slug) : window.flagship.previewIconFile(source.repoPath, source.path)
    p.then((result) => alive && setState({ key, result })).catch((e: unknown) => alive && setState({ key, result: { ok: false, reason: e instanceof Error ? e.message : String(e) } }))
    return () => {
      alive = false
    }
    // 依赖只放键值：source 对象每次渲染都是新引用
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick])
  return state && state.key === key ? state.result : null
}

/** 项目图标：圆角方块底色 + 白色图标；仓库文件图标按圆角方块裁切并保留透明背景；没选图标 / 读取失败时用名称首字母 + slug 哈希底色。 */
export function ProjectIconView({ project, size = 40 }: { project: Pick<ProjectConfig, 'slug' | 'name' | 'icon'>; size?: number }): React.JSX.Element {
  const icon = normalizeIcon(project.icon).icon
  return <IconTile icon={icon} slug={project.slug} name={project.name} size={size} source={isFileIcon(icon) ? { slug: project.slug } : undefined} />
}

/**
 * 底层方块：icon 缺省 / 读取失败时画默认字母图标。
 * 仓库文件图标需要 source 说明去哪里读（已保存的项目用 slug；新项目 / 选择器预览用 repoPath + path）。
 */
export function IconTile({
  icon,
  slug,
  name,
  size = 40,
  source
}: {
  icon: ProjectIcon | undefined
  slug: string
  name: string
  size?: number
  source?: { slug: string } | { repoPath: string; path: string }
}): React.JSX.Element {
  const radius = Math.round(size * 0.25)
  const file = useFileIconData(isFileIcon(icon) ? source : undefined)
  if (isFileIcon(icon) && file?.ok) {
    return (
      <span className="project-icon file" style={{ width: size, height: size, borderRadius: radius }} aria-hidden data-testid="project-icon" data-default="false" data-kind="file">
        <img src={file.dataUrl} alt="" width={size} height={size} draggable={false} />
      </span>
    )
  }
  const lib = icon && !isFileIcon(icon) ? icon : undefined
  const Glyph = lib ? PROJECT_ICON_COMPONENTS[lib.name] : undefined
  const color = lib?.color ?? defaultColorOf(slug)
  const reason = isFileIcon(icon) && file && !file.ok ? file.reason : undefined
  return (
    <span className="project-icon" style={{ width: size, height: size, background: color, borderRadius: radius }} aria-hidden data-testid="project-icon" data-default={Glyph ? 'false' : 'true'} title={reason ? `图标文件不可用：${reason}` : undefined}>
      {Glyph ? <Glyph size={Math.round(size * 0.55)} color="#fff" strokeWidth={2} /> : <span style={{ fontSize: Math.round(size * 0.5) }}>{defaultLetterOf(name, slug)}</span>}
    </span>
  )
}
