import { createContext, useContext, useEffect, useState } from 'react'
import { AGENT_GRANT_TTL_MS, AGENT_REQUEST_STATUS_LABEL, AGENT_REQUEST_TTL_MS, type AgentGrant, type AgentOp, type AgentRequest } from '@shared/agentControl'
import { agentChangeView, type AgentDiffLine } from '@shared/agentDiff'
import type { FlagshipEvent } from '@shared/types'
import { errMsg } from '../newProjectLogic'
import { useAgentRequests } from '../useAgentRequests'
import { useNow } from '../useNow'

function DiffColumn({ label, lines, side }: { label: string; lines: readonly AgentDiffLine[]; side: 'before' | 'after' }): React.JSX.Element {
  return (
    <div className={`agent-diff-col agent-diff-${side}`}>
      <div className="agent-diff-col-label">{label}</div>
      <pre className="agent-diff-text">
        {lines.map((l, i) => (
          <span key={i} className={l.mark ? `agent-diff-line agent-diff-line-${l.mark}` : 'agent-diff-line'}>
            {l.text === '' ? ' ' : l.text}
          </span>
        ))}
      </pre>
    </div>
  )
}

/**
 * 改动对照（弹窗与时间线卡片共用）：每个改动字段一组，上面「对象 · 字段」，下面左栏改前、右栏改后（等宽）；
 * 字符串保留换行并做行级差异高亮，对象值按 key 拆开只列有变化的项，没变的 key 折叠成「未变：…」；密钥只显示是否设置。
 */
export function AgentDiffView({ ops }: { ops: readonly AgentOp[] }): React.JSX.Element {
  const { changes, unchanged } = agentChangeView(ops)
  return (
    <div className="agent-diff" data-testid="agent-diff">
      {changes.map((c) => (
        <div key={c.key} className={`agent-change${c.warn ? ' agent-diff-warn' : ''}`} data-testid="agent-change" data-warn={c.warn ? 'true' : undefined}>
          <div className="agent-change-title">
            {c.warn ? '⚠ ' : ''}
            {c.title}
          </div>
          <div className="agent-diff-cols">
            <DiffColumn label="改前" lines={c.before} side="before" />
            <DiffColumn label="改后" lines={c.after} side="after" />
          </div>
        </div>
      ))}
      {unchanged.map((u) => (
        <div key={`${u.title}-unchanged`} className="hint agent-unchanged" data-testid="agent-unchanged">
          {u.title} 未变：{u.keys.join('、')}
        </div>
      ))}
    </div>
  )
}

function InfoRow({ title, children, testId }: { title: string; children: React.ReactNode; testId?: string }): React.JSX.Element {
  return (
    <div className="agent-info-row">
      <span className="agent-info-title">{title}：</span>
      <span className="agent-info-value" data-testid={testId}>
        {children}
      </span>
    </div>
  )
}

export function LevelTag({ level }: { level: AgentRequest['level'] }): React.JSX.Element {
  return <span className={`tag agent-level agent-level-${level.toLowerCase()}`}>{level === 'R2' ? 'R2 高风险' : 'R1 本项目、可逆'}</span>
}

/**
 * agent 操控的确认弹窗（D-67 / TK-356）：显示在请求所属项目的窗口里，多个待确认请求排队逐个处理。
 * 调用者、工具、级别（R2 红色）、目标项目、逐字段 diff、理由；「允许 / 拒绝」可附备注；R1 可勾选 30 分钟内同类免确认。
 */
export function AgentConfirmDialog(): React.JSX.Element | null {
  const requests = useAgentRequests()
  const now = useNow(30_000)
  const pending = requests.filter((r) => r.status === 'pending').sort((a, b) => a.seq - b.seq)
  const req = pending[0]
  const [note, setNote] = useState('')
  const [grant, setGrant] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 换了一个请求：清空备注、勾选与错误（渲染期调整 state）
  const [seen, setSeen] = useState('')
  if ((req?.id ?? '') !== seen) {
    setSeen(req?.id ?? '')
    setNote('')
    setGrant(false)
    setError(null)
  }
  if (!req) return null

  const decide = async (approve: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const n = note.trim()
      await window.flagship.agentRequestDecide(req.id, { approve, ...(n ? { note: n } : {}), ...(approve && grant && req.level === 'R1' ? { grant: true } : {}) })
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const minutesLeft = Math.min(Math.round(AGENT_REQUEST_TTL_MS / 60_000), Math.max(0, Math.ceil((Date.parse(req.expiresAt) - now) / 60_000)))

  return (
    <div className="modal-backdrop agent-confirm-backdrop" role="presentation">
      <div className={`modal agent-confirm${req.level === 'R2' ? ' agent-confirm-r2' : ''}`} role="dialog" aria-modal="true" aria-label={`agent 请求确认 ${req.id}`} data-testid="agent-confirm" data-level={req.level}>
        <h3>
          agent 请求确认 · {req.id} <LevelTag level={req.level} />
        </h3>
        {req.summary ? (
          <p className="agent-summary" data-testid="agent-summary">
            {req.summary}
          </p>
        ) : null}
        <div className="agent-info">
          <InfoRow title="调用者">{req.callerLabel}</InfoRow>
          <InfoRow title="工具">
            <span className="mono">{req.tool}</span>
          </InfoRow>
          <InfoRow title="目标项目">{req.projectName}</InfoRow>
          <InfoRow title="风险级别">{req.level === 'R2' ? 'R2 高风险' : 'R1 本项目、可逆'}</InfoRow>
          <InfoRow title="理由" testId="agent-reason">
            {req.reason}
          </InfoRow>
        </div>
        {req.summary ? (
          <details className="agent-card-details" data-testid="agent-commands">
            <summary>查看要执行的命令</summary>
            <AgentDiffView ops={req.ops} />
          </details>
        ) : (
          <AgentDiffView ops={req.ops} />
        )}
        <p className="hint">
          {req.summary && req.tool === 'flagship_project_update' ? '允许后 app 先试跑一次，跑得起来才生效，在那之前设置不变；' : '允许后由 app 执行；'}执行前会核对「改前」值，目标已被改动时作废。{minutesLeft} 分钟内不处理将自动作废。
          {pending.length > 1 ? ` 之后还有 ${pending.length - 1} 个请求待确认。` : ''}
        </p>
        <label className="form-field">
          备注（可选，会告诉 agent）
          <textarea value={note} onChange={(e) => setNote(e.target.value)} disabled={busy} rows={2} data-testid="agent-note" />
        </label>
        {req.level === 'R1' ? (
          <label className="row">
            <input type="checkbox" checked={grant} onChange={(e) => setGrant(e.target.checked)} disabled={busy} data-testid="agent-grant" />
            <span>
              本会话 {Math.round(AGENT_GRANT_TTL_MS / 60_000)} 分钟内同类操作（{req.tool}）不再确认
            </span>
          </label>
        ) : null}
        {error ? <div className="form-error">{error}</div> : null}
        <div className="row actions">
          <button type="button" className={`btn ${req.level === 'R2' ? 'danger' : 'primary'}`} disabled={busy} onClick={() => void decide(true)} data-testid="agent-approve">
            允许
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void decide(false)} data-testid="agent-reject">
            拒绝
          </button>
        </div>
      </div>
    </div>
  )
}

