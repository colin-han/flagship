import { useEffect, useRef, useState } from 'react'
import { composerKeyAction, composerKeyOf, isMacPlatform, sendButtonTitle, sendKeyHint } from '../composerLogic'
import type { Phase } from '@shared/types'
import { PHASE_STATUS_LABEL, phaseProgress, phaseSummaryStats, sortPhases, unassignedMentions } from '@flagship/board-core'
import { stressGate, stressGateText } from '@shared/stress'
import { effectiveReleaseBranch } from '@shared/release'
import { taskStatusText } from '../mainView'
import { useStore } from '../store'
import { useNow } from '../useNow'
import { useWaitOf } from '../useWait'
import { completionPrompt, phaseActions, progressPercent, reorderPatches, roadmapExchanges, roadmapTargetLabel, startDisabledReason } from '../phaseLogic'
import { AttachmentStrip } from './Attachments'
import { useDetailAttachments } from '../useDetailAttachments'
import { useRestartBlocker } from '../useRestartBlocker'
import { PHASE_REF_RE } from './labels'
import { Markdown } from './Markdown'
import { OnboardingCard, useCardDismissed } from './OnboardingCard'
import { ROADMAP_PLAN_PROMPT, showRoadmapCard } from '../onboardingLogic'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

function ProgressBar({ phase }: { phase: Phase }): React.JSX.Element {
  const tasks = useStore((s) => s.tasks)
  const pr = phaseProgress(phase.id, tasks)
  // 压力段未清零（D-89 / TK-438）：进行中的阶段不会判定完成
  const stress = phase.status === 'active' ? stressGateText(stressGate(tasks)) : undefined
  return (
    <div className="phase-progress" title={`已收尾 ${pr.finished} / 共 ${pr.total}（含已取消；已完成 ${pr.completed}）${stress ? `\n${stress}，阶段不会判定完成` : ''}`}>
      <div className="phase-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent(pr)}>
        <div className="phase-bar-fill" style={{ width: `${progressPercent(pr)}%` }} />
      </div>
      <span className="phase-count" data-testid="phase-count">
        {pr.finished}/{pr.total}
      </span>
      {stress ? (
        <span className="phase-stress" data-testid="phase-stress">
          压力段未清零
        </span>
      ) : null}
    </div>
  )
}

/** 新建 / 编辑阶段的表单：标题、目标（Markdown）、目标日期。 */
function PhaseForm({ initial, submitLabel, onSubmit, onCancel }: { initial?: Phase; submitLabel: string; onSubmit(v: { title: string; goal: string; targetDate: string }): Promise<void>; onCancel?(): void }): React.JSX.Element {
  const [title, setTitle] = useState(initial?.title ?? '')
  const [goal, setGoal] = useState(initial?.goal ?? '')
  const [targetDate, setTargetDate] = useState(initial?.targetDate ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = (): void => {
    if (title.trim() === '' || busy) return
    setBusy(true)
    setError(null)
    onSubmit({ title: title.trim(), goal, targetDate })
      .then(() => {
        if (!initial) {
          setTitle('')
          setGoal('')
          setTargetDate('')
        }
      })
      .catch((e: unknown) => setError(errMsg(e)))
      .finally(() => setBusy(false))
  }
  return (
    <div className="phase-form" data-testid="phase-form">
      <label>
        <span>标题</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：稳定性" />
      </label>
      <label>
        <span>目标 / 退出标准（Markdown）</span>
        <textarea value={goal} rows={4} onChange={(e) => setGoal(e.target.value)} />
      </label>
      <label>
        <span>目标日期（可选）</span>
        <input type="date" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} />
      </label>
      {error ? <div className="field-error">{error}</div> : null}
      <div className="row actions">
        <button type="button" className="btn small primary" disabled={busy || title.trim() === ''} onClick={submit}>
          {submitLabel}
        </button>
        {onCancel ? (
          <button type="button" className="btn small" onClick={onCancel}>
            取消
          </button>
        ) : null}
      </div>
    </div>
  )
}

