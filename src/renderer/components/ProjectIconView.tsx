import type { ProjectConfig } from '@shared/types'
import { defaultColorOf, defaultLetterOf, normalizeIcon } from '@shared/projectIcon'
import { PROJECT_ICON_COMPONENTS } from '../projectIcons'

/** 项目图标：圆角方块底色 + 白色图标；没选图标时用名称首字母 + slug 哈希底色。 */
export function ProjectIconView({ project, size = 40 }: { project: Pick<ProjectConfig, 'slug' | 'name' | 'icon'>; size?: number }): React.JSX.Element {
  return <IconTile icon={normalizeIcon(project.icon).icon} slug={project.slug} name={project.name} size={size} />
}

/** 底层方块：icon 缺省时画默认字母图标。 */
export function IconTile({ icon, slug, name, size = 40 }: { icon: { name: string; color: string } | undefined; slug: string; name: string; size?: number }): React.JSX.Element {
  const Glyph = icon ? PROJECT_ICON_COMPONENTS[icon.name] : undefined
  const color = icon?.color ?? defaultColorOf(slug)
  return (
    <span className="project-icon" style={{ width: size, height: size, background: color, borderRadius: Math.round(size * 0.25) }} aria-hidden data-testid="project-icon" data-default={Glyph ? 'false' : 'true'}>
      {Glyph ? <Glyph size={Math.round(size * 0.55)} color="#fff" strokeWidth={2} /> : <span style={{ fontSize: Math.round(size * 0.5) }}>{defaultLetterOf(name, slug)}</span>}
    </span>
  )
}
