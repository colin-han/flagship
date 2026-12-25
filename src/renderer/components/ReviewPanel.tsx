import { useState } from 'react'
import { groupFiles } from '@shared/review/reviewDiff'
import type { ReviewFile, ReviewVersion } from '@shared/review/types'
import { directCheckView, lineKey, loadReviewLayout, openByDefault, saveReviewLayout, shownInline, testCheckView, type CheckView, type PlacedDraft, type PlacedThread, type ReviewLayout } from '../reviewLogic'
import { useRestartBlocker } from '../useRestartBlocker'
import { useTypingPing } from '../useTypingPing'
import type { ReviewState } from '../useReview'
import { isUserAuthor } from '@flagship/board-core'
import { Markdown } from './Markdown'
import { RefText } from './RefText'
import { ReviewDiff } from './ReviewDiff'
import { Who } from '../useNames'

const GROUP_LABEL = { code: '功能代码', test: '单元测试' } as const
const CHANGE_LABEL: Record<ReviewFile['change'], string> = { added: '新增', deleted: '删除', renamed: '改名', modified: '' }

const rangeText = (a: { start: number; end: number }): string => (a.start === a.end ? `第 ${a.start} 行` : `第 ${a.start}–${a.end} 行`)

function Stat({ added, removed }: { added: number; removed: number }): React.JSX.Element {
  return (
    <span className="review-stat">
      <span className="review-add">+{added}</span> <span className="review-del">−{removed}</span>
    </span>
  )
}

function Checks({ title, check, testId }: { title: string; check: CheckView; testId: string }): React.JSX.Element {
  const label = <span className={`review-check-${check.tone}`}>{check.label}</span>
  if (check.runs.length === 0)
    return (
      <div className="review-check" data-testid={testId}>
        {title}：{label}
      </div>
    )
  return (
    <details className="review-check" data-testid={testId}>
      <summary>
        {title}：{label}
      </summary>
      {check.runs.map((r, i) => (
        <details key={i} className="review-run" open={r.status === 'failed'}>
          <summary>
            {r.status === 'passed' ? '✓' : r.status === 'failed' ? '✗' : '…'} <code>{r.command}</code>
          </summary>
          <pre>{r.output === '' ? '（没有输出）' : r.output}</pre>
        </details>
      ))}
    </details>
  )
}

function DraftCard({ draft, review, reopening }: { draft: PlacedDraft; review: ReviewState; reopening: boolean }): React.JSX.Element {
  const editing = review.editing === draft.id
  const blocking = useRestartBlocker(`review-draft:${draft.id}`, editing && draft.body.trim() !== '')
  useTypingPing(draft.body)
  const kind = reopening ? '重新打开' : draft.threadId !== undefined ? '回复' : draft.anchor && !draft.place?.outdated ? rangeText({ start: draft.place?.start ?? draft.anchor.start, end: draft.place?.end ?? draft.anchor.end }) : '针对旧版'
  return (
    <div className="review-card review-draft" data-testid="review-draft">
      <div className="review-card-head">
        <span>{kind}</span>
        <span className="tag">未提交</span>
      </div>
      {editing ? (
        <>
          <textarea
            {...blocking}
            autoFocus
            rows={3}
            value={draft.body}
            placeholder={reopening ? '说明为什么重新打开（可以不写）' : '写下意见，写完一起提交'}
            data-testid="review-draft-input"
            onChange={(e) => review.editDraft(draft.id, e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) {
                e.preventDefault()
                e.stopPropagation()
                review.finishDraft(draft.id)
              }
            }}
          />
          <div className="review-card-actions">
            <button type="button" className="btn small" data-testid="review-draft-done" onClick={() => review.finishDraft(draft.id)}>
              写好了
            </button>
            <button type="button" className="btn small" onClick={() => review.removeDraft(draft.id)}>
              删除
            </button>
          </div>
        </>
      ) : (
        <>
          {draft.body.trim() === '' ? null : <Markdown>{draft.body}</Markdown>}
          <div className="review-card-actions">
            <button type="button" className="link-btn" onClick={() => review.setEditing(draft.id)}>
              修改
            </button>
            <button type="button" className="link-btn" onClick={() => review.removeDraft(draft.id)}>
              删除
            </button>
          </div>
        </>
      )}
    </div>
  )
}