function PhaseCard({ phase, phases, first, last, selected, onSelect }: { phase: Phase; phases: readonly Phase[]; first: boolean; last: boolean; selected: boolean; onSelect(): void }): React.JSX.Element {
  const tasks = useStore((s) => s.tasks)
  const hasRelease = useStore((s) => effectiveReleaseBranch(s.projects.find((p) => p.slug === s.currentSlug)) !== undefined)
  const waitOf = useWaitOf(useNow())
  const refreshBoard = useStore((s) => s.refreshBoard)
  const openDetail = useStore((s) => s.openDetail)
  const [open, setOpen] = useState(phase.status === 'active')
  const cardRef = useRef<HTMLDivElement>(null)
  // 被选中（含从总览点进来）：展开并滚动到可见位置。渲染期调整状态（官方推荐写法），不在 effect 里 setState。
  const [prevSelected, setPrevSelected] = useState(selected)
  if (prevSelected !== selected) {
    setPrevSelected(selected)
    if (selected) setOpen(true)
  }
  useEffect(() => {
    if (selected) cardRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [selected])
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const act = phaseActions(phase.status)
  const startBlocked = act.start ? startDisabledReason(phase, phases) : null
  const stats = phaseSummaryStats(phase.id, tasks)
  const own = tasks.filter((t) => t.phase === phase.id)
  const mentioned = phase.status === 'archived' || phase.status === 'done' ? [] : unassignedMentions(phase, tasks)
  const emptyActive = phase.status === 'active' && own.length === 0

  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      await refreshBoard()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const move = (dir: -1 | 1): Promise<void> =>
    run(async () => {
      for (const p of reorderPatches(phases, phase.id, dir)) await window.flagship.updatePhase(p.id, { order: p.order })
    })

  return (
    <div ref={cardRef} className={`phase-card phase-${phase.status}`} data-testid={`phase-${phase.id}`}>
      <div className="phase-head">
        <button type="button" className="phase-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="caret">{open ? '▾' : '▸'}</span>
          <span className="mono item-id">{phase.id}</span>
          <span className="phase-title">{phase.title}</span>
        </button>
        <span className={`tag phase-tag-${phase.status}`} data-testid="phase-status">
          {PHASE_STATUS_LABEL[phase.status]}
        </span>
        {emptyActive ? (
          <span className="tag phase-empty-warn" data-testid="phase-empty-warn" title="进行中的阶段没有任何任务：任务可能没归属到阶段（task_update 的 phase / phase_update 的 tasks）">
            ⚠ 没有任务
          </span>
        ) : null}
        {phase.autoAdvance ? (
          <span className="tag phase-auto-tag" data-testid="phase-auto-tag" title="完成后自动进入下一阶段：任务全部结束时由 architect 核对退出标准，达标即切换">
            ⏭
          </span>
        ) : null}
        {phase.targetDate ? <span className="hint" title="目标日期">🎯 {phase.targetDate}</span> : null}
        <button type="button" className={`btn small${selected ? ' primary' : ''}`} aria-pressed={selected} title="把底部输入框的消息指向这个阶段（再点取消）" onClick={onSelect} data-testid={`phase-select-${phase.id}`}>
          💬
        </button>
        <span className="phase-move">
          <button type="button" className="btn small" aria-label={`上移 ${phase.id}`} title="上移" disabled={busy || first} onClick={() => void move(-1)}>
            ↑
          </button>
          <button type="button" className="btn small" aria-label={`下移 ${phase.id}`} title="下移" disabled={busy || last} onClick={() => void move(1)}>
            ↓
          </button>
        </span>
      </div>
      <ProgressBar phase={phase} />
      {open ? (
        <div className="phase-body">
          {editing ? (
            <PhaseForm
              initial={phase}
              submitLabel="保存"
              onCancel={() => setEditing(false)}
              onSubmit={async (v) => {
                await window.flagship.updatePhase(phase.id, { title: v.title, goal: v.goal, targetDate: v.targetDate })
                await refreshBoard()
                setEditing(false)
              }}
            />
          ) : (
            <>
              {phase.goal.trim() ? <Markdown>{phase.goal}</Markdown> : <div className="hint">暂无目标说明</div>}
              <div className="row actions">
                {act.start ? (
                  <button type="button" className="btn small primary" disabled={busy || startBlocked !== null} title={startBlocked ?? '开始此阶段：其任务进入可派发状态'} onClick={() => void run(() => window.flagship.startPhase(phase.id))} data-testid="phase-start">
                    开始此阶段
                  </button>
                ) : null}
                {act.done ? (
                  <button type="button" className="btn small" disabled={busy} onClick={() => void run(() => window.flagship.updatePhase(phase.id, { status: 'done' }))} data-testid="phase-done">
                    标记完成
                  </button>
                ) : null}
                {act.archive ? (
                  <button type="button" className="btn small" disabled={busy} onClick={() => void run(() => window.flagship.updatePhase(phase.id, { status: 'archived' }))}>
                    归档
                  </button>
                ) : null}
                <button type="button" className="btn small" onClick={() => setEditing(true)}>
                  编辑
                </button>
              </div>
              {startBlocked ? <div className="hint" data-testid="phase-start-hint">{startBlocked}</div> : null}
              {phase.status !== 'done' && phase.status !== 'archived' ? (
                <label className="phase-auto-switch">
                  <input
                    type="checkbox"
                    checked={phase.autoAdvance === true}
                    disabled={busy}
                    onChange={(e) => void run(() => window.flagship.updatePhase(phase.id, { autoAdvance: e.target.checked }))}
                    data-testid={`phase-auto-${phase.id}`}
                  />
                  <span>完成后自动进入下一阶段</span>
                  <em className="hint">任务全部结束后由 architect 核对退出标准，达标才切换；不达标仍会问你</em>
                </label>
              ) : null}
              <div className="phase-stats" data-testid="phase-stats">
                <div className="field-label">阶段小结</div>
                <div>
                  计划内完成 {stats.plannedCount} 个，计划外修复 {stats.unplannedCount} 个（占 {Math.round(stats.unplannedRatio * 100)}%）
                  {stats.leftover.length > 0 ? `，遗留 ${stats.leftover.length} 个` : ''}
                </div>
                {stats.unplanned.length > 0 ? (
                  <details>
                    <summary>计划外修复</summary>
                    {stats.unplanned.map((t) => (
                      <div key={t.id}>
                        <button type="button" className="link-btn" onClick={() => openDetail(t.id)}>{t.id}</button> {t.title}
                      </div>
                    ))}
                  </details>
                ) : null}
                {phase.summary?.trim() ? <Markdown>{phase.summary}</Markdown> : null}
              </div>
              <div className="field-label">任务（{own.length}）</div>
              {own.length === 0 ? <div className={`hint${emptyActive ? ' phase-empty-warn' : ''}`} data-testid="phase-empty">此阶段还没有任务</div> : null}
              {mentioned.length > 0 ? (
                <div className="phase-mentioned" data-testid="phase-mentioned">
                  <div className="field-label">正文提到但未归属（{mentioned.length}）</div>
                  {mentioned.map((t) => (
                    <div key={t.id} className="phase-task">
                      <button type="button" className="link-btn mono" onClick={() => openDetail(t.id)}>{t.id}</button>
                      <span className="phase-task-title">{t.title}{t.phase ? `（现属 ${t.phase}）` : ''}</span>
                      <button type="button" className="btn small" disabled={busy} onClick={() => void run(() => window.flagship.setTaskPhase(t.id, phase.id))} data-testid={`assign-${t.id}`}>
                        归属
                      </button>
                    </div>
                  ))}
                  <div className="row actions">
                    <button
                      type="button"
                      className="btn small"
                      disabled={busy}
                      onClick={() => void run(async () => {
                        for (const t of mentioned) await window.flagship.setTaskPhase(t.id, phase.id)
                      })}
                      data-testid="assign-all"
                    >
                      全部归属到 {phase.id}
                    </button>
                  </div>
                </div>
              ) : null}
              {own.map((t) => (
                <div key={t.id} className="phase-task">
                  <button type="button" className="link-btn mono" onClick={() => openDetail(t.id)}>{t.id}</button>
                  <span className="phase-task-title">{t.title}</span>
                  <span className="tag tag-neutral">{taskStatusText(t, tasks, hasRelease, waitOf(t))}</span>
                </div>
              ))}
            </>
          )}
          {error ? <div className="field-error">{error}</div> : null}
        </div>
      ) : null}
    </div>
  )
}

/** Roadmap 面板（TK-183）：阶段列表（状态、目标、日期、进度）、阶段小结与阶段操作；在详情抽屉里打开。 */
export function RoadmapPanel(): React.JSX.Element {
  const phases = useStore((s) => s.phases)
  const tasks = useStore((s) => s.tasks)
  const refreshBoard = useStore((s) => s.refreshBoard)
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const detailRef = useStore((s) => s.detailRef)
  const [selectedPhase, setSelectedPhase] = useState<string | undefined>(() => (detailRef && PHASE_REF_RE.test(detailRef) ? detailRef : undefined))
  // 从总览跳来的 P-n：已经打开的面板也要跟着选中那个阶段（TK-258）。渲染期调整状态，不在 effect 里 setState。
  const [prevDetailRef, setPrevDetailRef] = useState(detailRef)
  if (prevDetailRef !== detailRef) {
    setPrevDetailRef(detailRef)
    if (detailRef && PHASE_REF_RE.test(detailRef)) setSelectedPhase(detailRef)
  }
  const sorted = sortPhases(phases)
  const prompt = completionPrompt(tasks, phases)
  const [roadmapDismissed, dismissRoadmap] = useCardDismissed('roadmap')
  const setDraftFor = useStore((s) => s.setDraft)
  /** 预填 Roadmap 输入框（不发送） */
  const setRoadmapDraft = (text: string): void => setDraftFor(ROADMAP_DRAFT_KEY, text)

  const advance = async (): Promise<void> => {
    if (!prompt) return
    setBusy(true)
    setError(null)
    try {
      await window.flagship.updatePhase(prompt.phase.id, { status: 'done' })
      if (prompt.next) await window.flagship.startPhase(prompt.next.id)
      await refreshBoard()
    } catch (e) {
      setError(errMsg(e))
      await refreshBoard()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="roadmap-panel" data-testid="roadmap-panel">
      {prompt ? (
        <div className="phase-complete-prompt" data-testid="phase-complete-prompt">
          <div>
            <b>{prompt.phase.id} 已完成</b>
            {prompt.next ? `，是否开始下一阶段 ${prompt.next.id}「${prompt.next.title}」？` : '，没有后续阶段。'}
          </div>
          <div className="row actions">
            <button type="button" className="btn small primary" disabled={busy} onClick={() => void advance()} data-testid="phase-advance">
              {prompt.next ? `完成 ${prompt.phase.id} 并开始 ${prompt.next.id}` : `标记 ${prompt.phase.id} 完成`}
            </button>
          </div>
          {error ? <div className="field-error">{error}</div> : null}
        </div>
      ) : null}
      <div className="row actions">
        <button type="button" className="btn small" onClick={() => setAdding(!adding)} data-testid="phase-new">
          {adding ? '收起' : '＋ 新建阶段'}
        </button>
      </div>
      {adding ? (
        <PhaseForm
          submitLabel="创建"
          onSubmit={async (v) => {
            await window.flagship.createPhase({ title: v.title, goal: v.goal, targetDate: v.targetDate || undefined })
            await refreshBoard()
            setAdding(false)
          }}
        />
      ) : null}
      {showRoadmapCard(sorted.length, roadmapDismissed) ? (
        <OnboardingCard
          testid="onboarding-roadmap"
          title="什么是阶段"
          onClose={dismissRoadmap}
          actions={
            <button type="button" className="btn small primary" data-testid="roadmap-plan-btn" onClick={() => setRoadmapDraft(ROADMAP_PLAN_PROMPT)}>
              让 architect 帮我规划阶段
            </button>
          }
        >
          阶段是一批相关任务的里程碑，当前阶段之外的任务暂不开工，团队按阶段推进。你可以自己新建阶段，也可以让 architect 规划：点下面的按钮会把请求填进输入框，确认后发送。
        </OnboardingCard>
      ) : null}
      {sorted.length === 0 ? <div className="empty-hint">还没有阶段。新建阶段后，任务可以归属到阶段；未来阶段的任务暂不派发。</div> : null}
      {sorted.map((p, i) => (
        <PhaseCard key={p.id} phase={p} phases={phases} first={i === 0} last={i === sorted.length - 1} selected={selectedPhase === p.id} onSelect={() => setSelectedPhase(selectedPhase === p.id ? undefined : p.id)} />
      ))}
      <RoadmapInput phase={selectedPhase} onClearPhase={() => setSelectedPhase(undefined)} />
    </div>
  )
}

const ROADMAP_DRAFT_KEY = 'roadmap'

/**
 * Roadmap 面板输入框（TK-233）：和讨论回复框同一套（Enter 发送 / 多行 ⌘Enter、粘贴图片、草稿存 store 不丢）。
 * 发给 architect：选了阶段首行 `[关于阶段 P-n]`，否则 `[关于 Roadmap]`；下方显示最近的往来与 architect 回执。
 */
function RoadmapInput({ phase, onClearPhase }: { phase: string | undefined; onClearPhase(): void }): React.JSX.Element {
  const draft = useStore((s) => s.drafts[ROADMAP_DRAFT_KEY] ?? '')
  const setDraftFor = useStore((s) => s.setDraft)
  const events = useStore((s) => s.events)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ref = useRef<HTMLTextAreaElement>(null)
  const att = useDetailAttachments(ROADMAP_DRAFT_KEY, draft, (t) => setDraftFor(ROADMAP_DRAFT_KEY, t), ref)
  const blockingProps = useRestartBlocker('roadmap-input', draft.trim() !== '' || busy)
  const exchanges = roadmapExchanges(events)

  const send = async (): Promise<void> => {
    if (draft.trim() === '' || busy) return
    setBusy(true)
    setError(null)
    try {
      await window.flagship.sendToRoadmap(phase, att.build())
      att.done()
      setDraftFor(ROADMAP_DRAFT_KEY, '')
    } catch (e) {
      setError(`发送失败：${errMsg(e)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="roadmap-input" data-testid="roadmap-input">
      {exchanges.length > 0 ? (
        <div className="roadmap-exchanges" data-testid="roadmap-exchanges">
          <div className="field-label">最近往来</div>
          {exchanges.map((x) => (
            <div key={x.seq} className="roadmap-exchange">
              <div className="roadmap-ex-user">
                <span className="tag tag-neutral">→ {x.target}</span> {x.text}
              </div>
              <div className="roadmap-ex-reply hint">{x.reply ? `architect：${x.reply.text}` : '等待 architect 回执…'}</div>
            </div>
          ))}
        </div>
      ) : null}
      <div className="roadmap-target" data-testid="roadmap-target">
        <span>{roadmapTargetLabel(phase)}</span>
        {phase ? (
          <button type="button" className="btn small" onClick={onClearPhase} aria-label="取消选中的阶段">
            ✕
          </button>
        ) : null}
      </div>
      <AttachmentStrip images={att.images} onRemove={att.remove} />
      <textarea
        {...blockingProps}
        {...att.handlers}
        ref={ref}
        rows={3}
        value={draft}
        placeholder="让 architect 调整路线图，例如「给 P-2 增加一个验证条件」「P-2 和 P-3 合并」（可粘贴图片，Enter 发送，Shift+Enter 换行）"
        onChange={(e) => att.onTextChange(e.target.value)}
        onKeyDown={(e) => {
          const action = composerKeyAction(composerKeyOf(e), false, draft) // 单行 Enter 发送，多行 ⌘/Ctrl+Enter 发送（TK-255）
          if (action === 'send' || action === 'swallow') e.preventDefault()
          if (action === 'send') void send()
        }}
        data-testid="roadmap-textarea"
      />
      <div className="drawer-reply-bar">
        {error || att.error ? <span className="composer-error">{error ?? att.error}</span> : <span />}
        <button type="button" className="btn primary" disabled={busy || draft.trim() === ''} onClick={() => void send()} title={sendButtonTitle(draft, isMacPlatform())} data-testid="roadmap-send">
          发送 <span className="send-hint">{sendKeyHint(draft, isMacPlatform())}</span>
        </button>
      </div>
    </div>
  )
}
