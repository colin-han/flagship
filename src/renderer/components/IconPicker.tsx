import { useEffect, useMemo, useState } from 'react'
import { filterIcons, ICON_COLORS, ICON_FILE_EXTS, isFileIcon, validateIconPath, type ProjectIcon } from '@shared/projectIcon'
import { PROJECT_ICON_COMPONENTS } from '../projectIcons'
import { IconTile, useFileIconData } from './ProjectIconView'

interface Props {
  /** 预览用：新项目时 slug / 名称可能还没填完 */
  slug: string
  name: string
  /** 项目仓库路径（"仓库文件"页签读取 / 选择文件用；还没填时该页签提示先填仓库路径） */
  repoPath: string
  value: ProjectIcon | undefined
  onChange: (v: ProjectIcon | undefined) => void
  disabled?: boolean
}

type Tab = 'library' | 'file'

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** "仓库文件"页签：手动输入相对路径 / 文件对话框 / 常见候选一键选择；大小两种尺寸实时预览，读取失败显示原因。 */
function FileTab({ slug, name, repoPath, value, onChange, disabled }: Props): React.JSX.Element {
  const current = isFileIcon(value) ? value.path : ''
  const [text, setText] = useState(current)
  const [problem, setProblem] = useState<string | null>(null)
  const [candidates, setCandidates] = useState<string[]>([])
  const noRepo = repoPath.trim() === ''
  const status = useFileIconData(isFileIcon(value) && !noRepo ? { slug, repoPath, path: value.path } : undefined)

  useEffect(() => {
    if (noRepo) return
    let alive = true
    window.flagship
      .listIconCandidates(slug, repoPath)
      .then((list) => alive && setCandidates(list))
      .catch((e: unknown) => {
        // 读不了（如已有项目的主工作目录还没创建）：说清楚原因，不只是没有候选
        if (!alive) return
        setCandidates([])
        setProblem(errText(e))
      })
    return () => {
      alive = false
    }
  }, [slug, repoPath, noRepo])

  const apply = (raw: string): void => {
    setText(raw)
    if (raw.trim() === '') {
      setProblem(null)
      onChange(undefined)
      return
    }
    const v = validateIconPath(raw)
    if (v.error !== undefined) {
      setProblem(v.error)
      return
    }
    setProblem(null)
    onChange({ kind: 'file', path: v.path })
  }

  const pick = async (): Promise<void> => {
    setProblem(null)
    try {
      const r = await window.flagship.pickIconFile(slug, repoPath)
      if (!r) return
      if ('error' in r) setProblem(r.error)
      else apply(r.path)
    } catch (e) {
      setProblem(errText(e))
    }
  }

  const file = isFileIcon(value) ? value : undefined
  return (
    <div className="icon-file-tab" data-testid="icon-file-tab">
      {noRepo ? <div className="hint">请先填写仓库路径，再选择仓库里的图片文件。</div> : null}
      <div className="icon-file-row">
        <input value={text} onChange={(e) => apply(e.target.value)} placeholder="相对仓库根目录的路径，如 resources/icon.png" aria-label="仓库内图片路径" disabled={disabled || noRepo} aria-invalid={problem !== null} />
        <button type="button" className="btn small" onClick={() => void pick()} disabled={disabled || noRepo}>
          选择文件…
        </button>
      </div>
      <div className="hint">支持 {ICON_FILE_EXTS.join(' / ')}，不超过 2MB，必须位于项目仓库内。</div>
      {problem ? (
        <div className="field-error" role="alert">
          {problem}
        </div>
      ) : null}
      {file ? (
        <div className="icon-file-preview">
          <IconTile icon={file} slug={slug} name={name || slug} size={56} source={noRepo ? undefined : { repoPath, path: file.path }} />
          <IconTile icon={file} slug={slug} name={name || slug} size={24} source={noRepo ? undefined : { repoPath, path: file.path }} />
          {status && !status.ok ? (
            <span className="field-error" role="alert" data-testid="icon-file-reason">
              图标文件不可用，将显示默认图标：{status.reason}
            </span>
          ) : null}
        </div>
      ) : null}
      {candidates.length > 0 ? (
        <div className="icon-candidates" aria-label="常见图标文件">
          {candidates.map((c) => (
            <button type="button" key={c} className={`icon-candidate${file?.path === c ? ' on' : ''}`} onClick={() => apply(c)} disabled={disabled} title={c}>
              {c}
            </button>
          ))}
        </div>
      ) : null}
      {file ? (
        <button type="button" className="btn small" onClick={() => apply('')} disabled={disabled}>
          恢复默认
        </button>
      ) : null}
    </div>
  )
}

/** 项目图标选择器：图标库（中英文搜索、网格、8 种底色）与仓库文件两个页签；实时预览；可清除回到默认图标。 */
export function IconPicker(props: Props): React.JSX.Element {
  const { slug, name, value, onChange, disabled } = props
  const [tab, setTab] = useState<Tab>(isFileIcon(value) ? 'file' : 'library')
  const [query, setQuery] = useState('')
  const matches = useMemo(() => filterIcons(query), [query])
  const lib = value && !isFileIcon(value) ? value : undefined
  const color = lib?.color ?? ICON_COLORS[0]
  return (
    <div className="icon-picker" data-testid="icon-picker">
      <div className="icon-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'library'} className={tab === 'library' ? 'on' : ''} onClick={() => setTab('library')}>
          图标库
        </button>
        <button type="button" role="tab" aria-selected={tab === 'file'} className={tab === 'file' ? 'on' : ''} onClick={() => setTab('file')}>
          仓库文件
        </button>
      </div>
      {tab === 'file' ? (
        <FileTab {...props} />
      ) : (
        <>
          <div className="icon-picker-preview">
            <IconTile icon={value} slug={slug} name={name || slug} size={56} source={isFileIcon(value) && props.repoPath ? { repoPath: props.repoPath, path: value.path } : undefined} />
            <div className="icon-picker-side">
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索图标（如 火箭、database）" aria-label="搜索图标" disabled={disabled} />
              <div className="icon-picker-colors" role="radiogroup" aria-label="底色">
                {ICON_COLORS.map((c) => (
                  <button
                    type="button"
                    key={c}
                    role="radio"
                    aria-checked={lib?.color === c}
                    aria-label={`底色 ${c}`}
                    className={`icon-swatch${lib?.color === c ? ' on' : ''}`}
                    style={{ background: c }}
                    disabled={disabled}
                    onClick={() => onChange({ name: lib?.name ?? matches[0]?.name ?? 'Sailboat', color: c })}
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
              const on = lib?.name === i.name
              return (
                <button type="button" key={i.name} role="option" aria-selected={on} className={`icon-cell${on ? ' on' : ''}`} title={`${i.name} · ${i.keywords.split(' ')[0]}`} disabled={disabled} onClick={() => onChange({ name: i.name, color })}>
                  {Glyph ? <Glyph size={20} /> : null}
                </button>
              )
            })}
            {matches.length === 0 ? <div className="empty-hint">没有匹配的图标</div> : null}
          </div>
        </>
      )}
    </div>
  )
}
