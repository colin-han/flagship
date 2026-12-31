import { useState } from 'react'
import { RefText } from './RefText'
import type { Scheduler } from '@shared/types'
import type { TaskLevel } from '@shared/dispatchRules'
import { isAppActor } from '@shared/actors'
import { splitSchedulerBody, type SchedulerUpdateInput } from '@shared/scheduler'
import { effectiveReleaseBranch } from '@shared/release'
import { useStore } from '../store'
import { useWaitOf } from '../useWait'
import { taskStatusText } from '../mainView'
import { schedulerOwner, tasksCreatedBy } from '@shared/createdTasks'
import { cronFormatProblem, cronToText, lastRunSummary, nextRunText, parseRunLog, relativeToNow, RUN_KIND_LABEL, RUN_LOG_VISIBLE, schedulerBadge } from '../schedulerLogic'
import { formatNotBefore } from '@shared/taskWait'
import { useNow } from '../useNow'
import { DrawerTabBar, EffectTag, useDrawerTab, useOpensChat, type DrawerTab } from './DrawerTabs'
import { ObjectChat } from './ObjectChat'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const person = (name: string): string => (isAppActor(name) ? '系统' : name)

const SCHEDULER_TABS: DrawerTab[] = [
  { id: 'overview', label: '概览' },
  { id: 'chat', label: '讨论' },
  { id: 'trigger', label: '触发规则' },
  { id: 'template', label: '任务模板' },
  { id: 'runs', label: '运行记录' },
  { id: 'danger', label: '危险操作' }
]

/**
 * 运行记录里「已生成」的任务：任务号（可点击打开详情）、实时状态；看板里能找到时补充标题（过长省略，悬停看全文）与优先级 / 级别（TK-309）。
 */
function TaskLink({ id }: { id: string }): React.JSX.Element {
  const openDetail = useStore((st) => st.openDetail)
  const task = useStore((st) => st.tasks.find((t) => t.id === id))
  const hasRelease = useStore((st) => effectiveReleaseBranch(st.projects.find((p) => p.slug === st.currentSlug)) !== undefined)
  const allTasks = useStore((st) => st.tasks)
  const waitOf = useWaitOf(useNow())
  return (
    <span className="sch-task-link">
      <button type="button" className="link-btn" data-testid="scheduler-run-task" onClick={() => openDetail(id)}>
        {id}
      </button>
      {task ? (
        <>
          <span className="sch-task-title" title={task.title}>
            {task.title}
          </span>
          <span className="sch-task-status">{taskStatusText(task, allTasks, hasRelease, waitOf(task))}</span>
          <span className="sch-dim">
            {task.priority}
            {task.level !== undefined ? ` · L${task.level}` : ''}
          </span>
        </>
      ) : null}
    </span>
  )
}

