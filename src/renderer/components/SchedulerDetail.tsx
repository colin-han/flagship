import { useState } from 'react'
import type { Scheduler } from '@shared/types'
import { splitSchedulerBody } from '@shared/scheduler'
import { effectiveReleaseBranch } from '@shared/release'
import { useStore } from '../store'
import { displayStatus, stageLabel } from '../taskDisplay'
import { cronToText, lastRunSummary, nextRunText, parseRunLog, relativeToNow, RUN_KIND_LABEL, RUN_LOG_VISIBLE, schedulerBadge } from '../schedulerLogic'
import { formatNotBefore } from '../taskDisplay'
import { useNow } from '../useNow'
import { Markdown } from './Markdown'

const APP_ACTOR = 'flagship-app'
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const person = (name: string): string => (name === APP_ACTOR ? '系统' : name)

function TaskLink({ id }: { id: string }): React.JSX.Element {
  const openDetail = useStore((st) => st.openDetail)
  const task = useStore((st) => st.tasks.find((t) => t.id === id))
  const sessions = useStore((st) => st.sessions)
  const hasRelease = useStore((st) => effectiveReleaseBranch(st.projects.find((p) => p.slug === st.currentSlug)) !== undefined)
  return (
    <>
      <button type="button" className="link-btn" onClick={() => openDetail(id)}>
        {id}
      </button>
      {task ? <span className="sch-task-status">{stageLabel(displayStatus(task, sessions), hasRelease)}</span> : null}
    </>
  )
}

