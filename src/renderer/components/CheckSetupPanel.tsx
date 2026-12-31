import { useEffect, useState } from 'react'
import {
  ARCHITECT_SLOW_MS,
  CHECK_ITEMS,
  checkConfigured,
  checkLabel,
  checkLine,
  checkOn,
  subCheckKey,
  subPathOf,
  toggleCheckSwitch,
  type CheckAction,
  type CheckConfig,
  type CheckEntry,
  type CheckItem,
  type CheckKey,
  type CheckSetupView
} from '@shared/checkSetup'
import { switchOn } from '@shared/roleSwitches'
import type { ProjectConfig } from '@shared/types'
import { errMsg } from '../newProjectLogic'
import { useNow } from '../useNow'

const minutes = (now: number, since: string): number => Math.max(0, Math.floor((now - Date.parse(since)) / 60_000))

/** 现在是什么状态，一句话 */
export function checkStatus(cfg: CheckConfig, key: CheckKey, e: CheckEntry | undefined, view: CheckSetupView | null, now: number): string {
  const keep = checkOn(cfg, key) ? '，原来的照常使用' : ''
  switch (e?.stage) {
    case 'configuring': {
      const n = minutes(now, e.since)
      return now - Date.parse(e.since) >= ARCHITECT_SLOW_MS ? `Architect 还没有提交配置（已等 ${n} 分钟）${keep}` : `Architect 正在配置${keep}`
    }
    case 'confirming':
      return `等你确认（${e.request ?? ''}）${keep}`
    case 'trial':
      if (view?.current) return `试跑中（${view.current.n}/${view.current.total}）：${view.current.command}`
      return view?.waiting !== undefined ? `等着试跑：${view.waiting}` : '准备试跑'
    case 'deciding':
      return `试跑完了：命令能跑，有 ${e.tests?.length ?? 0} 个测试没通过，由你决定要不要用`
    case 'failed':
      return `没有配置成：${e.reason ?? ''}${keep}`
    case undefined:
      break
  }
  if (checkOn(cfg, key)) return `已打开：${checkLine(cfg, key)}`
  const path = subPathOf(key)
  if (path !== undefined && cfg.subRepos?.find((r) => r.path === path)?.checks === 'none') return '不需要检查'
  if (checkConfigured(cfg, key) || view?.parked.includes(key)) return '已关闭，命令还留着'
  return path === undefined ? '未配置' : '未配置：改了它的任务会停在待合并'
}

