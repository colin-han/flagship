import { useState } from 'react'
import { baseChoicesOf, defaultBaseOf, type BranchConfirm } from '../newProjectLogic'

/**
 * 「主工作分支不存在，是否创建」确认框（新建项目表单与建项目助手共用，TK-519）：
 * 下拉框选「从哪个分支创建」，默认建议基线（develop → main → master → 当前分支），不再写死 main；
 * 仓库没有本地分支（游离 HEAD）时只有「当前 HEAD 提交」。
 */
export function BaseBranchConfirm({ confirm, submitting, onConfirm, onCancel }: { confirm: BranchConfirm; submitting: boolean; onConfirm: (base: string) => void; onCancel: () => void }): React.JSX.Element {
  const choices = baseChoicesOf(confirm)
  const [base, setBase] = useState(defaultBaseOf(confirm))
  return (
    <div className="form-error" role="alertdialog" data-testid="base-branch-confirm">
      <p>
        主工作分支 <code>{confirm.branch}</code> 不存在。是否创建该分支？
      </p>
      <label className="base-branch-pick">
        <span>从哪个分支创建</span>
        <select value={base} onChange={(e) => setBase(e.target.value)} disabled={submitting} data-testid="base-branch-select">
          {choices.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      <div className="row actions">
        <button type="button" className="btn primary" onClick={() => onConfirm(base)} disabled={submitting} data-testid="base-branch-create">
          创建分支并继续
        </button>
        <button type="button" className="btn" onClick={onCancel} disabled={submitting}>
          取消
        </button>
      </div>
    </div>
  )
}