/** 触发规则分区（TK-282，D-52 q3）：cron / 时区 / 上次未结束时跳过，可编辑，底部保存，cron 非法给出校验错误。 */
function TriggerSection({ sc }: { sc: Scheduler }): React.JSX.Element {
  const refreshBoard = useStore((st) => st.refreshBoard)
  const [cron, setCron] = useState(sc.cron)
  const [tz, setTz] = useState(sc.tz ?? '')
  const [skipIfOpen, setSkipIfOpen] = useState(sc.skipIfOpen)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const cronDirty = cron !== sc.cron
  const tzDirty = tz !== (sc.tz ?? '')
  const dirty = cronDirty || tzDirty || skipIfOpen !== sc.skipIfOpen
  const formatError = cronDirty ? cronFormatProblem(cron) : undefined

  const save = async (): Promise<void> => {
    if (busy || !dirty) return
    const problem = cronFormatProblem(cron)
    if (problem) {
      setError(problem)
      return
    }
    setBusy(true)
    setError(null)
    setMsg(null)
    const patch: SchedulerUpdateInput = {
      ...(cronDirty ? { cron: cron.trim() } : {}),
      ...(tzDirty ? { tz: tz.trim() } : {}),
      ...(skipIfOpen !== sc.skipIfOpen ? { skipIfOpen } : {})
    }
    try {
      const updated = await window.flagship.updateScheduler(sc.id, patch)
      await refreshBoard()
      setMsg(updated.nextRunAt ? `已保存，下次触发 ${formatNotBefore(updated.nextRunAt, new Date())}` : '已保存')
    } catch (e) {
      setError(`保存失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="drawer-scroll">
      <section className="drawer-section">
        <h4>
          触发规则 <EffectTag kind="independent" />
        </h4>
        <label className="wf-field">
          cron（5 段：分 时 日 月 周）
          <input className="mono" value={cron} aria-invalid={formatError !== undefined} onChange={(e) => setCron(e.target.value)} spellCheck={false} />
          {formatError ? <em className="field-error">{formatError}</em> : null}
        </label>
        <label className="wf-field">
          时区（IANA 名，如 Asia/Shanghai；留空 = 本机时区）
          <input value={tz} onChange={(e) => setTz(e.target.value)} placeholder="本机" />
        </label>
        <label className="settings-check">
          <input type="checkbox" checked={skipIfOpen} onChange={(e) => setSkipIfOpen(e.target.checked)} />
          <span className="settings-check-text">
            <span className="settings-check-label">上次任务未结束时跳过本次</span>
            <span className="hint">上一次生成的任务还没结束（todo / in_progress / review 等）时，本次到点不新建。</span>
          </span>
        </label>
        <div className="sch-actions">
          <button type="button" className="btn small primary" disabled={busy || !dirty || formatError !== undefined} onClick={() => void save()}>
            {busy ? '保存中…' : '保存触发规则'}
          </button>
          {dirty ? (
            <button
              type="button"
              className="btn small"
              onClick={() => {
                setCron(sc.cron)
                setTz(sc.tz ?? '')
                setSkipIfOpen(sc.skipIfOpen)
                setError(null)
                setMsg(null)
              }}
            >
              放弃修改
            </button>
          ) : null}
        </div>
        {msg ? <div className="hint">{msg}</div> : null}
        {error ? <div className="composer-error">{error}</div> : null}
      </section>
    </div>
  )
}

/** 任务模板分区（TK-282，D-52 q3）：标题 / 优先级 / 级别 / 正文可编辑；正文不含运行记录（那部分由触发时追加）。 */
function TemplateSection({ sc }: { sc: Scheduler }): React.JSX.Element {
  const refreshBoard = useStore((st) => st.refreshBoard)
  const { template } = splitSchedulerBody(sc.body)
  const [title, setTitle] = useState(sc.task.title)
  const [priority, setPriority] = useState(sc.task.priority)
  const [level, setLevel] = useState<TaskLevel | ''>(sc.task.level ?? '')
  const [body, setBody] = useState(template)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const dirty = title !== sc.task.title || priority !== sc.task.priority || (level || undefined) !== sc.task.level || body !== template

  const save = async (): Promise<void> => {
    if (busy || !dirty) return
    if (title.trim() === '') {
      setError('任务模板标题不能为空')
      return
    }
    setBusy(true)
    setError(null)
    setMsg(null)
    const task: NonNullable<SchedulerUpdateInput['task']> = {}
    if (title.trim() !== sc.task.title) task.title = title.trim()
    if (priority !== sc.task.priority) task.priority = priority
    if (level !== '' && level !== sc.task.level) task.level = level
    if (body !== template) task.body = body
    try {
      await window.flagship.updateScheduler(sc.id, { task })
      await refreshBoard()
      setMsg('任务模板已保存')
    } catch (e) {
      setError(`保存失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="drawer-scroll">
      <section className="drawer-section">
        <h4>
          任务模板 <EffectTag kind="independent" />
        </h4>
        <p className="hint">到点后按这个模板新建普通任务，由 app 派给能做该级别的空闲 worker。</p>
        <label className="wf-field">
          标题
          <input value={title} aria-invalid={title.trim() === ''} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <div className="monitor-throttle">
          <label>
            优先级
            <select value={priority} onChange={(e) => setPriority(e.target.value as Scheduler['task']['priority'])}>
              {(['P0', 'P1', 'P2'] as const).map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          <label>
            难度级别（1 最难）
            <select value={level} onChange={(e) => setLevel(e.target.value === '' ? '' : (Number(e.target.value) as TaskLevel))}>
              <option value="">不指定（按模板默认）</option>
              {[1, 2, 3, 4, 5].map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="wf-field">
          正文（markdown，可留空；运行记录由 app 在其后追加，不会显示在这里）
          <textarea className="memory-editor" rows={10} value={body} onChange={(e) => setBody(e.target.value)} spellCheck={false} />
        </label>
        <div className="sch-actions">
          <button type="button" className="btn small primary" disabled={busy || !dirty || title.trim() === ''} onClick={() => void save()}>
            {busy ? '保存中…' : '保存任务模板'}
          </button>
          {dirty ? (
            <button
              type="button"
              className="btn small"
              onClick={() => {
                setTitle(sc.task.title)
                setPriority(sc.task.priority)
                setLevel(sc.task.level ?? '')
                setBody(template)
                setError(null)
                setMsg(null)
              }}
            >
              放弃修改
            </button>
          ) : null}
        </div>
        {msg ? <div className="hint">{msg}</div> : null}
        {error ? <div className="composer-error">{error}</div> : null}
      </section>
    </div>
  )
}

/** 计划任务设置（TK-282，D-52）：顶部分区标签切换——概览 / 触发规则 / 任务模板 / 运行记录 / 危险操作。 */
export function SchedulerDetail({ sc }: { sc: Scheduler }): React.JSX.Element {
  const refreshBoard = useStore((st) => st.refreshBoard)
  const followDetail = useStore((st) => st.followDetail)
  const now = new Date(useNow())
  const chat = useOpensChat(sc.id)
  const [tab, setTab] = useDrawerTab(SCHEDULER_TABS, chat ? 'chat' : undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  // 概览入口（TK-309）：本计划任务生成过的任务数与最近一个；没有生成过则不显示入口
  const tasks = useStore((st) => st.tasks)
  const hasRelease = useStore((st) => effectiveReleaseBranch(st.projects.find((p) => p.slug === st.currentSlug)) !== undefined)
  const allTasks = useStore((st) => st.tasks)
  const waitOf = useWaitOf(useNow())
  const created = tasksCreatedBy(tasks, [schedulerOwner(sc.id)])
  const createdCount = created.length
  const latestCreated = created[0]
  const { log } = splitSchedulerBody(sc.body)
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
    <div className="drawer-body" data-testid="scheduler-detail">
      <DrawerTabBar tabs={SCHEDULER_TABS} active={tab} onChange={setTab} testIdPrefix="scheduler" />
      {tab === 'chat' ? <ObjectChat kind="scheduler" object={sc.id} draftKey={sc.id} /> : null}
      {tab === 'overview' ? (
        <div className="drawer-scroll">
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
                    <b>{sc.name}</b> <span className="sch-dim">（{sc.id}；输入框 @ 它，消息交 Architect 调整）</span>{' '}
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
              <div>
                <span className="sch-k">创建</span>
                {person(sc.createdBy)}
                {sc.createdAt ? ` · ${new Date(sc.createdAt).toLocaleString()}` : ''}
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
              </div>
            )}
            {msg ? <div className="hint">{msg}</div> : null}
            {error ? <div className="composer-error">{error}</div> : null}
          </section>
          {createdCount > 0 ? (
            <section className="dcard sch-created" data-testid="scheduler-created-entry">
              <span>
                已生成 {createdCount} 个任务
                {latestCreated ? (
                  <>
                    ，最近：<span className="mono">{latestCreated.id}</span>（{taskStatusText(latestCreated, allTasks, hasRelease, waitOf(latestCreated))}）
                  </>
                ) : null}
              </span>
              <button type="button" className="link-btn" data-testid="scheduler-to-runs" onClick={() => setTab('runs')}>
                查看运行记录 →
              </button>
            </section>
          ) : null}
        </div>
      ) : null}
      {tab === 'trigger' && !sc.archived ? <TriggerSection sc={sc} /> : null}
      {tab === 'trigger' && sc.archived ? (
        <div className="drawer-scroll">
          <div className="empty-hint">已归档的计划任务不能修改</div>
        </div>
      ) : null}
      {tab === 'template' && !sc.archived ? <TemplateSection sc={sc} /> : null}
      {tab === 'template' && sc.archived ? (
        <div className="drawer-scroll">
          <div className="empty-hint">已归档的计划任务不能修改</div>
        </div>
      ) : null}
      {tab === 'runs' ? (
        <div className="drawer-scroll">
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
                          {e.result === 'created' && e.taskId ? <TaskLink id={e.taskId} /> : e.reason === undefined ? null : <RefText text={e.reason} />}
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
      ) : null}
      {tab === 'danger' ? (
        <div className="drawer-scroll">
          <section className="drawer-section">
            <h4>归档</h4>
            <p className="hint">归档后不再触发（文件保留），左栏不再显示；已生成的任务不受影响。</p>
            {sc.archived ? (
              <p className="hint">已归档。</p>
            ) : confirmArchive ? (
              <span className="confirm-bar">
                <span>确认归档 {sc.id}？归档后不再触发。</span>
                <button
                  type="button"
                  className="btn small danger"
                  disabled={busy}
                  onClick={() => {
                    const from = useStore.getState().detailRef
                    void act(async () => {
                      await window.flagship.archiveScheduler(sc.id)
                      followDetail(from, null)
                    }, '归档失败')
                  }}
                >
                  确认归档
                </button>
                <button type="button" className="btn small" disabled={busy} onClick={() => setConfirmArchive(false)}>
                  取消
                </button>
              </span>
            ) : (
              <button type="button" className="btn danger" disabled={busy} onClick={() => setConfirmArchive(true)}>
                归档 {sc.id}
              </button>
            )}
          </section>
        </div>
      ) : null}
    </div>
  )
}
