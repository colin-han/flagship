import { Fragment, useEffect, useMemo, useState } from 'react'
import { buildSegments, foldSame, splitRowsOf, type DiffLine } from '@shared/review/reviewDiff'
import type { ReviewFile, ReviewSide } from '@shared/review/types'
import { requestHighlight, type CodeToken } from '../codeHighlightClient'
import { codeLanguageOf } from '../codeLanguage'
import { lineKey, linePieces, type ReviewLayout } from '../reviewLogic'

/** 选中的几行（写意见用）；from 是按下的那行，to 是拖到的那行。 */
interface Selection {
  side: ReviewSide
  from: number
  to: number
}

/** 整段着色后按行取；认不出语言、着色完成之前都是 undefined（按纯文本显示）。 */
function useTokens(text: string | undefined, path: string): CodeToken[][] | undefined {
  const [state, setState] = useState<{ text: string; lines: CodeToken[][] | undefined } | null>(null)
  const language = codeLanguageOf(path, text)
  useEffect(() => {
    if (text === undefined || language === undefined) return
    let alive = true
    void requestHighlight(text, language).then((lines) => alive && setState({ text, lines }))
    return () => {
      alive = false
    }
  }, [text, language])
  return state !== null && state.text === text ? state.lines : undefined
}

function Code({ line, tokens, onClick }: { line: DiffLine; tokens: readonly CodeToken[] | undefined; onClick: (() => void) | undefined }): React.JSX.Element {
  return (
    <code onClick={onClick}>
      {linePieces(line.text, tokens, line.marks).map((p, i) => {
        // 行尾的回车符：只在它就是改动内容时显示出来
        const text = p.mark ? p.text.replace(/\r/g, '␍') : p.text.replace(/\r$/, '')
        return (
          <span key={i} className={[...(p.cls ?? []), ...(p.mark ? ['rdiff-mark'] : [])].join(' ') || undefined}>
            {text}
          </span>
        )
      })}
      {line.noEol ? <span className="rdiff-eol" title="文件末尾没有换行符"> ⊘ 无换行符</span> : null}
    </code>
  )
}

/**
 * 一个文件的逐行差异：上下合并或左右对比；未改动的长段落收起。
 * 点一行（或按住行号拖选几行）写意见；below 给出某一行下面要显示的意见，slots 是有内容的行（这些行不会被收起）。
 */
