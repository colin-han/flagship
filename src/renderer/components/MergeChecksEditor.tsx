import { DEFAULT_TEST_PATTERNS } from '@shared/review/reviewDiff'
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
      <label className="merge-stress" data-testid="merge-checks-stress">
        <span>压力段（选填，每行一条：慢的护栏。上面的命令是轻量段，合并时逐个跑、失败打回；标记了「需要压力段」的任务合并后进入待跑清单，reviewer 空闲时在主工作分支顶端补跑，失败不打回、app 自动建 P0 修复任务；清单没清零或修复任务没完成时不许发布，阶段也不能完成）</span>
        <textarea rows={2} className="mono" value={value.stressCommands} onChange={(e) => onChange({ ...value, stressCommands: e.target.value })} disabled={disabled} data-testid="merge-checks-stress-commands" />
      </label>
      <label>
        <span>补充说明（选填，markdown，如 e2e 的触发条件）</span>
        <textarea rows={3} value={value.notes} onChange={(e) => onChange({ ...value, notes: e.target.value })} disabled={disabled} data-testid="merge-checks-notes" />
      </label>
      <div className="field" data-testid="merge-checks-quick">
        <span className="field-head">小改动直改（选填：Architect 直接改完、请你审查的小改动，由 app 运行这些命令）</span>
        <label>
          <span>直改检查（每行一条，按顺序执行，任一失败就不能合入；不填 = 不检查）</span>
          <textarea rows={2} className="mono" value={value.quickCommands} onChange={(e) => onChange({ ...value, quickCommands: e.target.value })} disabled={disabled} placeholder={'例如：\nyarn eslint {files}\nyarn typecheck'} data-testid="merge-checks-quick-commands" />
        </label>
        <label>
          <span>单元测试命令（改了单元测试时一定运行；不填 = 由 Architect 每次给出）</span>
          <input className="mono" value={value.quickTestCommand} onChange={(e) => onChange({ ...value, quickTestCommand: e.target.value })} disabled={disabled} placeholder="例如：yarn vitest run {files}" data-testid="merge-checks-quick-test" />
        </label>
        <label>
          <span>单元测试文件（glob，每行一条；不填 = 按常见写法识别）</span>
          <textarea rows={2} className="mono" value={value.quickTestFiles} onChange={(e) => onChange({ ...value, quickTestFiles: e.target.value })} disabled={disabled} placeholder={DEFAULT_TEST_PATTERNS.join('\n')} data-testid="merge-checks-quick-files" />
        </label>
        <span className="hint">
          命令里的 <code>{'{files}'}</code> 会换成相关文件：直改检查是全部改动的文件，单元测试命令是改动的测试文件。文件名已转义，不要再加引号。
        </span>
      </div>
    </div>
  )
}
