import { useEffect, useState } from 'react'
import type { JevEvalAvailability, JevEvalModel, JevEvalProgress, JevEvalResult } from '@shared/jevEval'
import { JEV_EVAL_DEFAULT_ROUNDS, JEV_EVAL_DEFAULT_SAMPLES, JEV_EVAL_MAX_ROUNDS, JEV_EVAL_MAX_SAMPLES, JEV_EVAL_MODELS, JEV_EVAL_MODEL_LABEL, JEV_KEY_NAME } from '@shared/jevEval'
import { errMsg } from '../newProjectLogic'
import { Hint, metaOf } from './settingsParts'

/**
 * 实验：Jev 路由离线评测（D-88 / TK-432）。key 经 setEnvSecret 进加密密钥库，界面只显示「已设置 / 未设置」；
 * 评测只针对当前项目，报告写在本机数据目录，不进仓库。
 */
export function JevEvalSettings({ keyPresent }: { keyPresent: boolean }): React.JSX.Element {
  const meta = metaOf('jevEval')
  const [avail, setAvail] = useState<JevEvalAvailability | null | 'none'>(null)
  const [value, setValue] = useState('')
  const [savedOverride, setSaved] = useState<boolean | null>(null)
  const saved = savedOverride ?? keyPresent
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<JevEvalProgress | null>(null)
  const [result, setResult] = useState<JevEvalResult | null>(null)
  const [models, setModels] = useState<JevEvalModel[]>(['jev', 'haiku'])
  const [rounds, setRounds] = useState(String(JEV_EVAL_DEFAULT_ROUNDS))
  const [maxSamples, setMaxSamples] = useState(String(JEV_EVAL_DEFAULT_SAMPLES))
  const clamp = (v: string, def: number, max: number): number => Math.max(1, Math.min(Number.parseInt(v, 10) || def, max))

  useEffect(() => {
    window.flagship.jevEvalAvailability().then(setAvail).catch(() => setAvail('none'))
    return window.flagship.onJevEvalProgress(setProgress)
  }, [])

  const saveKey = async (): Promise<void> => {
    try {
      await window.flagship.setEnvSecret(JEV_KEY_NAME, value)
      setValue('')
      setSaved(value.trim() !== '')
      setMsg({ ok: true, text: value.trim() === '' ? '已清除' : '已加密保存' })
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    }
  }
  const run = async (): Promise<void> => {
    setRunning(true)
    setMsg(null)
    setResult(null)
    setProgress(null)
    try {
      setResult(await window.flagship.jevEvalRun({ models, rounds: clamp(rounds, JEV_EVAL_DEFAULT_ROUNDS, JEV_EVAL_MAX_ROUNDS), maxSamples: clamp(maxSamples, JEV_EVAL_DEFAULT_SAMPLES, JEV_EVAL_MAX_SAMPLES) }))
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) })
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="settings-row" data-setting-id="jevEval" data-testid="jev-eval">
      <span className="settings-label">{meta.label}</span>
      <Hint text={meta.hint ?? ''} />
      <div className="row">
        <span className="mono">{JEV_KEY_NAME}</span>
        <span className={`tag ${saved ? 'tag-ok' : 'tag-missing'}`} data-testid="jev-key-state">
          {saved ? '已设置' : '未设置'}
        </span>
        <input type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Jev API key（留空保存 = 清除）" autoComplete="off" data-testid="jev-key-input" />
        <button type="button" className="btn" onClick={() => void saveKey()} data-testid="jev-key-save">
          保存
        </button>
      </div>
      <div className="hint">{avail === 'none' ? '当前窗口没有打开项目，无法评测。' : avail ? (avail.projectAllowed ? `只评测当前项目「${avail.projectName}」的历史输入。` : `当前项目「${avail.projectName}」不支持评测（只支持 flagship 项目）。`) : '读取中…'}</div>
      <div className="row" data-testid="jev-options">
        {JEV_EVAL_MODELS.map((m) => (
          <label key={m} className="row">
            <input
              type="checkbox"
              checked={models.includes(m)}
              disabled={running}
              data-testid={`jev-model-${m}`}
              onChange={(e) => setModels(e.target.checked ? [...models, m] : models.filter((x) => x !== m))}
            />
            {JEV_EVAL_MODEL_LABEL[m]}
          </label>
        ))}
        <label className="row">
          重复次数
          <input value={rounds} onChange={(e) => setRounds(e.target.value)} inputMode="numeric" disabled={running} style={{ width: 48 }} data-testid="jev-rounds" />
        </label>
        <label className="row">
          最多样本
          <input value={maxSamples} onChange={(e) => setMaxSamples(e.target.value)} inputMode="numeric" disabled={running} style={{ width: 64 }} data-testid="jev-max-samples" />
        </label>
      </div>
      <div className="hint">每个模型对最近的历史输入各跑「重复次数」轮（上限 {JEV_EVAL_MAX_ROUNDS}）；Jev 需要上面的 key，Haiku 用本机 claude 的登录，会产生少量费用，报告里有统计。</div>
      <div className="row">
        <button type="button" className="btn" disabled={running || models.length === 0 || avail === null || avail === 'none' || !avail.projectAllowed} onClick={() => void run()} data-testid="jev-run">
          运行路由离线评测
        </button>
        {running ? (
          <button type="button" className="btn" onClick={() => void window.flagship.jevEvalCancel()} data-testid="jev-cancel">
            取消
          </button>
        ) : null}
        {running && progress ? <span className="hint">{progress.done} / {progress.total}</span> : null}
      </div>
      {msg ? <div className={`hint ${msg.ok ? '' : 'error'}`}>{msg.text}</div> : null}
      {result ? (
        <div className="hint" data-testid="jev-result" style={{ whiteSpace: 'pre-wrap' }}>
          {result.summary}
          {'\n'}报告：<code className="mono">{result.reportPath}</code>{' '}
          <button type="button" className="btn" data-testid="jev-open-report" onClick={() => void window.flagship.jevEvalOpenReport(result.reportPath).catch((e) => setMsg({ ok: false, text: errMsg(e) }))}>
            打开报告
          </button>
        </div>
      ) : null}
    </div>
  )
}