function ThreadCard({ thread, review, open, detached }: { thread: PlacedThread; review: ReviewState; open: boolean; /** 不在代码行下面显示：要写明位置，并能看到当时的代码 */ detached: boolean }): React.JSX.Element {
  const reply = review.drafts.find((d) => d.threadId === thread.id)
  const { anchor, place } = thread
  return (
    <div className={`review-card${thread.resolved ? ' resolved' : ''}`} data-testid="review-thread" data-thread={thread.id} data-outdated={place.outdated}>
      <div className="review-card-head">
        <span className="mono">{thread.id}</span>
        {detached ? (
          <span>
            第 {anchor.version} 版 {rangeText(anchor)}
            {anchor.side === 'old' ? '（改动前）' : ''}
          </span>
        ) : anchor.start !== anchor.end ? (
          <span>{rangeText({ start: place.start ?? anchor.start, end: place.end ?? anchor.end })}</span>
        ) : null}
        {place.outdated ? <span className="tag review-outdated">针对旧版</span> : null}
        {thread.resolved ? <span className="tag review-resolved">已解决</span> : null}
      </div>
      {detached ? (
        <details className="review-old-code" data-testid="review-old-code">
          <summary>当时的代码</summary>
          <pre>{anchor.code.map((l, i) => `${anchor.start + i}  ${l}`).join('\n')}</pre>
        </details>
      ) : null}
      {thread.entries.map((e, i) => (
        <div key={i} className="review-entry">
          <span className="review-author">{isUserAuthor(e.author) ? '你' : <Who name={e.author} plain />}：</span>
          {e.body === '' ? <span className="hint">{e.action === 'reopen' ? '重新打开' : '已解决'}</span> : <Markdown>{e.body}</Markdown>}
        </div>
      ))}
      {reply ? <DraftCard draft={reply} review={review} reopening={thread.resolved} /> : null}
      {open && !reply ? (
        <div className="review-card-actions">
          <button type="button" className="link-btn" data-testid={thread.resolved ? 'review-reopen' : 'review-reply'} onClick={() => review.addDraft({ threadId: thread.id })}>
            {thread.resolved ? '重新打开' : '回复'}
          </button>
        </div>
      ) : null}
    </div>
  )
}

function Images({ file }: { file: ReviewFile }): React.JSX.Element {
  const side = (label: string, src: string | undefined, none: string): React.JSX.Element => (
    <figure className="review-image">
      <figcaption>{label}</figcaption>
      {src === undefined ? <div className="hint">{none}</div> : <img src={src} alt={`${label}：${file.path}`} />}
    </figure>
  )
  return (
    <div className="review-images" data-testid="review-images">
      {side('改动前', file.oldImage, '没有这张图片')}
      {side('改动后', file.newImage, '已删除')}
    </div>
  )
}

function FileBlock({ file, review, layout, open }: { file: ReviewFile; review: ReviewState; layout: ReviewLayout; open: boolean }): React.JSX.Element {
  const view = review.view as NonNullable<ReviewState['view']>
  const [toggled, setToggled] = useState<boolean | null>(null)
  const threads = view.threads.filter((t) => t.place.path === file.path)
  const drafts = review.drafts.filter((d) => d.anchor && d.place?.path === file.path)
  const expanded = toggled ?? openByDefault(file, threads.length + drafts.length > 0)
  const inline = (x: { anchor?: PlacedThread['anchor']; place?: PlacedThread['place'] }): boolean => x.anchor !== undefined && x.place !== undefined && shownInline(x.anchor.side, x.place, view.files, view.mode)
  const at = <T extends { anchor?: PlacedThread['anchor']; place?: PlacedThread['place'] }>(list: readonly T[], key: string): T[] => list.filter((x) => inline(x) && x.anchor && lineKey(x.anchor.side, x.place?.end ?? 0) === key)
  const slots = new Set([...threads, ...drafts].filter(inline).map((x) => lineKey(x.anchor?.side ?? 'new', x.place?.end ?? 0)))
  const detachedThreads = threads.filter((t) => !inline(t))
  const detachedDrafts = drafts.filter((d) => !inline(d))
  const hasText = file.oldText !== undefined || file.newText !== undefined
  return (
    <div className="review-file" data-testid="review-file" data-path={file.path}>
      <button type="button" className="review-file-head" aria-expanded={expanded} data-testid="review-file-toggle" onClick={() => setToggled(!expanded)}>
        <span className="caret">{expanded ? '▾' : '▸'}</span>
        <span className="review-path">{file.oldPath !== undefined ? `${file.oldPath} → ${file.path}` : file.path}</span>
        {CHANGE_LABEL[file.change] ? <span className="tag">{CHANGE_LABEL[file.change]}</span> : null}
        {threads.length + drafts.length > 0 ? <span className="tag">{threads.length + drafts.length} 条意见</span> : null}
        <Stat added={file.added} removed={file.removed} />
      </button>
      {expanded ? (
        <>
          {file.note !== undefined ? <div className="hint review-note">{file.note}</div> : null}
          {detachedThreads.map((t) => (
            <ThreadCard key={t.id} thread={t} review={review} open={open} detached />
          ))}
          {detachedDrafts.map((d) => (
            <DraftCard key={d.id} draft={d} review={review} reopening={false} />
          ))}
          {file.kind === 'image' ? <Images file={file} /> : null}
          {file.kind === 'binary' ? <div className="hint review-note">二进制文件，已改动</div> : null}
          {hasText ? (
            <ReviewDiff
              file={file}
              layout={layout}
              slots={slots}
              oldSide={view.mode === 'base'}
              onComment={open ? (side, start, end) => review.addDraft({ anchor: { path: file.path, side, start, end } }) : undefined}
              below={(key) => (
                <>
                  {at(threads, key).map((t) => (
                    <ThreadCard key={t.id} thread={t} review={review} open={open} detached={false} />
                  ))}
                  {at(drafts, key).map((d) => (
                    <DraftCard key={d.id} draft={d} review={review} reopening={false} />
                  ))}
                </>
              )}
            />
          ) : null}
        </>
      ) : null}
    </div>
  )
}