export function ReviewDiff({
  file,
  layout,
  slots,
  below,
  onComment,
  oldSide
}: {
  file: ReviewFile
  layout: ReviewLayout
  slots: ReadonlySet<string>
  below(key: string): React.ReactNode
  /** 缺省 = 不能写意见（审查已结束） */
  onComment?(side: ReviewSide, start: number, end: number): void
  /** 左侧（改动前）能不能写意见：「相对上一版」里不能 */
  oldSide: boolean
}): React.JSX.Element {
  const segments = useMemo(() => buildSegments(file.oldText, file.newText), [file.oldText, file.newText])
  const oldTokens = useTokens(file.oldText, file.oldPath ?? file.path)
  const newTokens = useTokens(file.newText, file.path)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [sel, setSel] = useState<Selection | null>(null)

  useEffect(() => {
    if (sel === null) return
    const up = (): void => {
      setSel(null)
      onComment?.(sel.side, Math.min(sel.from, sel.to), Math.max(sel.from, sel.to))
    }
    window.addEventListener('mouseup', up)
    return () => window.removeEventListener('mouseup', up)
  }, [sel, onComment])

  const selected = (side: ReviewSide, no: number | undefined): boolean => sel !== null && sel.side === side && no !== undefined && no >= Math.min(sel.from, sel.to) && no <= Math.max(sel.from, sel.to)
  const gutter = (side: ReviewSide, no: number | undefined, commentSide: ReviewSide, commentNo: number | undefined): React.JSX.Element => {
    const can = onComment !== undefined && commentNo !== undefined && (commentSide === 'new' || oldSide)
    return (
      <span
        className={`rdiff-no${can ? ' can' : ''}`}
        data-testid={no === undefined ? undefined : `rdiff-no-${side}-${no}`}
        title={can ? '点行号写意见，按住拖动可选多行' : undefined}
        onMouseDown={
          can
            ? (e) => {
                if (e.button !== 0) return
                e.preventDefault()
                setSel({ side: commentSide, from: commentNo, to: commentNo })
              }
            : undefined
        }
      >
        {no ?? ''}
      </span>
    )
  }
  /** 点代码行也能写意见；正在选中文字（要复制）时不算 */
  const clickLine = (side: ReviewSide, no: number | undefined): (() => void) | undefined =>
    onComment !== undefined && no !== undefined && (side === 'new' || oldSide)
      ? () => {
          if (window.getSelection()?.isCollapsed !== false) onComment(side, no, no)
        }
      : undefined
  const over = (nums: Partial<Record<ReviewSide, number>>): void => {
    if (sel === null) return
    const no = nums[sel.side]
    if (no !== undefined && no !== sel.to) setSel({ ...sel, to: no })
  }
  const tokensOf = (l: DiffLine): readonly CodeToken[] | undefined => (l.type === 'del' ? oldTokens?.[(l.oldNo as number) - 1] : newTokens?.[(l.newNo as number) - 1])
  /** 一行（合并布局）或一对行（对比布局）下面的意见 */
  const slotsOf = (oldNo: number | undefined, newNo: number | undefined): React.JSX.Element | null => {
    const keys = [...(oldNo !== undefined ? [lineKey('old', oldNo)] : []), ...(newNo !== undefined ? [lineKey('new', newNo)] : [])].filter((k) => slots.has(k))
    return keys.length === 0 ? null : (
      <div className="rdiff-slot">
        {keys.map((k) => (
          <Fragment key={k}>{below(k)}</Fragment>
        ))}
      </div>
    )
  }

  const unifiedLine = (l: DiffLine): React.JSX.Element => {
    const side: ReviewSide = l.type === 'del' ? 'old' : 'new'
    const no = l.type === 'del' ? l.oldNo : l.newNo
    return (
      <Fragment key={`${l.type}${l.oldNo ?? ''}:${l.newNo ?? ''}`}>
        <div className={`rdiff-line ${l.type}${selected(side, no) ? ' sel' : ''}`} data-testid={`rdiff-${l.type}`} onMouseEnter={() => over({ old: l.oldNo, new: l.newNo })}>
          {gutter('old', l.oldNo, side, no)}
          {gutter('new', l.newNo, side, no)}
          <span className="rdiff-sign">{l.type === 'del' ? '−' : l.type === 'add' ? '+' : ' '}</span>
          <Code line={l} tokens={tokensOf(l)} onClick={clickLine(side, no)} />
        </div>
        {slotsOf(l.oldNo, l.newNo)}
      </Fragment>
    )
  }
  const half = (l: DiffLine | undefined, side: ReviewSide): React.JSX.Element => {
    const no = side === 'old' ? l?.oldNo : l?.newNo
    return (
      <div className={`rdiff-half ${l ? l.type : 'none'}${selected(side, no) ? ' sel' : ''}`} data-testid={l ? `rdiff-${side}-${l.type}` : undefined} onMouseEnter={() => over({ [side]: no })}>
        {gutter(side, no, side, no)}
        <span className="rdiff-sign">{l?.type === 'del' ? '−' : l?.type === 'add' ? '+' : ' '}</span>
        {l ? <Code line={l} onClick={clickLine(side, no)} tokens={side === 'old' ? oldTokens?.[(l.oldNo as number) - 1] : newTokens?.[(l.newNo as number) - 1]} /> : <code />}
      </div>
    )
  }
  const lines = (seg: Parameters<typeof splitRowsOf>[0]): React.ReactNode =>
    layout === 'unified'
      ? (seg.kind === 'same' ? seg.lines : [...seg.dels, ...seg.adds]).map(unifiedLine)
      : splitRowsOf(seg).map((r, i) => (
          <Fragment key={`${r.left?.oldNo ?? ''}:${r.right?.newNo ?? ''}:${i}`}>
            <div className="rdiff-pair">
              {half(r.left, 'old')}
              {half(r.right, 'new')}
            </div>
            {slotsOf(r.left?.oldNo, r.right?.newNo)}
          </Fragment>
        ))

  return (
    <div className={`file-code rdiff rdiff-${layout}${sel ? ' selecting' : ''}`} data-testid="review-diff" data-layout={layout}>
      {segments.length === 0 ? <div className="hint rdiff-empty">内容没有变化</div> : null}
      {segments.map((seg, i) => {
        if (seg.kind === 'change') return <Fragment key={i}>{lines(seg)}</Fragment>
        const keep = (l: DiffLine): boolean => slots.has(lineKey('old', l.oldNo as number)) || slots.has(lineKey('new', l.newNo as number))
        return (
          <Fragment key={i}>
            {foldSame(seg.lines, { first: i === 0, last: i === segments.length - 1 }, keep).map((part, k) =>
              part.hidden && !expanded.has(part.key) ? (
                <button key={part.key} type="button" className="rdiff-fold" data-testid="rdiff-fold" onClick={() => setExpanded((s) => new Set(s).add(part.key))}>
                  ⋯ 展开未改动的 {part.lines.length} 行
                </button>
              ) : (
                <Fragment key={`p${k}`}>{lines({ kind: 'same', lines: part.lines })}</Fragment>
              )
            )}
          </Fragment>
        )
      })}
    </div>
  )
}
