import { TIER_LABEL, workerTier } from '@shared/dispatchRules'
import { effectiveReleaseBranch } from '@shared/release'
import { Who } from '../useNames'
import { OnboardingCard, useCardDismissed } from './OnboardingCard'
import { START_EXAMPLES } from '../onboardingLogic'
import { useTypingPing } from '../useTypingPing'
import { isWorker } from '@shared/roles'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { stripForm } from '@flagship/board-core'
import { entryBody, type TimelineEntry } from '@shared/timeline'
import { quoteMarkdown } from '../boardMenu'
import { useDirectMode } from './timeline/badges'
import { MainTimeline } from './MainTimeline'
import { MultilineHint, useMultilineHint } from './MultilineHint'
import { useStore } from '../store'
import { useFocusRequest } from '../useFocusRequest'
import { shouldCloseDrawerOnMainFocus } from '../drawerLogic'
import { useRestartBlocker } from '../useRestartBlocker'
import { autoGrowHeight, composerKeyAction, composerKeyOf, composerPlaceholder, isMacPlatform, sendButtonTitle, sendKeyHint, insertAtCaret, removePlaceholder, shouldRestoreCaret, syncAttachments } from '../composerLogic'
import { replyToOf } from '@shared/reply'
import { ProjectIconView } from './ProjectIconView'
import { AttachmentStrip } from './Attachments'
import { ingestFiles } from '../attachmentPaste'
import { dropMissingImages, EMPTY_MAIN_DRAFT, type DraftImage, type DraftReply } from '../mainDraft'
import { applySkill, filterSkills, skillTrigger, skillWatermark, type SkillEntry, type SkillTrigger } from '@shared/skills'
import type { RepoFileSearch } from '@shared/discussionRepo'
import { objectKindOf, targetLabel, type MentionObject } from '@shared/mentionObject'
import { AttentionBar } from './AttentionBar'
import { useNow } from '../useNow'
import { useWaitOf } from '../useWait'
import { applyMention, fileCandidates, mentionToken, removeMention, filterCandidates, MENTION_GROUP_LABEL, mentionTrigger, serializeMentions, tokenBeforeCaret, tokenTable, toCandidates, type MentionCandidate, type MentionTrigger } from '../mentionLogic'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 只回收粘贴时创建的 blob URL（恢复出来的 data URL 不需要）。 */
function revokeUrl(url: string): void {
  if (url.startsWith('blob:')) URL.revokeObjectURL(url)
}

function MentionPicker({
  items,
  active,
  onPick,
  onHover
}: {
  items: MentionCandidate[]
  active: number
  onPick(c: MentionCandidate): void
  onHover(i: number): void
}): React.JSX.Element {
  return (
    <div className="mention-picker" role="listbox" aria-label="选择要 @ 的会话或对象">
      {items.length === 0 ? <div className="mention-empty">没有匹配的会话、讨论、任务或阶段</div> : null}
      {items.map((c, i) => (
        <Fragment key={`${c.kind}:${c.name}`}>
          {i === 0 || items[i - 1].kind !== c.kind ? <div className="mention-group">{MENTION_GROUP_LABEL[c.kind]}</div> : null}
        <div
          role="option"
          aria-selected={i === active}
          className={`mention-item${i === active ? ' active' : ''}${c.disabled ? ' disabled' : ''}`}
          aria-disabled={c.disabled === true}
          // mousedown 而非 click：避免输入框先失焦
          onMouseDown={(e) => {
            e.preventDefault()
            onPick(c)
          }}
          onMouseEnter={() => onHover(i)}
        >
          {c.kind === 'discussion' || c.kind === 'task' || c.kind === 'phase' || c.kind === 'file' ? null : <span className={`dot dot-${c.status}`} />}
          <span className="mention-role">{c.display ?? c.role}</span>
          {c.ref && c.ref !== (c.display ?? c.role) ? <span className="worker-ref">({c.ref})</span> : null}
          {c.summary ? <span className="mention-summary">- {c.summary}</span> : null}
        </div>
        </Fragment>
      ))}
    </div>
  )
}

