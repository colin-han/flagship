import { useMemo, useState } from 'react'
import { filterIcons, ICON_COLORS } from '@shared/projectIcon'
import { PROJECT_ICON_COMPONENTS } from '../projectIcons'
import { IconTile } from './ProjectIconView'

interface Props {
  /** 预览用：新项目时 slug / 名称可能还没填完 */
  slug: string
  name: string
  value: { name: string; color: string } | undefined
  onChange: (v: { name: string; color: string } | undefined) => void
  disabled?: boolean
}

/** 项目图标选择器：搜索（中英文关键词）、图标网格、8 种底色、实时预览；可清除回到默认图标。 */
export function IconPicker({ slug, name, value, onChange, disabled }: Props): React.JSX.Element {
  const [query, setQuery] = useState('')
  const matches = useMemo(() => filterIcons(query), [query])
  const color = value?.color ?? ICON_COLORS[0]
  return (
    <div className="icon-picker" data-testid="icon-picker">
      <div className="icon-picker-preview">
        <IconTile icon={value} slug={slug} name={name || slug} size={56} />
        <div className="icon-picker-side">
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索图标（如 火箭、database）" aria-label="搜索图标" disabled={disabled} />
          <div className="icon-picker-colors" role="radiogroup" aria-label="底色">
            {ICON_COLORS.map((c) => (
              <button
                type="button"
                key={c}
                role="radio"
                aria-checked={value?.color === c}
                aria-label={`底色 ${c}`}
                className={`icon-swatch${value?.color === c ? ' on' : ''}`}
                style={{ background: c }}
                disabled={disabled}
                onClick={() => onChange({ name: value?.name ?? matches[0]?.name ?? 'Sailboat', color: c })}
              />
            ))}
          </div>
        </div>
        {value ? (
          <button type="button" className="btn small" onClick={() => onChange(undefined)} disabled={disabled} title="清除后用名称首字母自动生成">
            恢复默认
          </button>
        ) : null}
      </div>
      <div className="icon-grid" role="listbox" aria-label="图标库">
        {matches.map((i) => {
          const Glyph = PROJECT_ICON_COMPONENTS[i.name]
          const on = value?.name === i.name
          return (
            <button type="button" key={i.name} role="option" aria-selected={on} className={`icon-cell${on ? ' on' : ''}`} title={`${i.name} · ${i.keywords.split(' ')[0]}`} disabled={disabled} onClick={() => onChange({ name: i.name, color })}>
              {Glyph ? <Glyph size={20} /> : null}
            </button>
          )
        })}
        {matches.length === 0 ? <div className="empty-hint">没有匹配的图标</div> : null}
      </div>
    </div>
  )
}