/** 计划任务详情（TK-111 / TK-119）：摘要卡 + 操作置顶，其后是设置、任务模板、运行记录。 */
export function SchedulerDetail({ sc }: { sc: Scheduler }): React.JSX.Element {
  const refreshBoard = useStore((st) => st.refreshBoard)
  const closeDetail = useStore((st) => st.closeDetail)
  const now = new Date(useNow())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [bodyOpen, setBodyOpen] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const { template, log } = splitSchedulerBody(sc.body)
  const entries = parseRunLog(log)
  const badge = schedulerBadge(sc)
  const last = lastRunSummary(sc, entries)
  const shown = showAll ? entries : entries.slice(0, RUN_LOG_VISIBLE)

  const act = async (fn: () => Promise<void>, fail: string): Promise<void> => {
    setBusy(true)
    setError(null)
    setMsg(null)
    try {
      await fn()
      await refreshBoard()
    } catch (e) {
      setError(`${fail}：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="drawer-scroll" data-testid="scheduler-detail">
      <section className="dcard sch-summary" data-testid="scheduler-summary">
        <div className="sch-summary-top">
          <span className="sch-rule">{cronToText(sc.cron)}</span>
          <span className={`sch-badge ${badge.state}`}>{badge.text}</span>
        </div>
        <div className="sch-lines">
          <div data-testid="scheduler-name">
            <span className="sch-k">名字</span>
            {renaming === null ? (
              <>
                <b>{sc.name}</b> <span className="sch-dim">（{sc.id}；输入框 @ 它，消息交 architect 调整）</span>{' '}
                {sc.archived ? null : (
                  <button type="button" className="btn small" disabled={busy} onClick={() => setRenaming(sc.name)}>
                    改名
                  </button>
                )}
              </>
            ) : (
              <>
                <input value={renaming} onChange={(e) => setRenaming(e.target.value)} disabled={busy} aria-label="计划任务名字" />{' '}
                <button
                  type="button"
                  className="btn small primary"
                  disabled={busy || renaming.trim() === '' || renaming.trim() === sc.name}
                  onClick={() => void act(async () => { await window.flagship.renameScheduler(sc.id, renaming.trim()); setRenaming(null) }, '改名失败')}
                >
                  保存
                </button>{' '}
                <button type="button" className="btn small" disabled={busy} onClick={() => setRenaming(null)}>
                  取消
                </button>
              </>
            )}
          </div>
          <div>
            <span className="sch-k">下次触发</span>
            {sc.archived || !sc.enabled ? (
              <span className="sch-dim">{nextRunText(sc, now)}</span>
            ) : sc.nextRunAt ? (
              <>
                {formatNotBefore(sc.nextRunAt, now)} <span className="sch-dim">（{relativeToNow(sc.nextRunAt, now)}）</span>
              </>
            ) : (
              <span className="sch-dim">无下次触发</span>
            )}
          </div>
          <div>
            <span className="sch-k">上次触发</span>
            {last ? (
              <>
                {last.when ? (last.when.includes('T') ? formatNotBefore(last.when, now) : last.when) : ''}{' '}
                {last.skipped !== undefined ? <span className="sch-res skipped">跳过{last.skipped ? `（${last.skipped}）` : ''}</span> : last.taskId ? <TaskLink id={last.taskId} /> : null}
              </>
            ) : (
              <span className="sch-dim">尚未触发</span>
            )}
          </div>
        </div>
        {sc.archived ? null : (
          <div className="sch-actions">
            <button type="button" className="btn small" disabled={busy} onClick={() => void act(() => window.flagship.setSchedulerEnabled(sc.id, !sc.enabled).then(() => undefined), '切换启用状态失败')}>
              {sc.enabled ? '停用' : '启用'}
            </button>
            <button
              type="button"
              className="btn small"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const r = await window.flagship.runSchedulerNow(sc.id)
                  setMsg(r.taskId ? `已生成任务 ${r.taskId}` : `未生成任务：${r.skipped ?? '已跳过'}`)
                }, '立即运行失败')
              }
            >
              立即运行
            </button>
            {confirmArchive ? (
              <span className="confirm-bar">
                <span>确认归档 {sc.id}？归档后不再触发。</span>
                <button
                  type="button"
                  className="btn small danger"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await window.flagship.archiveScheduler(sc.id)
                      closeDetail()
                    }, '归档失败')
                  }
                >
                  确认归档
                </button>
                <button type="button" className="btn small" disabled={busy} onClick={() => setConfirmArchive(false)}>
                  取消
                </button>
              </span>
            ) : (
              <button type="button" className="btn small danger" disabled={busy} onClick={() => setConfirmArchive(true)}>
                归档
              </button>
            )}
          </div>
        )}
        {msg ? <div className="hint">{msg}</div> : null}
        {error ? <div className="composer-error">{error}</div> : null}
      </section>

      <section className="drawer-section">
        <h4>设置</h4>
        <dl className="sch-grid">
          <dt>cron</dt>
          <dd className="mono">{sc.cron}</dd>
          <dt>时区</dt>
          <dd>{sc.tz ?? '本机'}</dd>
          <dt>上次任务未结束时</dt>
          <dd>{sc.skipIfOpen ? '跳过本次' : '照常新建'}</dd>
          <dt>创建者</dt>
          <dd>{person(sc.createdBy)}</dd>
          <dt>创建时间</dt>
          <dd>{sc.createdAt ? new Date(sc.createdAt).toLocaleString() : ''}</dd>
        </dl>
      </section>

      <section className="drawer-section">
        <h4>任务模板</h4>
        <div className="dcard">
          <header className="dcard-head sch-tpl-head">
            <span>
              <span className="sch-prio">{sc.task.priority}</span> · <b>{sc.task.title}</b> · <span className="sch-dim">→ {sc.task.worker ?? '未指定'}</span>
            </span>
            {template ? (
              <button type="button" className="link-btn" aria-expanded={bodyOpen} onClick={() => setBodyOpen((v) => !v)}>
                {bodyOpen ? '收起正文' : '展开正文'}
              </button>
            ) : null}
          </header>
          {template === '' ? <div className="empty-hint">（无正文）</div> : bodyOpen ? <div className="dcard-body entry-body"><Markdown>{template}</Markdown></div> : null}
        </div>
      </section>

      <section className="drawer-section">
        <h4>运行记录{entries.length > 0 ? `（${entries.length}）` : ''}</h4>
        {entries.length === 0 ? (
          <div className="empty-hint">还没有运行记录</div>
        ) : (
          <table className="sch-log" data-testid="scheduler-log">
            <thead>
              <tr>
                <th>时间</th>
                <th>结果</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((e, i) =>
                e.result === undefined ? (
                  <tr key={i}>
                    <td colSpan={3} className="sch-dim">
                      {e.raw}
                    </td>
                  </tr>
                ) : (
                  <tr key={i}>
                    <td className="mono">{e.at}</td>
                    <td>
                      {e.result === 'created' ? <span className="sch-res created">已生成</span> : <span className="sch-res skipped">已跳过</span>}
                      {e.kind === 'catchup' ? <span className="sch-res catchup">补跑</span> : null}
                    </td>
                    <td>
                      {e.result === 'created' && e.taskId ? <TaskLink id={e.taskId} /> : e.reason}
                      {e.kind === 'manual' ? <span className="sch-dim"> · {RUN_KIND_LABEL.manual}{e.actor ? `（${person(e.actor)}）` : ''}</span> : null}
                    </td>
                  </tr>
                )
              )}
            </tbody>
          </table>
        )}
        {entries.length > RUN_LOG_VISIBLE ? (
          <button type="button" className="link-btn" onClick={() => setShowAll((v) => !v)}>
            {showAll ? '只显示最近 10 条' : `显示全部（${entries.length}）`}
          </button>
        ) : null}
      </section>
    </div>
  )
}