/** `/` 弹出的 skill 列表（TK-337）：与 @ 列表同一套样式，行内显示 `/名字`、描述（截断）、来源标签。 */
function SkillPicker({ items, active, onPick, onHover }: { items: SkillEntry[]; active: number; onPick(s: SkillEntry): void; onHover(i: number): void }): React.JSX.Element {
  return (
    <div className="mention-picker skill-picker" role="listbox" aria-label="选择要使用的 skill" data-testid="skill-picker">
      {items.map((sk, i) => (
        <div
          key={sk.name}
          role="option"
          aria-selected={i === active}
          className={`mention-item${i === active ? ' active' : ''}`}
          data-testid="skill-item"
          // mousedown 而非 click：避免输入框先失焦
          onMouseDown={(e) => {
            e.preventDefault()
            onPick(sk)
          }}
          onMouseEnter={() => onHover(i)}
        >
          <span className="mention-role">/{sk.name}</span>
          {sk.description ? <span className="mention-summary">{sk.description}</span> : null}
          <span className="skill-source">{sk.source}</span>
        </div>
      ))}
    </div>
  )
}

/** 输入框里 `/名字 ` 之后的灰色水印（TK-337）：叠在 textarea 上、不挡点击；前缀用透明字占位，字体 / 内边距取自同级 textarea 的计算样式。 */
function SkillWatermark({ text, prefix }: { text: string; prefix: string }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [style, setStyle] = useState<React.CSSProperties>({})
  useLayoutEffect(() => {
    const ta = ref.current?.parentElement?.querySelector('textarea')
    if (!ta) return
    const cs = getComputedStyle(ta)
    setStyle({
      font: cs.font,
      letterSpacing: cs.letterSpacing,
      lineHeight: cs.lineHeight,
      padding: `calc(${cs.paddingTop} + ${cs.borderTopWidth}) calc(${cs.paddingRight} + ${cs.borderRightWidth}) 0 calc(${cs.paddingLeft} + ${cs.borderLeftWidth})`
    })
  }, [])
  return (
    <div ref={ref} className="skill-watermark" aria-hidden="true" data-testid="skill-watermark" style={style}>
      <span className="skill-watermark-prefix">{prefix}</span>
      <span className="skill-watermark-text">{text}</span>
    </div>
  )
}

