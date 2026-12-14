import type { ReactNode } from 'react'

/** 设置页共享外壳（TK-328）：分区导航、未保存状态、固定保存栏、危险操作区。样式见 styles/ 下 settings-project 文件的 settings-kit 段落。 */

export interface SettingsNavSection<T extends string> {
  id: T
  title: string
}

/** 左侧分区导航：有未保存修改的分区显示小圆点，danger 分区标红。 */
export function SettingsSectionNav<T extends string>({
  sections,
  active,
  onSelect,
  dirty,
  dangerId,
  label = '设置分区',
  testIdPrefix
}: {
  sections: ReadonlyArray<SettingsNavSection<T>>
  active: T
  onSelect: (id: T) => void
  dirty?: ReadonlySet<T>
  dangerId?: T
  label?: string
  testIdPrefix?: string
}): React.JSX.Element {
  return (
    <nav className="settings-nav" aria-label={label}>
      {sections.map((s) => (
        <button
          key={s.id}
          type="button"
          className={`settings-nav-item${active === s.id ? ' active' : ''}${dangerId === s.id ? ' danger' : ''}`}
          aria-current={active === s.id ? 'page' : undefined}
          data-testid={testIdPrefix ? `${testIdPrefix}${s.id}` : undefined}
          onClick={() => onSelect(s.id)}
        >
          {s.title}
          {dirty?.has(s.id) ? <span className="settings-nav-dot" aria-hidden="true" title="有未提交的修改" /> : null}
        </button>
      ))}
    </nav>
  )
}

/** “● 未保存 / ✓ 已保存”状态标记（与会话「模型与运行」表单一致）；count 给出时显示“● n 项未保存”。 */
export function DirtyState({ dirty, count }: { dirty: boolean; count?: number }): React.JSX.Element {
  return (
    <span className={`save-state ${dirty ? 'dirty' : 'saved'}`} data-testid="save-state" role="status">
      {dirty ? (count !== undefined ? `● ${count} 项未保存` : '● 未保存') : '✓ 已保存'}
    </span>
  )
}

/** 底部固定保存栏：未保存计数 + 放弃 + 保存（submit，需放在 <form> 内）；problem / error 优先显示。 */
export function SettingsSaveBar({
  count,
  saving,
  problem,
  error,
  canSave,
  onDiscard
}: {
  count: number
  saving: boolean
  problem?: string | null
  error?: string | null
  canSave: boolean
  onDiscard: () => void
}): React.JSX.Element {
  return (
    <footer className={`settings-savebar${count > 0 ? ' dirty' : ''}`}>
      <span className="settings-savebar-state">
        {problem ? <span className="field-error">{problem}</span> : null}
        {error ? (
          <span className="form-error" role="alert">
            {error}
          </span>
        ) : null}
        {!problem && !error ? <DirtyState dirty={count > 0} count={count} /> : null}
      </span>
      <button type="button" className="btn" onClick={onDiscard} disabled={saving || count === 0}>
        放弃修改
      </button>
      <button type="submit" className="btn primary" disabled={saving || !canSave}>
        {saving ? '保存中…' : '保存'}
      </button>
    </footer>
  )
}

/** 独立的危险操作区：红色边框与标题；这里的操作立即生效，不进入保存栏。 */
export function DangerZone({ title = '危险操作', testId, children }: { title?: string; testId?: string; children: ReactNode }): React.JSX.Element {
  return (
    <section className="settings-section danger-zone" data-testid={testId} aria-label={title}>
      <h3 className="danger-title">{title}</h3>
      <p className="hint">这些操作立即生效，不经过底部保存栏。</p>
      {children}
    </section>
  )
}
