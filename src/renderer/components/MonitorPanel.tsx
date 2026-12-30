import { useEffect, useState } from 'react'
import type { MonitorDetail, MonitorFileKind } from '@shared/monitor'
import { DISPLAY_NAME_MAX, validateDisplayName } from '@shared/workerIdentity'
import { useOtherDisplayNames } from '../useNames'
import { useStore } from '../store'
import { useRestartBlocker } from '../useRestartBlocker'
import { CUSTOM_MODEL, MODEL_PRESETS, resolveModel, sessionConfigOf, sessionDetailSections } from '../workerForm'
import { diffPreview, formatVersion, parseThrottle, tasksByBatch, monitorState, MONITOR_INSTRUCTIONS_EXAMPLE, MONITOR_SCRIPT_EXAMPLE, type ThrottleInput } from '../monitorLogic'
import { Markdown } from './Markdown'
import { RefText } from './RefText'
import { monitorRef } from './labels'
import { WorkerConfigForm, type WorkerConfigValue } from './WorkerConfigForm'
import { CreatedTasksSection } from './CreatedTasksSection'
import { DrawerTabBar, EffectTag, useDrawerTab, useOpensChat, type DrawerTab } from './DrawerTabs'
import { ObjectChat } from './ObjectChat'
import { MemoryPanel } from './MemoryPanel'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const fmtTime = (ms: number | undefined): string => (ms === undefined ? '—' : new Date(ms).toLocaleString())
const KIND_LABEL: Record<MonitorFileKind, string> = { script: '脚本', instructions: '处理要求' }

function TaskChips({ ids }: { ids: string[] }): React.JSX.Element {
  const openDetail = useStore((st) => st.openDetail)
  return (
    <>
      {ids.map((id) => (
        <button key={id} type="button" className="link-btn" onClick={() => openDetail(id)}>
          {id}
        </button>
      ))}
    </>
  )
}

