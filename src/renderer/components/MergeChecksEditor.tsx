import { EMPTY_TIER_FORM, type MergeCheckTierForm, type MergeChecksForm } from '../mergeChecksLogic'

/**
 * 合并前检查编辑器（TK-421）：默认命令、分档（名称 / glob / 命令）、补充说明。
 * 项目设置页与新建项目表单共用；校验与提交由调用方处理（mergeChecksOfForm）。
 */
export function MergeChecksEditor({ value, onChange, disabled }: { value: MergeChecksForm; onChange: (v: MergeChecksForm) => void; disabled?: boolean }): React.JSX.Element {
  const setTier = (i: number, p: Partial<MergeCheckTierForm>): void => {
    onChange({ ...value, tiers: value.tiers.map((t, j) => (j === i ? { ...t, ...p } : t)) })
  }
  const removeTier = (i: number): void => onChange({ ...value, tiers: value.tiers.filter((_, j) => j !== i) })
  const moveTier = (i: number, d: -1 | 1): void => {
    const j = i + d
    if (j < 0 || j >= value.tiers.length) return
    const tiers = [...value.tiers]
    const [t] = tiers.splice(i, 1)
    if (t) tiers.splice(j, 0, t)
    onChange({ ...value, tiers })
  }
  return (
    <div className="merge-checks" data-testid="merge-checks-editor">
      <label>
        <span>默认命令（每行一条，按顺序执行，任一失败即打回）</span>
        <textarea
          rows={4}
          className="mono"
          value={value.commands}
          onChange={(e) => onChange({ ...value, commands: e.target.value })}
          disabled={disabled}
          placeholder={'例如：\nyarn install --immutable\nyarn lint\nyarn test'}
          data-testid="merge-checks-commands"
        />
      </label>
      <div className="field">
        <span className="field-head">
          分档（选填：改动文件全部命中某档的规则时，改用这一档的命令）
          <button type="button" className="btn small" disabled={disabled} onClick={() => onChange({ ...value, tiers: [...value.tiers, { ...EMPTY_TIER_FORM }] })} data-testid="merge-checks-add-tier">
            添加分档
          </button>
        </span>
        {value.tiers.map((t, i) => (
          <div key={i} className="merge-tier" data-testid={`merge-tier-${i}`}>
            <div className="merge-tier-head">
              <input value={t.name} onChange={(e) => setTier(i, { name: e.target.value })} disabled={disabled} placeholder="档名，如 docs-only" aria-label={`分档 ${i + 1} 名称`} />
              <button type="button" className="btn small" disabled={disabled || i === 0} onClick={() => moveTier(i, -1)} aria-label={`分档 ${i + 1} 上移`}>
                ↑
              </button>
              <button type="button" className="btn small" disabled={disabled || i === value.tiers.length - 1} onClick={() => moveTier(i, 1)} aria-label={`分档 ${i + 1} 下移`}>
                ↓
              </button>
              <button type="button" className="btn small" disabled={disabled} onClick={() => removeTier(i)} aria-label={`删除分档 ${i + 1}`}>
                删除
              </button>
            </div>
            <div className="merge-tier-body">
              <label>
                <span>匹配规则（glob，每行一条）</span>
                <textarea rows={3} className="mono" value={t.when} onChange={(e) => setTier(i, { when: e.target.value })} disabled={disabled} placeholder={'docs/**\n**/*.md'} aria-label={`分档 ${i + 1} 匹配规则`} />
              </label>
              <label>
                <span>命令（每行一条；留空 = 不跑检查直接合并）</span>
                <textarea rows={3} className="mono" value={t.commands} onChange={(e) => setTier(i, { commands: e.target.value })} disabled={disabled} aria-label={`分档 ${i + 1} 命令`} />
              </label>
            </div>
          </div>
        ))}
      </div>
      <div className="field merge-batch" data-testid="merge-checks-batch">
        <span className="field-head">批量检查（选填：一批只跑一次的慢检查，如 e2e）</span>
        <p className="hint">待合并任务 ≥2 时，各任务逐个合并（上面的检查逐个跑、失败逐个打回），全部合完后在主工作分支顶端只跑一次这里的命令；失败不打回，app 自动建 P0 修复任务，修复前拒绝发布。只有 1 个待合并任务时，命中触发规则就在合并前跑，失败照常打回。</p>
        <div className="merge-tier-body">
          <label>
            <span>命令（每行一条）</span>
            <textarea rows={2} className="mono" value={value.batchCommands} onChange={(e) => onChange({ ...value, batchCommands: e.target.value })} disabled={disabled} placeholder="yarn e2e" data-testid="merge-checks-batch-commands" />
          </label>
          <label>
            <span>触发规则（glob，每行一条；改动文件任一命中才需要跑；留空 = 每个任务都需要）</span>
            <textarea rows={2} className="mono" value={value.batchWhen} onChange={(e) => onChange({ ...value, batchWhen: e.target.value })} disabled={disabled} placeholder={'src/renderer/**\nsrc/preload/**'} data-testid="merge-checks-batch-when" />
          </label>
        </div>
      </div>
      <label>
        <span>补充说明（选填，markdown，如 e2e 的触发条件）</span>
        <textarea rows={3} value={value.notes} onChange={(e) => onChange({ ...value, notes: e.target.value })} disabled={disabled} data-testid="merge-checks-notes" />
      </label>
    </div>
  )
}
