import { useEffect, useState } from 'react'
import type { ProjectConfig } from '@shared/types'
import { defaultColorOf, defaultLetterOf, isFileIcon, normalizeIcon, type IconDataResult, type ProjectIcon } from '@shared/projectIcon'
import { PROJECT_ICON_COMPONENTS } from '../projectIcons'

/** 读取仓库文件图标（data URL）：挂载时取一次，窗口重新获得焦点时再校验（主进程按 mtime 缓存，文件没变不会重新读取）。 */
export function useFileIconData(source: { slug: string } | { slug: string; repoPath: string; path: string } | undefined): IconDataResult | null {
  const [state, setState] = useState<{ key: string; result: IconDataResult } | null>(null)
  const [tick, setTick] = useState(0)
  const key = !source ? '' : 'repoPath' in source ? `p:${source.slug}\n${source.repoPath}\n${source.path}` : `s:${source.slug}`
  useEffect(() => {
    const onFocus = (): void => setTick((t) => t + 1)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])
  useEffect(() => {
    if (!source) return
    let alive = true
    const p = 'repoPath' in source ? window.flagship.previewIconFile(source.slug, source.repoPath, source.path) : window.flagship.projectIconData(source.slug)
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
  return <IconTile icon={icon} slug={project.slug} name={project.name} size={size} source={isFileIcon(icon) ? { path: icon.path } : undefined} />
}

/**
 * 底层方块：icon 缺省 / 读取失败时画默认字母图标。
 * 仓库文件图标需要 source 说明去哪里读：不带 repoPath = 已保存的项目（按 slug，主进程去它的主工作目录里找）；带 repoPath = 选择器预览，
 * 同时带上组件的 slug（项目已存在时主进程同样去主工作目录里找，本机看板 TK-48）。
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
  /** 读仓库文件图标：给了 repoPath 是选择器预览，不给是已保存的项目（按 slug 读） */
  source?: { path: string; repoPath?: string }
}): React.JSX.Element {
  const radius = Math.round(size * 0.25)
  // 已保存的项目按 slug 读；选择器预览带上 slug：它是已有项目时主进程去主工作目录里找（本机看板 TK-48）
  const fileSource: Parameters<typeof useFileIconData>[0] =
    isFileIcon(icon) && source ? (source.repoPath === undefined ? { slug } : { slug, repoPath: source.repoPath, path: source.path }) : undefined
  const file = useFileIconData(fileSource)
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