/** 项目设置「合并检查」：每项一个开关、一句说明和当前状态。开关马上生效，不用点保存。 */
export function CheckSetupPanel({ project, locked }: { project: ProjectConfig; locked?: string | undefined }): React.JSX.Element {
  const [view, setView] = useState<CheckSetupView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [askFor, setAskFor] = useState<CheckKey | null>(null)
  const [ask, setAsk] = useState('')
  const [needMerge, setNeedMerge] = useState(false)
  const now = useNow(30_000)
  const { slug } = project
  useEffect(() => {
    let alive = true
    let pushed = false
    const off = window.flagship.onCheckSetup((v) => {
      pushed = true
      setView(v)
    })
    window.flagship.checkSetupView().then((v) => alive && !pushed && setView(v)).catch(() => undefined)
    return () => {
      alive = false
      off()
    }
  }, [slug])

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const off = busy || locked !== undefined
  const toggle = (key: CheckKey, on: boolean): void => {
    if (key === 'verify' && on && !switchOn(project, 'appMerge')) return setNeedMerge(true)
    void run(() => window.flagship.checkSetupSwitch(key, on))
  }
  const act = (key: CheckKey, action: CheckAction): void => void run(() => window.flagship.checkSetupAct(key, action))
  const button = (label: string, onClick: () => void, testId: string): React.JSX.Element => (
    <button type="button" className="btn small" disabled={off} onClick={onClick} data-testid={testId}>
      {label}
    </button>
  )

  const row = (key: CheckKey, hint?: string): React.JSX.Element => {
    const e = view?.entries.find((x) => x.key === key)
    const on = checkOn(project, key)
    // 新项目的合并检查没配置成时仍算打开：关掉它就能合并
    const stuck = key === 'merge' && view?.gate === true
    const asking = e?.open === true && (e.stage !== 'failed' || stuck)
    return (
      <div key={key} className="check-item" data-testid={`check-${key}`} data-stage={e?.stage ?? (on ? 'on' : 'off')}>
        <label className="row">
          <input type="checkbox" role="switch" checked={on || asking} disabled={off} onChange={(ev) => toggle(key, ev.target.checked)} data-testid={`check-${key}-switch`} />
          <span className="check-item-name">{checkLabel(key)}</span>
          {hint ? <span className="hint">{hint}</span> : null}
        </label>
        <div className={`check-item-status${e?.stage === 'failed' ? ' settings-warn' : ''}`} role="status" data-testid={`check-${key}-status`}>
          {checkStatus(project, key, e, view, now)}
        </div>
        {e?.ask ? <div className="hint">你的要求：{e.ask}</div> : null}
        {e?.stage === 'deciding' && e.tests ? (
          <details open>
            <summary>没通过的测试</summary>
            <ul className="mono">
              {e.tests.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          </details>
        ) : null}
        {e?.output ? (
          <details>
            <summary>命令输出</summary>
            <pre className="check-item-output">{e.output}</pre>
          </details>
        ) : null}
        {key === 'verify' && needMerge ? (
          <div className="row" data-testid="check-verify-need-merge">
            <span className="hint">合并前验证由 app 执行，要先打开「app 自动合并」：停用 reviewer，由 app 自己合并。</span>
            {button('一起打开', () => {
              setNeedMerge(false)
              void run(() => window.flagship.checkSetupSwitch('verify', true, { appMerge: true }))
            }, 'check-verify-with-merge')}
            {button('先不用', () => setNeedMerge(false), 'check-verify-skip')}
          </div>
        ) : null}
        {askFor === key ? (
          <div className="row">
            <input value={ask} onChange={(ev) => setAsk(ev.target.value)} maxLength={500} placeholder="可以附一句要求，例如：太慢了，少跑一点" aria-label={`给 Architect 的要求：${checkLabel(key)}`} data-testid={`check-${key}-ask`} />
            {button('通知 Architect', () => {
              setAskFor(null)
              void run(() => window.flagship.checkSetupConfigure(key, ask))
            }, `check-${key}-send`)}
            {button('不用了', () => setAskFor(null), `check-${key}-ask-close`)}
          </div>
        ) : (
          <div className="row check-item-actions">
            {e?.stage === 'deciding' ? button('照样使用', () => act(key, 'open'), `check-${key}-open`) : null}
            {e?.stage === 'deciding' ? button('先不用', () => act(key, 'keep'), `check-${key}-keep`) : null}
            {e?.stage === 'failed' || (e?.stage === 'configuring' && now - Date.parse(e.since) >= ARCHITECT_SLOW_MS) ? button('重新通知 Architect', () => act(key, 'retry'), `check-${key}-retry`) : null}
            {e && e.stage !== 'deciding' && !(e.stage === 'failed' && stuck) ? button(e.stage === 'failed' ? '知道了' : '取消', () => act(key, 'cancel'), `check-${key}-cancel`) : null}
            {!e && key === 'nightly' && on ? button('现在跑一次', () => void run(() => window.flagship.fullTestStart()), 'check-nightly-now') : null}
            {!e && on ? button('让 Architect 重新配置', () => {
              setAsk('')
              setAskFor(key)
            }, `check-${key}-again`) : null}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="check-setup" data-testid="check-setup">
      {view?.gate ? (
        <div className="settings-warn" role="status" data-testid="check-gate">
          合并检查配置好之前，任务可以做，但不能合并。不想要检查的话，关掉「合并检查」就能合并。
        </div>
      ) : null}
      {CHECK_ITEMS.map((i) => row(i.id, i.hint))}
      {(project.subRepos ?? []).map((r) => row(subCheckKey(r.path)))}
      {locked !== undefined ? <div className="hint">{locked}</div> : null}
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  )
}

/** 新建项目：只选要哪几项检查，命令创建后由 Architect 配置。已经填好的照填好的用。 */
export function CheckSwitches({ cfg, value, onChange, disabled }: { cfg: CheckConfig; value: readonly CheckItem[]; onChange: (v: CheckItem[]) => void; disabled?: boolean }): React.JSX.Element {
  return (
    <div className="check-setup" data-testid="new-project-checks">
      {CHECK_ITEMS.map(({ id, label, hint }) => {
        const ready = checkConfigured(cfg, id)
        return (
          <div key={id} className="check-item">
            <label className="row">
              <input type="checkbox" role="switch" checked={ready ? checkOn(cfg, id) : value.includes(id)} disabled={disabled || ready} onChange={(e) => onChange(toggleCheckSwitch(value, id, e.target.checked))} data-testid={`new-check-${id}`} />
              <span className="check-item-name">{label}</span>
              <span className="hint">{hint}</span>
            </label>
            {ready ? <div className="check-item-status">已填好：{checkLine(cfg, id)}</div> : null}
          </div>
        )
      })}
      {value.some((k) => !checkConfigured(cfg, k)) ? <em className="hint">创建后由 Architect 看仓库配置，你确认、试跑通过后生效。{value.includes('merge') && !checkConfigured(cfg, 'merge') ? '合并检查配置好之前，任务可以做，但不能合并。' : ''}{value.includes('verify') && !checkConfigured(cfg, 'verify') ? '合并前验证生效时会一起打开「app 自动合并」。' : ''}</em> : null}
    </div>
  )
}