export function MainEntry(): React.JSX.Element {
  const direct = useDirectMode()
  const monitors = useStore((s) => s.monitors)
  const timeline = useRef<{ toBottom(): void }>(null)
  const sendUserInput = useStore((s) => s.sendUserInput)
  // 草稿（文本、光标、待发送的图片）存在 store 里，按项目区分：切换到会话终端再回来、重启 app 后都还在（TK-68）。
  const slug = useStore((s) => s.currentSlug) ?? ''
  const mainDraft = useStore((s) => s.mainDrafts[slug]) ?? EMPTY_MAIN_DRAFT
  const patchDraft = useStore((s) => s.patchMainDraft)
  const clearDraft = useStore((s) => s.clearMainDraft)
  const loadDraftFor = useStore((s) => s.loadMainDraft)
  const draft = mainDraft.text
  useTypingPing(draft)
  // 待发送的图片挂在输入框外面，文本里是 `[Image #n]` 占位符。
  const images = mainDraft.images
  const setDraft = (text: string): void => patchDraft(slug, { text })
  /** 以 store 里最新的草稿为准修改图片列表（粘贴是异步的，不能用渲染时的快照）。 */
  const updateImages = (fn: (prev: DraftImage[]) => DraftImage[]): void => patchDraft(slug, { images: fn(useStore.getState().mainDrafts[slug]?.images ?? []) })
  const [pasteError, setPasteError] = useState<string | null>(null)
  const sessions = useStore((s) => s.sessions)
  const schedulers = useStore((s) => s.schedulers)
  const project = useStore((s) => s.projects.find((p) => p.slug === s.currentSlug))
  const taRef = useRef<HTMLTextAreaElement>(null)
  const multilineHint = useMultilineHint()
  useFocusRequest('main', taRef)
  const [caret, setCaretState] = useState(mainDraft.caret)
  const setCaret = (c: number): void => {
    setCaretState(c)
    patchDraft(slug, { caret: c })
  }
  const [pickerDismissed, setPickerDismissed] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const trigger: MentionTrigger | null = pickerDismissed ? null : mentionTrigger(draft, caret)
  const discussions = useStore((s) => s.discussions)
  const tasks = useStore((s) => s.tasks)
  const phases = useStore((s) => s.phases)
  const target: MentionObject | undefined = mainDraft.target
  const waitOf = useWaitOf(useNow())
  const candidates = useMemo(
    () => toCandidates(sessions, Object.fromEntries((project?.sessions ?? []).filter((c) => isWorker(c)).map((c) => [c.role, `${TIER_LABEL[workerTier(c)]}档`])), monitors, schedulers, { discussions, tasks, phases, waitOf, hasRelease: effectiveReleaseBranch(project) !== undefined }, project?.sessions ?? []),
    [sessions, project, monitors, schedulers, discussions, tasks, phases, waitOf]
  )
  // @ 文件补全（D-74）：向主进程的文件索引查（含「新建文档」项）；过期结果丢弃
  const [fileSearch, setFileSearch] = useState<{ query: string; result: RepoFileSearch } | null>(null)
  const fileQuery = trigger?.query
  useEffect(() => {
    if (fileQuery === undefined) return
    let alive = true
    window.flagship
      .repoFileSearch(fileQuery)
      .then((result) => alive && setFileSearch({ query: fileQuery, result }))
      .catch(() => alive && setFileSearch(null))
    return () => {
      alive = false
    }
  }, [fileQuery])
  const files = fileCandidates(fileSearch && fileSearch.query === fileQuery ? fileSearch.result : null)
  // 已选定目标对象（一条消息只对应一个对象）：不能再 @ 会话，只能换选另一个对象
  const matches = trigger ? [...filterCandidates(target ? candidates.filter((c) => c.kind === 'discussion' || c.kind === 'task' || c.kind === 'phase') : candidates, trigger.query), ...files] : []
  const pickerOpen = trigger !== null
  // `/` skill 列表（TK-337）：输入框开头 / 行首输入 `/` 时弹出；没有匹配项时不拦截 Enter（按普通消息发送）
  const skillTrig: SkillTrigger | null = pickerDismissed || trigger !== null ? null : skillTrigger(draft, caret)
  const [skills, setSkills] = useState<SkillEntry[]>([])
  const skillActive = skillTrig !== null
  useEffect(() => {
    if (!skillActive) return
    let alive = true
    void window.flagship.listSkills(slug).then((l) => alive && setSkills(l)).catch(() => undefined)
    return () => {
      alive = false
    }
  }, [skillActive, slug])
  const skillMatches = skillTrig ? filterSkills(skills, skillTrig.query) : []
  const skillOpen = skillMatches.length > 0
  const skillIdx = Math.min(activeIdx, Math.max(0, skillMatches.length - 1))
  const pickSkill = (sk: SkillEntry): void => {
    if (!skillTrig) return
    const r = applySkill(draft, caret, skillTrig, sk.name)
    setDraft(r.text)
    setCaret(r.caret)
    setActiveIdx(0)
    restoreCaret(r.text, r.caret)
  }
  // 补全后、参数还没输入时在 `/名字 ` 后面显示灰色水印
  const watermark = skillWatermark(draft, skills)
  // 输入框里的标签（`@显示名 (编号)`）：退格整体删除，提交时序列化为 `@编号`
  const tokens = useMemo(() => tokenTable(candidates), [candidates])
  const active = Math.min(activeIdx, Math.max(0, matches.length - 1))

  /**
   * 选中候选后下一帧把焦点与光标放回替换后的位置。
   * 若这一帧之前用户已经接着输入（输入框内容已不是替换结果），就不再动光标：
   * 否则光标会被拉回旧位置，快速输入的首字被挤到末尾（TK-240：「先按这个方向推进」变成「按这个方向推进先」）。
   */
  const restoreCaret = (text: string, pos: number): void => {
    requestAnimationFrame(() => {
      const ta = taRef.current
      if (!ta) return
      ta.focus()
      // 这一帧若已被用户全选 / 改动（TK-553），就不再把选区收成光标
      if (shouldRestoreCaret({ value: ta.value, selectionStart: ta.selectionStart, selectionEnd: ta.selectionEnd }, text)) ta.setSelectionRange(pos, pos)
    })
  }
  const pick = (c: MentionCandidate): void => {
    if (!trigger || c.disabled) return
    const kind = c.kind === 'discussion' || c.kind === 'task' || c.kind === 'phase' || c.kind === 'file' ? c.kind : undefined
    if (kind) {
      const r = removeMention(draft, caret, trigger)
      patchDraft(slug, { text: r.text, caret: r.caret, target: { kind, id: c.role, title: c.title ?? '' } })
      setCaretState(r.caret)
      setActiveIdx(0)
      restoreCaret(r.text, r.caret)
      return
    }
    const r = applyMention(draft, caret, trigger, mentionToken(c))
    setDraft(r.text)
    setCaret(r.caret)
    setActiveIdx(0)
    restoreCaret(r.text, r.caret)
  }
  const [startDismissed, dismissStart] = useCardDismissed('start')
  /** 示例输入：只填入输入框（光标放到末尾并聚焦），不发送（TK-453） */
  const pickExample = (text: string): void => {
    setDraft(text)
    setCaret(text.length)
    restoreCaret(text, text.length)
  }
  const [sending, setSending] = useState(false)
  const reply: DraftReply | undefined = mainDraft.reply
  const startReply = (e: TimelineEntry): void => {
    const snap = replyToOf({ ...e, text: stripForm(entryBody(e)) })
    // 讨论记录、任务留言和提问卡片：回复发到那个讨论 / 任务里
    const record = e.objects?.find((o) => o.no !== undefined)?.object
    const ref = e.kind === 'question_to_user' ? e.ref : record
    patchDraft(slug, { reply: { seq: snap.seq, actor: snap.actor, ts: snap.ts, excerpt: snap.excerpt, kind: e.kind, ...(ref ? { ref } : {}) } })
    requestAnimationFrame(() => taRef.current?.focus())
  }
  const [sendError, setSendError] = useState<string | null>(null)
  // 未发送的内容或进行中的发送：新版本安装后的自动重启会等待。
  const dirty = draft.trim() !== '' || images.length > 0 || reply !== undefined || target !== undefined || sending
  const blockingProps = useRestartBlocker('main-entry', dirty)

  // 挂载时恢复：载入持久化的草稿（store 里没有时），把没有缩略图的图片读回（恢复自 localStorage），
  // 文件已不存在的附件移除（连同占位符）并提示一次；光标回到上次的位置。
  useEffect(() => {
    if (slug === '') return
    const draftNow = loadDraftFor(slug) ?? useStore.getState().mainDrafts[slug]
    if (!draftNow) return
    const ta = taRef.current
    if (ta) {
      ta.setSelectionRange(draftNow.caret, draftNow.caret)
      setCaretState(draftNow.caret)
    }
    const pending = draftNow.images.filter((i) => i.url === '')
    if (pending.length === 0) return
    let live = true
    void (async () => {
      const exists = new Map<number, boolean>()
      const urls = new Map<number, string>()
      await Promise.all(
        pending.map(async (i) => {
          try {
            urls.set(i.n, await window.flagship.readAttachment(i.path))
            exists.set(i.n, true)
          } catch {
            exists.set(i.n, false)
          }
        })
      )
      if (!live) return
      const cur = useStore.getState().mainDrafts[slug]
      if (!cur) return
      const withUrls = { ...cur, images: cur.images.map((i) => (urls.has(i.n) ? { ...i, url: urls.get(i.n) as string } : i)) }
      const { draft: cleaned, removed } = dropMissingImages(withUrls, exists, removePlaceholder)
      patchDraft(slug, { text: cleaned.text, images: cleaned.images })
      if (removed.length > 0) setPasteError(`有 ${removed.length} 张图片已不存在（${removed.map((n) => `#${n}`).join('、')}），已从草稿中移除`)
    })()
    return () => {
      live = false
    }
    // 只在挂载 / 换项目时恢复一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug])
  // 输入框随内容增高（上限 12 行，超出滚动）；发送后草稿清空，高度随之恢复。
  useLayoutEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    const lh = parseFloat(getComputedStyle(ta).lineHeight)
    const { height, scroll } = autoGrowHeight(ta.scrollHeight, Number.isFinite(lh) ? lh : 20)
    ta.style.height = `${height}px`
    ta.style.overflowY = scroll ? 'auto' : 'hidden'
  }, [draft])

  /** 文本变化：同步附件（手动删掉占位符 → 对应图片移除）。 */
  function changeDraft(text: string): void {
    const prev = useStore.getState().mainDrafts[slug]?.images ?? []
    const kept = syncAttachments(text, prev)
    if (kept !== prev) for (const i of prev) if (!kept.includes(i)) revokeUrl(i.url)
    patchDraft(slug, { text, images: [...kept] })
  }

  function removeImage(n: number): void {
    const img = images.find((i) => i.n === n)
    if (img) revokeUrl(img.url)
    changeDraft(removePlaceholder(useStore.getState().mainDrafts[slug]?.text ?? draft, n))
  }

  /** 把文本插到输入框光标 / 选区处，并把光标放到其后。 */
  function insertText(insert: string): void {
    const ta = taRef.current
    const start = ta?.selectionStart ?? draft.length
    const end = ta?.selectionEnd ?? draft.length
    const r = insertAtCaret(draft, start, end, insert)
    changeDraft(r.text)
    setCaret(r.caret)
    requestAnimationFrame(() => {
      taRef.current?.focus()
      taRef.current?.setSelectionRange(r.caret, r.caret)
    })
  }

  /** 粘贴 / 拖放文件：从 Finder 复制的文件（含图片文件）把绝对路径放进文本框；剪贴板里的截图作为图片附件。 */
  async function takeFiles(files: File[]): Promise<void> {
    setPasteError(null)
    const r = await ingestFiles(files, {
      pathForFile: (f) => window.flagship.pathForFile(f),
      saveAttachment: (bytes, mime) => window.flagship.saveAttachment(bytes, mime),
      createUrl: (f) => URL.createObjectURL(f),
      nextNumber: () => {
        const n = (useStore.getState().mainDrafts[slug]?.issued ?? 0) + 1
        patchDraft(slug, { issued: n })
        return n
      }
    })
    if (r.saved.length > 0) updateImages((prev) => [...prev, ...r.saved])
    if (r.parts.length > 0) insertText(r.parts.join(' '))
    if (r.errors.length > 0) setPasteError(r.errors.join('；'))
    else if (r.notImage) setPasteError('剪贴板里的内容不是图片或文件')
  }

  async function submit(): Promise<void> {
    const text = serializeMentions(draft.trim(), tokens)
    if (!draft.trim() || sending) return
    setSending(true)
    setSendError(null)
    try {
      // 只发送文本里仍有占位符的图片（手动删掉占位符的已同步移除）。
      const attachments = syncAttachments(draft, images).map(({ n, path, mime }) => ({ n, path, mime }))
      if (target) {
        // 目标对象在本项目：直接投递到讨论 / 任务 / 阶段，不经 triage（TK-230）
        if (target.kind === 'file') {
          // @文件（D-74）：已绑定的讨论追加留言（定论的重开）；未绑定 / 不存在的新建讨论并绑定，交 architect
          await window.flagship.sendToFiles([target.id], text, attachments)
          await useStore.getState().refreshBoard()
        } else {
          await window.flagship.sendToObject(target.kind, target.id, text, attachments, true)
          await useStore.getState().refreshBoard()
        }
        for (const i of images) revokeUrl(i.url)
        clearDraft(slug)
        timeline.current?.toBottom()
        return
      }
      const kind = reply?.ref ? objectKindOf(reply.ref) : undefined
      if (reply?.ref && kind) {
        // 不走 triage；提问卡片就是那个讨论，不用再引用一遍
        await window.flagship.sendToObject(kind, reply.ref, reply.kind === 'question_to_user' ? text : `${quoteMarkdown(reply.excerpt)}${text}`, attachments)
        await useStore.getState().refreshBoard()
      } else {
        await sendUserInput(text, attachments, reply?.seq)
      }
      for (const i of images) revokeUrl(i.url)
      clearDraft(slug) // 发送成功才清空（内存与 localStorage）；失败保留，用户可以重试
      timeline.current?.toBottom()
    } catch (e) {
      setSendError(`发送失败：${errMsg(e)}`)
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="main-entry">
      {slug !== '' ? (
        <MainTimeline
          key={slug}
          ref={timeline}
          slug={slug}
          onReply={startReply}
          startDismissed={startDismissed}
          startCard={
            <OnboardingCard testid="onboarding-start" title="开始吧" examples={START_EXAMPLES} onPickExample={pickExample} onClose={dismissStart}>
              在下面的输入框里用大白话描述你想做的事。{direct ? '消息直接送给 Architect，它' : 'triage 会把它交给 architect，architect '}有不确定的地方，会在右侧「讨论」里向你提问，你回答后团队才会开工。
            </OnboardingCard>
          }
          empty={<div className="empty-hint">还没有事件。在下方输入需求，{direct ? '直接送给 Architect' : '交给 triage 会话处理'}。</div>}
        />
      ) : (
        <div className="timeline" data-testid="timeline" />
      )}
      <AttentionBar />
      <div className="composer">
        {reply ? (
          <div className="reply-bar" data-testid="reply-bar">
            <span className="reply-bar-text">
              回复 <b><Who name={reply.actor} plain /></b> · {reply.excerpt.split('\n')[0].slice(0, 80)}
              {reply.ref ? (reply.kind === 'question_to_user' ? '（将回复到对应讨论）' : `（将发到 ${reply.ref}）`) : ''}
            </span>
            <button type="button" className="reply-bar-close" aria-label="取消回复" onClick={() => patchDraft(slug, { reply: undefined })}>
              ×
            </button>
          </div>
        ) : null}
        {target ? (
          <div className="reply-bar target-bar" data-testid="target-bar">
            <span className="reply-bar-text">
              → {targetLabel(target)}
              {target.title ? ` · ${target.title.slice(0, 60)}` : ''}
            </span>
            <button type="button" className="reply-bar-close" aria-label="取消目标对象" onClick={() => patchDraft(slug, { target: undefined })}>
              ×
            </button>
          </div>
        ) : null}
        {sendError ? <div className="composer-error">{sendError}</div> : null}
        {pasteError ? <div className="composer-error">{pasteError}</div> : null}
        <AttachmentStrip images={images} onRemove={removeImage} />
        {pickerOpen ? <MentionPicker items={matches} active={active} onPick={pick} onHover={setActiveIdx} /> : null}
        {skillOpen ? <SkillPicker items={skillMatches} active={skillIdx} onPick={pickSkill} onHover={setActiveIdx} /> : null}
        <div className="composer-field">
          <MultilineHint hint={multilineHint} />
          {watermark ? <SkillWatermark text={watermark} prefix={draft} /> : null}
          <textarea
            {...blockingProps}
            ref={taRef}
            value={draft}
            rows={3}
            onFocus={() => {
              // 主入口输入框一获得焦点（点击 / ⌘E / Tab / 程序化聚焦）就收起已打开的详情面板（TK-196）；用 getState 读取，不订阅 detailRef
              const st = useStore.getState()
              if (shouldCloseDrawerOnMainFocus(st.detailRef, st.detailPinned)) st.closeDetail()
            }}
            placeholder={composerPlaceholder(project?.name)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files)
              if (files.length === 0) return // 纯文本：走默认粘贴
              e.preventDefault()
              void takeFiles(files)
            }}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('Files')) e.preventDefault()
            }}
            onDrop={(e) => {
              const files = Array.from(e.dataTransfer.files)
              if (files.length === 0) return
              e.preventDefault()
              void takeFiles(files)
            }}
            onChange={(e) => {
              changeDraft(e.target.value)
              setCaret(e.target.selectionStart)
              setPickerDismissed(false)
              setActiveIdx(0)
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Backspace' && !e.metaKey && !e.altKey && !e.ctrlKey) {
                const ta = e.currentTarget
                const hit = ta.selectionStart === ta.selectionEnd ? tokenBeforeCaret(draft, ta.selectionStart, tokens.keys()) : null
                if (hit) {
                  e.preventDefault()
                  const next = draft.slice(0, hit.start) + draft.slice(hit.end)
                  changeDraft(next)
                  setCaret(hit.start)
                  restoreCaret(next, hit.start)
                  return
                }
              }
              multilineHint.noteKey(composerKeyOf(e), draft)
              const action = composerKeyAction(composerKeyOf(e), pickerOpen || skillOpen, draft)
              if (skillOpen) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  setActiveIdx((skillIdx + (e.key === 'ArrowDown' ? 1 : skillMatches.length - 1)) % skillMatches.length)
                  return
                }
                if (action === 'pick') {
                  e.preventDefault()
                  if (skillMatches[skillIdx]) pickSkill(skillMatches[skillIdx])
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setPickerDismissed(true)
                  return
                }
              }
              if (pickerOpen) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  if (matches.length > 0) setActiveIdx((active + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length)
                  return
                }
                if (action === 'pick') {
                  e.preventDefault()
                  if (matches[active]) pick(matches[active])
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setPickerDismissed(true)
                  return
                }
              }
              // 单行模式 Enter 发送；Shift+Enter 换行并进入多行模式，多行模式下 Enter 换行、⌘/Ctrl+Enter 发送（TK-255）
              if (action === 'send') {
                e.preventDefault()
                void submit()
              } else if (action === 'swallow') {
                e.preventDefault()
              }
            }}
          />
        </div>
        <button type="button" className="btn primary" title={sendButtonTitle(draft, isMacPlatform())} disabled={sending || !draft.trim()} onClick={() => void submit()}>
          {project ? <ProjectIconView project={project} size={32} /> : null}
          <span className="send-label">
            发送 <span className="send-hint" data-testid="send-hint">{sendKeyHint(draft, isMacPlatform())}</span>
          </span>
        </button>
      </div>
    </div>
  )
}