/** 历史版本行：展开看与当前内容的 diff，可回退到该版本（二次确认）。 */
function HistoryRow({ name, kind, version, current, busy, onRevert }: { name: string; kind: MonitorFileKind; version: string; current: string; busy: boolean; onRevert(): void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [old, setOld] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(false)
  const toggle = (): void => {
    const next = !open
    setOpen(next)
    if (next && old === null) {
      window.flagship
        .readMonitorHistory(name, kind, version)
        .then(setOld)
        .catch((e: unknown) => setErr(`读取历史版本失败：${errMsg(e)}`))
    }
  }
  const lines = old === null ? [] : diffPreview(old, current)
  return (
    <li className="wh-row">
      <div className="wh-head">
        <span className="sch-res">{KIND_LABEL[kind]}</span> <span className="mono">{formatVersion(version)}</span>
        <button type="button" className="link-btn" aria-expanded={open} onClick={toggle}>
          {open ? '收起 diff' : '查看 diff'}
        </button>
        {confirm ? (
          <span className="confirm-bar">
            <span>回退到此版本？当前内容会进历史。</span>
            <button
              type="button"
              className="btn small danger"
              disabled={busy}
              onClick={() => {
                setConfirm(false)
                onRevert()
              }}
            >
              确认回退
            </button>
            <button type="button" className="btn small" onClick={() => setConfirm(false)}>
              取消
            </button>
          </span>
        ) : (
          <button type="button" className="link-btn" disabled={busy} onClick={() => setConfirm(true)}>
            回退到此版本
          </button>
        )}
      </div>
      {open ? (
        err ? (
          <div className="composer-error">{err}</div>
        ) : old === null ? (
          <div className="empty-hint">加载中…</div>
        ) : lines.length === 0 ? (
          <div className="empty-hint">与当前内容相同</div>
        ) : (
          <pre className="wh-diff" aria-label="旧版本与当前内容的差异（-：旧版本有、当前没有；+：当前新增）">
            {lines.map((l, i) => (
              <div key={i} className={`wh-line ${l.type === '+' ? 'add' : l.type === '-' ? 'del' : 'ctx'}`}>
                {l.type === '…' ? l.text : `${l.type} ${l.text}`}
              </div>
            ))}
          </pre>
        )
      ) : null}
    </li>
  )
}

/** Monitor 的「会话」分区（TK-282，D-52）：复用 agent 的模型 / Model Provider / context 表单（含 Profile 槽位），附会话操作。 */
function MonitorSessionSection({ role, sessionName, archived }: { role: string; sessionName: string; archived: boolean }): React.JSX.Element {
  const select = useStore((st) => st.select)
  const closeDetail = useStore((st) => st.closeDetail)
  const sessionAction = useStore((st) => st.sessionAction)
  const session = useStore((st) => st.sessions.find((s) => s.name === sessionName))
  const project = useStore((st) => st.projects.find((p) => p.slug === st.currentSlug))
  const config = sessionConfigOf(project, role)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingRestart, setPendingRestart] = useState(false)
  const sections = sessionDetailSections(config)

  const save = async (v: WorkerConfigValue): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const patch = {
        ...(v.model !== config?.model ? { model: v.model } : {}),
        ...(v.modelProvider !== config?.modelProvider ? { modelProvider: v.modelProvider } : {}),
        ...((v.contextLimit ?? null) !== (config?.contextLimit ?? null) ? { contextLimit: v.contextLimit ?? null } : {}),
        ...((v.profileSlot ?? null) !== (config?.profileSlot ?? null) ? { profileSlot: v.profileSlot ?? null } : {})
      }
      const { running } = await window.flagship.updateSession(role, patch)
      setPendingRestart(running)
    } catch (e) {
      setError(`保存失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  if (!session || !config) return <div className="empty-hint">Monitor 的会话不存在或已停止</div>
  return (
    <div className="drawer-scroll">
      <section className="drawer-section">
        <h4>
          会话配置 <EffectTag kind="restart" />
        </h4>
        <WorkerConfigForm
          key={`${config.model}|${config.modelProvider}|${config.contextLimit ?? ''}|${config.profileSlot ?? ''}`}
          initial={{
            model: config.model,
            modelProvider: config.modelProvider,
            ...(config.contextLimit !== undefined ? { contextLimit: config.contextLimit } : {}),
            ...(config.profileSlot ? { profileSlot: config.profileSlot } : {})
          }}
          hideTier={!sections.tier}
          submitLabel="保存配置"
          busy={busy}
          requireChange
          onSubmit={(v) => void save(v)}
        />
        {pendingRestart ? (
          <div className="hint">
            配置已保存，会话正在运行，重启后生效；改了模型 / Model Provider 时，重启会以新会话启动、丢弃旧上下文。{' '}
            <button
              type="button"
              className="btn small"
              onClick={() => {
                setPendingRestart(false)
                void sessionAction(role, 'restart')
              }}
            >
              立即重启
            </button>
          </div>
        ) : null}
        {error ? <div className="composer-error">{error}</div> : null}
      </section>
      <section className="drawer-section">
        <h4>会话操作</h4>
        <div className="sch-actions">
          <button
            type="button"
            className="btn small"
            onClick={() => {
              select(sessionName)
              closeDetail()
            }}
          >
            打开会话
          </button>
          <button type="button" className="btn small" disabled={archived} onClick={() => void sessionAction(role, 'restart')}>
            重启会话
          </button>
        </div>
        <p className="hint">重启会话会丢弃对话历史，从头开始（脚本不受影响）。</p>
      </section>
    </div>
  )
}

/** Monitor 设置（TK-282，D-52）：顶部分区标签切换——概览 / 脚本 / 处理要求 / 节流参数 / 会话 / 历史版本 / 危险操作。 */
export function MonitorPanel({ name }: { name: string }): React.JSX.Element {
  const boardRev = useStore((st) => st.boardRev)
  const refreshBoard = useStore((st) => st.refreshBoard)
  const followDetail = useStore((st) => st.followDetail)
  const select = useStore((st) => st.select)
  const sessions = useStore((st) => st.sessions)
  const tasks = useStore((st) => st.tasks)
  const [detail, setDetail] = useState<MonitorDetail | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [scriptDraft, setScriptDraft] = useState<string | null>(null)
  const [instrDraft, setInstrDraft] = useState<string | null>(null)
  const [throttleDraft, setThrottleDraft] = useState<ThrottleInput | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [openBatch, setOpenBatch] = useState<number | null>(null)
  const [showAllHistory, setShowAllHistory] = useState(false)
  const chat = useOpensChat(monitorRef(name))
  const [tab, setTab] = useDrawerTab(MONITOR_TABS, chat ? 'chat' : undefined)

  // 首次加载与事件推送（boardRev 变化）时刷新详情；编辑中的草稿不受影响。
  useEffect(() => {
    let alive = true
    window.flagship
      .getMonitor(name)
      .then((d) => {
        if (!alive) return
        setDetail(d)
        setLoadError(null)
      })
      .catch((e: unknown) => alive && setLoadError(`读取 Monitor 失败：${errMsg(e)}`))
    return () => {
      alive = false
    }
  }, [name, boardRev])

  const dirty = detail !== null && ((scriptDraft !== null && scriptDraft !== detail.script) || (instrDraft !== null && instrDraft !== detail.instructions))
  const blockingProps = useRestartBlocker(`monitor-edit:${name}`, dirty || busy)

  if (detail === null)
    return (
      <>
        <DrawerTabBar tabs={MONITOR_TABS} active={tab} onChange={setTab} testIdPrefix="monitor" />
        <div className="drawer-body">
          <div className="drawer-scroll">{loadError ? <div className="composer-error">{loadError}</div> : <div className="empty-hint">加载中…</div>}</div>
        </div>
      </>
    )

  const session = sessions.find((s) => s.name === detail.sessionName)
  const st = monitorState(detail, session?.status)
  const cfg = detail.config
  const script = scriptDraft ?? detail.script
  const instructions = instrDraft ?? detail.instructions
  const throttle: ThrottleInput = throttleDraft ?? { debounceSec: String(cfg.debounceSec), minIntervalSec: String(cfg.minIntervalSec), maxBatchLines: String(cfg.maxBatchLines) }
  const throttleDirty = throttleDraft !== null && (throttleDraft.debounceSec !== String(cfg.debounceSec) || throttleDraft.minIntervalSec !== String(cfg.minIntervalSec) || throttleDraft.maxBatchLines !== String(cfg.maxBatchLines))
  const runnable = cfg.approved && cfg.enabled && !cfg.archived

  const act = async (fn: () => Promise<unknown>, fail: string, ok?: string, after?: () => void): Promise<void> => {
    setBusy(true)
    setError(null)
    setMsg(null)
    try {
      await fn()
      after?.()
      if (ok) setMsg(ok)
      await refreshBoard()
      setDetail(await window.flagship.getMonitor(name))
    } catch (e) {
      setError(`${fail}：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const history = [...detail.history].sort((a, b) => b.version.localeCompare(a.version))
  const shownHistory = showAllHistory ? history : history.slice(0, 8)
  const batches = [...detail.batches].sort((a, b) => b.at - a.at).slice(0, 20)
  const batchTasks = tasksByBatch(detail.batches, tasks, [name, detail.sessionName])

  return (
    <div className="drawer-body" data-testid="monitor-panel">
      <DrawerTabBar tabs={MONITOR_TABS} active={tab} onChange={setTab} testIdPrefix="monitor" />
      {tab === 'chat' ? <ObjectChat kind="monitor" object={`M-${detail.config.monitorId}`} draftKey={monitorRef(name)} /> : null}
      {tab === 'overview' ? (
        <div className="drawer-scroll">
          <section className="dcard sch-summary" data-testid="monitor-summary">
            <div className="sch-summary-top">
              <span className="sch-rule" data-testid="monitor-title">{detail.label}</span>
              <span className={`monitor-state ${st.key}`} title={st.hint}>{st.text}</span>
            </div>
            <div className="hint">{detail.summary}</div>
            <MonitorNameEditor key={detail.config.displayName ?? name} name={name} detail={detail} onSaved={() => void act(async () => window.flagship.getMonitor(name), '刷新失败')} />
            <div className="sch-actions">
              {!cfg.approved && !cfg.archived ? (
                <button type="button" className="btn small primary" disabled={busy} onClick={() => void act(() => window.flagship.approveMonitor(name), '批准失败', '已批准，脚本开始运行')}>
                  批准并启动
                </button>
              ) : null}
              {cfg.approved && !cfg.archived ? (
                <button type="button" className="btn small" disabled={busy} onClick={() => void act(() => window.flagship.updateMonitor(name, { enabled: !cfg.enabled }), '切换启用状态失败')}>
                  {cfg.enabled ? '停用' : '启用'}
                </button>
              ) : null}
              {runnable ? (
                <button type="button" className="btn small" disabled={busy} onClick={() => void act(() => window.flagship.restartMonitor(name), '重启脚本失败', '已重启脚本')}>
                  重启脚本
                </button>
              ) : null}
              <button type="button" className="btn small" onClick={() => select(detail.sessionName)}>
                打开会话
              </button>
            </div>
            {msg ? <div className="hint">{msg}</div> : null}
            {error ? <div className="composer-error">{error}</div> : null}
          </section>

          {!cfg.approved && !cfg.archived ? (
            <section className="drawer-section monitor-approve" data-testid="monitor-approve">
              <h4>待批准：请通读完整脚本</h4>
              <p className="hint">脚本会以 bash 常驻运行，批准前不会执行。批准即表示你看过下面的全部内容；批准后任何改动都会留在历史版本里。</p>
              <pre className="monitor-script-full">{detail.script}</pre>
              <div className="hint">创建者：{cfg.createdBy}，创建于 {new Date(cfg.createdAt).toLocaleString()}</div>
              <button type="button" className="btn primary" disabled={busy} onClick={() => void act(() => window.flagship.approveMonitor(name), '批准失败', '已批准，脚本开始运行')}>
                批准并启动
              </button>
            </section>
          ) : null}

          <section className="drawer-section">
            <h4>运行状态</h4>
            <dl className="sch-grid" data-testid="monitor-runtime">
              <dt>脚本进程</dt>
              <dd>{detail.status.pid !== undefined ? `PID ${detail.status.pid}` : '未运行'}</dd>
              <dt>启动时间</dt>
              <dd>{fmtTime(detail.status.startedAt)}</dd>
              <dt>连续失败 / 重启</dt>
              <dd>{detail.status.failures} 次{detail.status.restartAt ? `（下次重启 ${fmtTime(detail.status.restartAt)}）` : ''}</dd>
              <dt>缓冲中的行</dt>
              <dd>{detail.status.buffered}</dd>
              <dt>已发批次</dt>
              <dd>{detail.status.batches}</dd>
            </dl>
            {detail.status.lastError ? (
              <>
                <div className="hint">最近错误（stderr 末尾）：</div>
                <pre className="monitor-stderr">{detail.status.lastError}</pre>
              </>
            ) : null}
          </section>

          <CreatedTasksSection owners={[name, detail.sessionName]} testId="monitor-created-tasks" />

          <section className="drawer-section">
            <h4>最近批次{batches.length > 0 ? `（最近 ${batches.length} 条）` : ''}</h4>
            {batches.length === 0 ? (
              <div className="empty-hint">还没有批次</div>
            ) : (
              <table className="sch-log" data-testid="monitor-batches">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>行数</th>
                    <th>产生的任务</th>
                  </tr>
                </thead>
                <tbody>
                  {batches.map((b) => (
                    <tr key={b.n}>
                      <td className="mono">{fmtTime(b.at)}</td>
                      <td>
                        {b.lines} 行{b.omitted > 0 ? <span className="sch-res skipped" title={`超出每批上限，只保留最新的，省略了 ${b.omitted} 行`}>截断 −{b.omitted}</span> : null}{' '}
                        <button type="button" className="link-btn" aria-expanded={openBatch === b.n} onClick={() => setOpenBatch(openBatch === b.n ? null : b.n)}>
                          {openBatch === b.n ? '收起' : '内容'}
                        </button>
                        {openBatch === b.n ? <pre className="monitor-stderr"><RefText text={b.text} /></pre> : null}
                      </td>
                      <td>{batchTasks.get(b.n) ? <TaskChips ids={batchTasks.get(b.n) as string[]} /> : <span className="sch-dim">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="hint">处理结果（分析与回复）在 Monitor 的会话终端里；表中只列出它在该批之后创建的任务。</div>
          </section>
        </div>
      ) : null}

      {tab === 'script' ? (
        <div className="drawer-scroll">
          <section className="drawer-section">
            <h4>
              脚本（watch.sh） <EffectTag kind="independent" />
            </h4>
            <textarea {...blockingProps} className="memory-editor mono" rows={10} value={script} aria-label="watch 脚本" disabled={cfg.archived === true} onChange={(e) => setScriptDraft(e.target.value)} />
            <div className="sch-actions">
              <button
                type="button"
                className="btn small primary"
                disabled={busy || scriptDraft === null || scriptDraft === detail.script || script.trim() === ''}
                onClick={() => void act(() => window.flagship.updateMonitor(name, { script }), '保存脚本失败', '脚本已保存，将重启脚本', () => setScriptDraft(null))}
              >
                保存脚本
              </button>
              {scriptDraft !== null && scriptDraft !== detail.script ? (
                <button type="button" className="btn small" onClick={() => setScriptDraft(null)}>
                  放弃修改
                </button>
              ) : null}
            </div>
          </section>
        </div>
      ) : null}

      {tab === 'instructions' ? (
        <div className="drawer-scroll">
          <section className="drawer-section">
            <h4>
              处理要求（instructions.md） <EffectTag kind="independent" />
            </h4>
            <textarea {...blockingProps} className="memory-editor" rows={8} value={instructions} aria-label="处理要求" disabled={cfg.archived === true} onChange={(e) => setInstrDraft(e.target.value)} />
            <div className="sch-actions">
              <button
                type="button"
                className="btn small primary"
                disabled={busy || instrDraft === null || instrDraft === detail.instructions || instructions.trim() === ''}
                onClick={() => void act(() => window.flagship.updateMonitor(name, { instructions }), '保存处理要求失败', '处理要求已保存，下一批生效', () => setInstrDraft(null))}
              >
                保存处理要求
              </button>
              {instrDraft !== null && instrDraft !== detail.instructions ? (
                <button type="button" className="btn small" onClick={() => setInstrDraft(null)}>
                  放弃修改
                </button>
              ) : null}
            </div>
            {instructions.trim() !== '' ? (
              <details className="claude-memory-item">
                <summary>预览（markdown）</summary>
                <Markdown>{instructions}</Markdown>
              </details>
            ) : null}
          </section>
        </div>
      ) : null}

      {tab === 'memory' ? <MemoryPanel key={name} role={name} /> : null}

      {tab === 'throttle' ? (
        <div className="drawer-scroll">
          <section className="drawer-section">
            <h4>
              节流参数 <EffectTag kind="independent" />
            </h4>
            <div className="monitor-throttle">
              <label>
                合批等待（秒）
                <input value={throttle.debounceSec} onChange={(e) => setThrottleDraft({ ...throttle, debounceSec: e.target.value })} disabled={cfg.archived === true} />
              </label>
              <label>
                两批最小间隔（秒）
                <input value={throttle.minIntervalSec} onChange={(e) => setThrottleDraft({ ...throttle, minIntervalSec: e.target.value })} disabled={cfg.archived === true} />
              </label>
              <label>
                每批最多行数
                <input value={throttle.maxBatchLines} onChange={(e) => setThrottleDraft({ ...throttle, maxBatchLines: e.target.value })} disabled={cfg.archived === true} />
              </label>
            </div>
            <button
              type="button"
              className="btn small primary"
              disabled={busy || !throttleDirty}
              onClick={() => {
                const r = parseThrottle(throttle)
                if (!r.ok) {
                  setError(r.error)
                  return
                }
                void act(() => window.flagship.updateMonitor(name, r.value), '保存节流参数失败', '节流参数已保存', () => setThrottleDraft(null))
              }}
            >
              保存节流参数
            </button>
          </section>
        </div>
      ) : null}

      {tab === 'session' ? <MonitorSessionSection role={name} sessionName={detail.sessionName} archived={cfg.archived === true} /> : null}

      {tab === 'history' ? (
        <div className="drawer-scroll">
          <section className="drawer-section">
            <h4>历史版本{history.length > 0 ? `（${history.length}）` : ''}</h4>
            {history.length === 0 ? (
              <div className="empty-hint">还没有历史版本（脚本或处理要求被修改后才会出现）</div>
            ) : (
              <ul className="wh-list">
                {shownHistory.map((h) => (
                  <HistoryRow
                    key={`${h.kind}-${h.version}`}
                    name={name}
                    kind={h.kind}
                    version={h.version}
                    current={h.kind === 'script' ? detail.script : detail.instructions}
                    busy={busy}
                    onRevert={() => void act(() => window.flagship.revertMonitor(name, h.kind, h.version), '回退失败', `已回退${KIND_LABEL[h.kind]}到 ${formatVersion(h.version)}`, () => (h.kind === 'script' ? setScriptDraft(null) : setInstrDraft(null)))}
                  />
                ))}
              </ul>
            )}
            {history.length > 8 ? (
              <button type="button" className="link-btn" onClick={() => setShowAllHistory((v) => !v)}>
                {showAllHistory ? '只显示最近 8 条' : `显示全部（${history.length}）`}
              </button>
            ) : null}
          </section>
        </div>
      ) : null}

      {tab === 'danger' ? (
        <div className="drawer-scroll">
          <section className="drawer-section">
            <h4>归档</h4>
            <p className="hint">归档会停止脚本与会话（文件保留），左栏不再显示；Monitor 创建的普通任务不受影响。</p>
            {cfg.archived ? (
              <p className="hint">已归档。</p>
            ) : confirmArchive ? (
              <span className="confirm-bar">
                <span>确认归档 {detail.label}？将停止脚本与会话（文件保留）。</span>
                <button
                  type="button"
                  className="btn small danger"
                  disabled={busy}
                  onClick={() => {
                    const from = useStore.getState().detailRef
                    void act(() => window.flagship.archiveMonitor(name), '归档失败', undefined, () => {
                      followDetail(from, null)
                    })
                  }}
                >
                  确认归档
                </button>
                <button type="button" className="btn small" onClick={() => setConfirmArchive(false)}>
                  取消
                </button>
              </span>
            ) : (
              <button type="button" className="btn danger" disabled={busy} onClick={() => setConfirmArchive(true)}>
                归档 {detail.label}
              </button>
            )}
          </section>
        </div>
      ) : null}
    </div>
  )
}

const MONITOR_TABS: DrawerTab[] = [
  { id: 'overview', label: '概览' },
  { id: 'chat', label: '讨论' },
  { id: 'script', label: '脚本' },
  { id: 'instructions', label: '处理要求' },
  { id: 'memory', label: 'Memory' },
  { id: 'throttle', label: '节流参数' },
  { id: 'session', label: '会话' },
  { id: 'history', label: '历史版本' },
  { id: 'danger', label: '危险操作' }
]

/** 显示名编辑（D-56）：M-n 只读，显示名项目内唯一（worker / Monitor / 计划任务合起来），不检查引用。 */
function MonitorNameEditor({ name, detail, onSaved }: { name: string; detail: MonitorDetail; onSaved(): void }): React.JSX.Element {
  const others = useOtherDisplayNames({ monitor: name })
  const current = detail.config.displayName ?? name
  const [value, setValue] = useState(current)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const trimmed = value.trim()
  const problem = validateDisplayName(trimmed, others)
  const unchanged = trimmed === current
  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.flagship.updateMonitor(name, { displayName: trimmed })
      onSaved()
    } catch (e) {
      setError(`保存失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="display-name-edit" data-testid="monitor-name-editor">
      <span className="field-label">显示名</span>{' '}
      <input value={value} maxLength={DISPLAY_NAME_MAX} aria-invalid={!unchanged && problem !== undefined} data-testid="display-name-input" onChange={(e) => setValue(e.target.value)} />{' '}
      <button type="button" className="btn small" disabled={busy || unchanged || problem !== undefined} data-testid="display-name-save" onClick={() => void save()}>
        保存
      </button>
      {!unchanged && problem ? <em className="field-error"> {problem}</em> : null}
      {error ? <em className="field-error"> {error}</em> : null}
    </div>
  )
}

/** 新增 Monitor（TK-121）：用户亲自新建的直接视为已批准，保存后立即启动。 */
export function NewMonitorForm(): React.JSX.Element {
  const followDetail = useStore((st) => st.followDetail)
  const refreshBoard = useStore((st) => st.refreshBoard)
  const others = useOtherDisplayNames()
  const [name, setName] = useState('')
  const [modelChoice, setModelChoice] = useState<string>('sonnet')
  const [customModel, setCustomModel] = useState('')
  const [script, setScript] = useState('')
  const [instructions, setInstructions] = useState('')
  const [throttle, setThrottle] = useState<ThrottleInput>({ debounceSec: '30', minIntervalSec: '120', maxBatchLines: '500' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dirty = name !== '' || script !== '' || instructions !== '' || busy
  const blockingProps = useRestartBlocker('new-monitor', dirty)

  const submit = async (): Promise<void> => {
    const problem = validateDisplayName(name.trim(), others)
    if (problem) return setError(`显示名不合法：${problem}`)
    const model = resolveModel(modelChoice, customModel)
    if (!model) return setError('模型名不合法')
    if (script.trim() === '') return setError('watch 脚本不能为空')
    if (instructions.trim() === '') return setError('处理要求不能为空')
    const t = parseThrottle(throttle)
    if (!t.ok) return setError(t.error)
    setBusy(true)
    setError(null)
    const from = useStore.getState().detailRef
    try {
      const created = await window.flagship.createMonitor({ name: name.trim(), model, script, instructions, ...t.value })
      await refreshBoard()
      followDetail(from, monitorRef(created.name))
    } catch (e) {
      setError(`创建失败：${errMsg(e)}`)
      setBusy(false)
    }
  }

  return (
    <div className="drawer-scroll" data-testid="new-monitor-form" {...blockingProps}>
      <p className="hint">Monitor 是监视型会话：常驻运行下面的脚本，每行输出攒成一批交给它分析，再按处理要求行动（如发现问题就建任务）。你亲自新建的直接启动，无需批准。</p>
      <label className="wf-field">
        显示名（可用中文和特殊字符，≤40 字；创建后自动分配编号 M-n，之后可改名）
        <input value={name} maxLength={DISPLAY_NAME_MAX} onChange={(e) => setName(e.target.value)} placeholder="例如 demo 错误日志" data-testid="monitor-name-input" />
      </label>
      <label className="wf-field">
        模型
        <select value={modelChoice} onChange={(e) => setModelChoice(e.target.value)}>
          {MODEL_PRESETS.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
          <option value={CUSTOM_MODEL}>自定义…</option>
        </select>
        {modelChoice === CUSTOM_MODEL ? <input value={customModel} onChange={(e) => setCustomModel(e.target.value)} placeholder="模型名" /> : null}
      </label>
      <label className="wf-field">
        watch 脚本（bash，一直运行；stdout 的每一行都会交给 Monitor）
        <textarea className="memory-editor mono" rows={14} value={script} onChange={(e) => setScript(e.target.value)} placeholder={MONITOR_SCRIPT_EXAMPLE} spellCheck={false} />
      </label>
      <details className="claude-memory-item">
        <summary>脚本示例</summary>
        <pre className="monitor-stderr">{MONITOR_SCRIPT_EXAMPLE}</pre>
        <button type="button" className="link-btn" onClick={() => script === '' && setScript(MONITOR_SCRIPT_EXAMPLE)}>
          用作模板（仅在脚本为空时）
        </button>
      </details>
      <label className="wf-field">
        处理要求（markdown：收到一批输出后要做什么）
        <textarea className="memory-editor" rows={10} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder={MONITOR_INSTRUCTIONS_EXAMPLE} />
      </label>
      <details className="claude-memory-item">
        <summary>处理要求示例</summary>
        <pre className="monitor-stderr">{MONITOR_INSTRUCTIONS_EXAMPLE}</pre>
        <button type="button" className="link-btn" onClick={() => instructions === '' && setInstructions(MONITOR_INSTRUCTIONS_EXAMPLE)}>
          用作模板（仅在内容为空时）
        </button>
      </details>
      <details className="claude-memory-item">
        <summary>节流参数（默认 30 / 120 / 500，可稍后在详情里改）</summary>
        <div className="monitor-throttle">
          <label>
            合批等待（秒）
            <input value={throttle.debounceSec} onChange={(e) => setThrottle({ ...throttle, debounceSec: e.target.value })} />
          </label>
          <label>
            两批最小间隔（秒）
            <input value={throttle.minIntervalSec} onChange={(e) => setThrottle({ ...throttle, minIntervalSec: e.target.value })} />
          </label>
          <label>
            每批最多行数
            <input value={throttle.maxBatchLines} onChange={(e) => setThrottle({ ...throttle, maxBatchLines: e.target.value })} />
          </label>
        </div>
      </details>
      {error ? <div className="composer-error">{error}</div> : null}
      <button type="button" className="btn primary" disabled={busy} onClick={() => void submit()}>
        {busy ? '创建中…' : '创建并启动'}
      </button>
    </div>
  )
}
