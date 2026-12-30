import { DEFAULT_TEST_PATTERNS } from '@shared/review/reviewDiff'
import { EMPTY_TIER_FORM, type FullTestCommandForm, type MergeCheckTierForm, type MergeChecksForm } from '../mergeChecksLogic'

/**
 * 合并前检查编辑器（TK-421）：默认命令、分档（名称 / glob / 命令）、补充说明。
 * 项目设置页与新建项目表单共用；校验与提交由调用方处理（mergeChecksOfForm）。
 */
export function MergeChecksEditor({ value, onChange, disabled, autoRelease }: {
  value: MergeChecksForm
  onChange: (v: MergeChecksForm) => void
  disabled?: boolean
  /** 传了才显示「自动发布」开关（建项目时还谈不上发布）；unavailable = 项目没有发布方式的原因 */
  autoRelease?: { unavailable?: string | undefined }
}): React.JSX.Element {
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
  const setFull = (i: number, p: Partial<FullTestCommandForm>): void => onChange({ ...value, full: value.full.map((c, j) => (j === i ? { ...c, ...p } : c)) })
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
      <div className="field" data-testid="full-test-editor" data-setting-id="fullTest">
        <span className="field-head">
          全量测试（选填：app 在单独的目录里测主工作分支，合并照常进行）
          <button type="button" className="btn small" disabled={disabled} onClick={() => onChange({ ...value, full: [...value.full, { run: '', retry: '' }] })} data-testid="full-test-add">
            添加命令
          </button>
        </span>
        <span className="hint">设了命令后，阶段完成前会自动跑一次，通过后阶段才能完成；也可以在左栏「全量测试」里手动开始。失败的测试会重跑一次：仍失败就建 P0 修复任务，修好前不能发布；重跑通过的算偶发，另建 P2 任务。</span>
        {value.full.map((c, i) => (
          <div key={i} className="merge-tier" data-testid={`full-test-command-${i}`}>
            <div className="merge-tier-head">
              <input className="mono" value={c.run} onChange={(e) => setFull(i, { run: e.target.value })} disabled={disabled} placeholder="命令，例如：yarn test" aria-label={`全量测试第 ${i + 1} 条命令`} />
              <button type="button" className="btn small" disabled={disabled} onClick={() => onChange({ ...value, full: value.full.filter((_, j) => j !== i) })} aria-label={`删除全量测试第 ${i + 1} 条命令`}>
                删除
              </button>
            </div>
            <input className="mono" value={c.retry} onChange={(e) => setFull(i, { retry: e.target.value })} disabled={disabled} placeholder="只重跑失败的（选填），例如：yarn vitest run {files}" aria-label={`全量测试第 ${i + 1} 条的重跑命令`} />
          </div>
        ))}
        {value.full.length > 0 ? (
          <>
            <span className="hint">
              重跑命令里的 <code>{'{files}'}</code> 会换成失败的测试文件，不要加引号；不填就重跑整条命令。
            </span>
            <label className="row">
              <input type="checkbox" checked={value.nightly} onChange={(e) => onChange({ ...value, nightly: e.target.checked })} disabled={disabled} data-testid="full-test-nightly" />
              <span>每晚自动运行</span>
              <input type="time" value={value.nightlyAt} onChange={(e) => onChange({ ...value, nightlyAt: e.target.value })} disabled={disabled || !value.nightly} aria-label="每晚运行的时间" data-testid="full-test-nightly-at" />
            </label>
            {autoRelease ? (
              <>
                <label className="row">
                  <input type="checkbox" checked={value.nightly && value.autoRelease} onChange={(e) => onChange({ ...value, autoRelease: e.target.checked })} disabled={disabled || !value.nightly || (autoRelease.unavailable !== undefined && !value.autoRelease)} data-testid="full-test-auto-release" />
                  <span>每晚全量通过后自动发布</span>
                </label>
                <span className="hint" data-testid="full-test-auto-release-hint">
                  {autoRelease.unavailable ?? '只发布测过的那个提交，版本号加最后一位，按项目的 scripts/release.sh 推送到全部远端，不弹确认框；成功、失败都会通知你。要先打开「每晚自动运行」。'}
                </span>
              </>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  )
}