/** 时间线卡片读取请求的当前状态（主入口顶层读一次，卡片共用） */
export const AgentRequestsCtx = createContext<readonly AgentRequest[]>([])

/** 时间线上的请求卡片（kind = agent_request）：状态随请求实时变化（待确认 / 已允许并执行 / 拒绝 / 作废 / 失败） */
export function AgentRequestCard({ event }: { event: FlagshipEvent }): React.JSX.Element {
  const req = useContext(AgentRequestsCtx).find((r) => r.id === event.ref)
  if (!req) return <div className="event-text">{event.text}</div>
  const detail = req.status === 'failed' ? req.error : req.status === 'stale' ? req.result : req.note ? `备注：${req.note}` : undefined
  return (
    <div className="agent-card" data-testid="agent-card" data-status={req.status}>
      <div className="agent-card-head">
        <span className={`tag agent-status-${req.status}`} data-testid="agent-card-status">
          {req.held ? '已允许' : AGENT_REQUEST_STATUS_LABEL[req.status]}
        </span>
        <LevelTag level={req.level} />
        <span className="mono">{req.tool}</span>
        {req.viaGrant ? <span className="hint">免确认：沿用 {req.viaGrant} 的授权</span> : null}
      </div>
      <ul className="agent-card-summary" data-testid="agent-card-summary">
        {req.ops.map((op) => (
          <li key={`${op.target}.${op.field}`}>
            {op.warn ? '⚠ ' : ''}
            {op.targetLabel} · {op.fieldLabel} 已修改
          </li>
        ))}
      </ul>
      <details className="agent-card-details">
        <summary>查看改动对照</summary>
        <AgentDiffView ops={req.ops} />
      </details>
      {req.summary ? <div>{req.summary}</div> : null}
      <div className="hint">理由：{req.reason}</div>
      {req.held ? <div className="hint">{req.held}</div> : null}
      {detail ? <div className="hint">{detail}</div> : null}
    </div>
  )
}

/** 设置页：本项目当前有效的 R1 免确认授权，可撤销（TK-356）。窗口没有打开项目时不显示。 */
export function AgentGrantList(): React.JSX.Element {
  const [grants, setGrants] = useState<AgentGrant[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    const load = (): void => {
      window.flagship
        .agentGrantList()
        .then((g) => alive && setGrants(g))
        .catch(() => alive && setGrants(null))
    }
    load()
    const off = window.flagship.onAgentRequestsChanged(load)
    return () => {
      alive = false
      off()
    }
  }, [])
  if (grants === null) return <span className="hint">打开项目后可查看</span>
  if (grants.length === 0) return <span className="hint" data-testid="agent-grants-empty">（没有生效中的授权）</span>
  const revoke = async (g: AgentGrant): Promise<void> => {
    setError(null)
    try {
      await window.flagship.agentGrantRevoke(g.session, g.tool)
    } catch (e) {
      setError(errMsg(e))
    }
  }
  return (
    <div className="agent-grants" data-testid="agent-grants">
      {grants.map((g) => (
        <div key={`${g.session}/${g.tool}`} className="agent-grant-row">
          <span>{g.sessionLabel}</span>
          <span className="mono">{g.tool}</span>
          <span className="hint">
            来自 {g.from}，到 {new Date(g.expiresAt).toLocaleTimeString()} 失效
          </span>
          <button type="button" className="btn small" onClick={() => void revoke(g)} data-testid="agent-grant-revoke">
            撤销
          </button>
        </div>
      ))}
      {error ? <em className="field-error">{error}</em> : null}
    </div>
  )
}
