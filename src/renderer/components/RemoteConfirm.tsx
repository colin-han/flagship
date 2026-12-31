import type { RemoteAsk } from '../newProjectLogic'

/** 创建时连不上主仓库的远端，或要选用哪个远端（建项目助手的预览用） */
export function RemoteConfirm({ ask, submitting, onPick, onCancel }: { ask: RemoteAsk; submitting: boolean; onPick: (o: { remote?: string; lastFetch?: string[] }) => void; onCancel: () => void }): React.JSX.Element {
  return (
    <div className="form-error" role="alertdialog" data-testid="remote-confirm">
      <p>{ask.message}</p>
      <div className="row actions">
        {ask.remotes ? ask.remotes.map((r) => <button key={r} type="button" className="btn" disabled={submitting} onClick={() => onPick({ remote: r })}>用 {r}</button>) : (
          <>
            <button type="button" className="btn primary" disabled={submitting} onClick={() => onPick({})}>重试</button>
            <button type="button" className="btn" disabled={submitting} onClick={() => onPick({ lastFetch: ['.'] })}>按上次拉取的结果继续</button>
          </>
        )}
        <button type="button" className="btn" disabled={submitting} onClick={onCancel}>取消</button>
      </div>
    </div>
  )
}