/** 审查讨论的改动区：合入到哪里、版本、检查结果、按组列出的 diff 与按行意见。open = 审查还没结束，可以写意见。 */
export function ReviewPanel({ review, open }: { review: ReviewState; open: boolean }): React.JSX.Element {
  const [layout, setLayout] = useState<ReviewLayout>(() => loadReviewLayout(localStorage))
  const { view } = review
  if (!view) return <div className="review" data-testid="review-panel">{review.error ? <div className="composer-error">{review.error}</div> : <div className="hint">改动加载中…</div>}</div>
  const latest = view.versions[view.versions.length - 1] as ReviewVersion
  const version = view.versions.find((v) => v.n === view.version) as ReviewVersion
  const paths = new Set(view.files.map((f) => f.path))
  const restThreads = view.threads.filter((t) => !paths.has(t.place.path))
  const restDrafts = review.drafts.filter((d) => d.anchor && !paths.has(d.place?.path ?? ''))
  const pick = (l: ReviewLayout): void => {
    setLayout(l)
    saveReviewLayout(localStorage, l)
  }
  return (
    <div className="review" data-testid="review-panel">
      {review.error ? <div className="composer-error">{review.error}</div> : null}
      {view.approval ? (
        <div className="review-approval" data-testid="review-approval">
          你已同意合入第 {view.approval.version} 版{view.approval.reason ? <>，还没合入：{view.approval.reason}</> : '，正在合入…'}
          <div className="hint">再提意见会取消这次合入</div>
        </div>
      ) : null}
      {view.undo ? (
        <div className="review-approval" data-testid="review-undo">
          {view.undo.discussion ? (
            <>
              撤销的审查：<RefText text={view.undo.discussion} />
            </>
          ) : (
            '已要求撤销，Architect 正在做反向改动'
          )}
        </div>
      ) : null}
      <div className="review-bar">
        <span data-testid="review-target">
          合入到：<code>{view.targetBranch}</code>
        </span>
        <select
          className="ui-select"
          aria-label="版本"
          data-testid="review-version"
          value={review.target.version ?? latest.n}
          onChange={(e) => {
            const n = Number(e.target.value)
            review.show(n === latest.n ? undefined : n, review.target.mode)
          }}
        >
          {[...view.versions].reverse().map((v) => (
            <option key={v.n} value={v.n}>
              第 {v.n} 版{v.n === latest.n ? '（最新）' : ''}
            </option>
          ))}
        </select>
        {view.version > 1 ? (
          <label className="review-since">
            <input type="checkbox" checked={review.target.mode === 'prev'} data-testid="review-since-prev" onChange={(e) => review.show(review.target.version, e.target.checked ? 'prev' : 'base')} />
            只看相对上一版的改动
          </label>
        ) : null}
        <span className="review-layout" role="group" aria-label="布局">
          {(['unified', 'split'] as const).map((l) => (
            <button key={l} type="button" className={`btn small${layout === l ? ' on' : ''}`} aria-pressed={layout === l} data-testid={`review-layout-${l}`} onClick={() => pick(l)}>
              {l === 'unified' ? '上下合并' : '左右对比'}
            </button>
          ))}
        </span>
      </div>
      <div className="hint review-version-note">{version.note}</div>
      <div className="review-checks">
        <Checks title="直改检查" check={directCheckView(version)} testId="review-check-direct" />
        <Checks title="修改的单元测试" check={testCheckView(version)} testId="review-check-tests" />
      </div>
      {view.files.length === 0 ? <div className="hint">这一版与上一版的内容相同</div> : null}
      {groupFiles(view.files).map((g) => (
        <section key={g.group} className="review-group" data-testid={`review-group-${g.group}`}>
          <div className="review-group-head">
            <strong>{GROUP_LABEL[g.group]}</strong> {g.files.length} 个文件 <Stat added={g.added} removed={g.removed} />
          </div>
          {g.files.map((f) => (
            <FileBlock key={`${view.version}:${view.mode}:${f.path}`} file={f} review={review} layout={layout} open={open} />
          ))}
        </section>
      ))}
      {restThreads.length + restDrafts.length > 0 ? (
        <section className="review-group" data-testid="review-rest">
          <div className="review-group-head">
            <strong>其他意见</strong> 所在的文件不在这里显示的改动中
          </div>
          {restThreads.map((t) => (
            <div key={t.id}>
              <div className="review-path">{t.anchor.path}</div>
              <ThreadCard thread={t} review={review} open={open} detached />
            </div>
          ))}
          {restDrafts.map((d) => (
            <div key={d.id}>
              <div className="review-path">{d.anchor?.path}</div>
              <DraftCard draft={d} review={review} reopening={false} />
            </div>
          ))}
        </section>
      ) : null}
    </div>
  )
}
