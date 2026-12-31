import { useCallback, useEffect, useRef, useState } from 'react'
import type { PreflightFixId, PreflightItem } from '@shared/projectPreflight'
import type { TrustTerminalEnd } from '@shared/types'
import { TrustTerminal } from './TrustTerminal'
import { errMsg, PREFLIGHT_ICON, preflightRequestOf, selectedFixes, type NewProjectFormValues } from '../newProjectLogic'

interface Props {
  form: NewProjectFormValues
  disabled: boolean
  /** 预检结果变化（null = 尚无结果 / 路径为空） */
  onItems: (items: PreflightItem[] | null) => void
  /** 远端检查的结果改写「主工作分支」一项 */
  adjust: (items: PreflightItem[]) => PreflightItem[]
  /** 建主工作分支时用的远端选择 */
  remote: { remote?: string; lastFetch?: boolean }
  /** 用户改选已有分支作为主工作分支 */
  onPickMainBranch: (branch: string) => void
}

/** 新建项目预检面板（TK-210）：逐项 ✓/⚠/✗、修复建议，勾选后一键补全（不提交、不推送）。 */
export function PreflightPanel({ form, disabled, onItems, adjust, remote, onPickMainBranch }: Props): React.JSX.Element | null {
  const [raw, setItems] = useState<PreflightItem[] | null>(null)
  const items = raw && adjust(raw)
  const [loading, setLoading] = useState(false)
  const [skipped, setSkipped] = useState<ReadonlySet<PreflightFixId>>(new Set())
  const [base, setBase] = useState<string | undefined>()
  const [applying, setApplying] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  // 「去信任」临时终端打开中（TK-254）
  const [trusting, setTrusting] = useState(false)
  const seq = useRef(0)
  const req = preflightRequestOf(form)
  const key = req ? JSON.stringify(req) : ''

  const run = useCallback(async (): Promise<void> => {
    const r = preflightRequestOf({ ...form })
    const my = ++seq.current
    if (!r) {
      setItems(null)
      onItems(null)
      return
    }
    setLoading(true)
    try {
      const out = await window.flagship.projectPreflight(r)
      if (my !== seq.current) return
      setItems(out)
      onItems(out)
    } catch (e) {
      if (my !== seq.current) return
      setItems(null)
      onItems(null)
      setMessage(`预检失败：${errMsg(e)}`)
    } finally {
      if (my === seq.current) setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  // 输入停顿 500ms 后预检；名称只影响 CLAUDE.md 模板标题，不触发
  useEffect(() => {
    const t = setTimeout(() => void run(), 500)
    return () => clearTimeout(t)
  }, [run])

  if (!req) return null
  const fixable = items?.filter((i) => i.fix) ?? []
  const branchFix = items?.find((i) => i.fix?.id === 'createMainBranch')
  const chosenBase = base ?? branchFix?.fix?.base

  const apply = async (): Promise<void> => {
    if (!items || applying) return
    const fixes = selectedFixes(items, skipped)
    if (fixes.length === 0) return
    setApplying(true)
    setMessage(null)
    try {
      const done = await window.flagship.projectApplyFixes({ ...req, ...remote, fixes, ...(chosenBase ? { base: chosenBase } : {}) })
      setMessage(done.length > 0 ? done.join('；') : '没有需要补全的内容')
      await run()
    } catch (e) {
      setMessage(`补全失败：${errMsg(e)}`)
    } finally {
      setApplying(false)
    }
  }

  const trustEnded = (end: TrustTerminalEnd): void => {
    setTrusting(false)
    setMessage(end.trusted ? '仓库已被 Claude Code 信任' : '没有完成信任（claude 已退出），可以再次点击「去信任」')
    void run()
  }

  const closeTrust = (): void => {
    // 卸载 TrustTerminal 即结束临时进程；关闭前刚接受信任也会在重新预检里体现
    setTrusting(false)
    void run()
  }

  const toggle = (id: PreflightFixId): void =>
    setSkipped((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })

  return (
    <div className="preflight" data-testid="preflight" data-applying={applying ? 'true' : 'false'}>
      <div className="field-head">
        <span>预检{loading ? '（检查中…）' : ''}</span>
        <button type="button" className="btn small" onClick={() => void run()} disabled={disabled || loading || applying}>
          重新检查
        </button>
      </div>
      {items && (
        <ul className="preflight-list">
          {items.map((i) => (
            <li key={i.id} className={`preflight-item ${i.level}`}>
              <span className="preflight-icon" aria-label={i.level}>{PREFLIGHT_ICON[i.level]}</span>
              <div className="preflight-body">
                <div>{i.title}</div>
                {i.detail && <em className="hint">{i.detail}</em>}
                {i.id === 'trust' && i.level === 'error' && !trusting && (
                  <div className="row">
                    <button type="button" className="btn small primary" data-testid="trust-start" onClick={() => { setMessage(null); setTrusting(true) }} disabled={disabled || applying}>
                      去信任
                    </button>
                    <em className="hint">在内置终端里运行 claude，按 Claude Code 的提示确认信任；确认后自动重新检查</em>
                  </div>
                )}
                {i.id === 'trust' && trusting && (
                  <div className="trust-terminal-wrap">
                    <div className="row">
                      <em className="hint">请在下面的终端里按 Claude Code 的提示确认信任此仓库（需要登录时按提示完成）</em>
                      <button type="button" className="btn small" data-testid="trust-close" onClick={closeTrust}>
                        关闭终端
                      </button>
                    </div>
                    <TrustTerminal repoPath={req.repoPath} onEnd={trustEnded} onError={(m) => { setTrusting(false); setMessage(m) }} />
                  </div>
                )}
                {i.fix && (
                  <label className="preflight-fix">
                    <input type="checkbox" checked={!skipped.has(i.fix.id)} onChange={() => toggle(i.fix!.id)} disabled={disabled || applying} />
                    <span>{i.fix.label}</span>
                  </label>
                )}
                {i.fix && !skipped.has(i.fix.id) && i.fix.changes.map((c) => (
                  <em key={c} className="hint">将执行：{c}</em>
                ))}
                {i.fix?.id === 'createMainBranch' && i.alternatives && i.alternatives.length > 0 && (
                  <div className="row preflight-branch">
                    <span>基线</span>
                    <select value={chosenBase} onChange={(e) => setBase(e.target.value)} disabled={disabled || applying}>
                      {i.alternatives.map((b) => <option key={b} value={b}>{b}</option>)}
                    </select>
                    <span>或改选已有分支作主工作分支：</span>
                    <select value="" onChange={(e) => e.target.value && onPickMainBranch(e.target.value)} disabled={disabled || applying}>
                      <option value="">选择…</option>
                      {i.alternatives.map((b) => <option key={b} value={b}>{b}</option>)}
                    </select>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {fixable.length > 0 && (
        <div className="row actions">
          <button type="button" className="btn primary" onClick={() => void apply()} disabled={disabled || applying || selectedFixes(items ?? [], skipped).length === 0}>
            {applying ? '补全中…' : '应用所选补全'}
          </button>
          <em className="hint">只改文件 / 建分支 / 初始化仓库（仅一次空的初始提交），不提交已有文件、不推送</em>
        </div>
      )}
      {message && <em className="hint" role="status">{message}</em>}
    </div>
  )
}
