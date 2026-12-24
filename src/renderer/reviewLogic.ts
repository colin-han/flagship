/** 「审查」讨论界面的纯逻辑（docs/requirements/quick-change.md §3），便于单测。 */
import type { Range } from '@shared/review/lineDiff'
import type { ReviewCheckRun, ReviewDraft, ReviewFile, ReviewFileInfo, ReviewPlacement, ReviewSide, ReviewThread, ReviewVersion, ReviewView } from '@shared/review/types'
import { testsToRun } from '@shared/review/quickChange'
import type { CodeToken } from './codeHighlight'

export type ReviewLayout = 'unified' | 'split'
const LAYOUT_KEY = 'flagship.review.layout'

/** 上次选的布局；没选过 / 存储不可用时上下合并。 */
export function loadReviewLayout(storage: Pick<Storage, 'getItem'>): ReviewLayout {
  try {
    return storage.getItem(LAYOUT_KEY) === 'split' ? 'split' : 'unified'
  } catch {
    return 'unified'
  }
}

export function saveReviewLayout(storage: Pick<Storage, 'setItem'>, layout: ReviewLayout): void {
  try {
    storage.setItem(LAYOUT_KEY, layout)
  } catch {
    // 存储不可用时只在本次运行内有效
  }
}

export interface LinePiece {
  text: string
  cls?: string[]
  /** 行内改动的字词 */
  mark: boolean
}

/** 一行代码 = 语法着色的片段 × 行内改动的区间；拼回各片段 = 原文。着色与原文对不上时按纯文本。 */
export function linePieces(text: string, tokens: readonly CodeToken[] | undefined, marks: readonly Range[] = []): LinePiece[] {
  const toks = tokens && tokens.map((t) => t.text).join('') === text ? tokens : [{ text }]
  const out: LinePiece[] = []
  let at = 0
  for (const t of toks) {
    const end = at + t.text.length
    const cuts = [at, ...marks.flatMap(([s, e]) => [s, e]).filter((c) => c > at && c < end), end]
    for (let i = 0; i + 1 < cuts.length; i++) {
      const from = cuts[i] as number
      const to = cuts[i + 1] as number
      if (to > from) out.push({ text: text.slice(from, to), ...(t.cls ? { cls: t.cls } : {}), mark: marks.some(([s, e]) => s <= from && to <= e) })
    }
    at = end
  }
  return out
}

/** 放在某一侧某一行下面的意见与草稿。 */
export const lineKey = (side: ReviewSide, line: number): string => `${side}:${line}`

export type PlacedThread = ReviewView['threads'][number]
export type PlacedDraft = ReviewDraft & { place?: ReviewPlacement }

/** 意见在当前视图里能不能直接显示在代码行下面。「相对上一版」里左侧是上一版的内容，改动前那一侧的意见对不上行号。 */
export function shownInline(anchorSide: ReviewSide, place: ReviewPlacement, files: readonly ReviewFile[], mode: ReviewView['mode']): boolean {
  if (place.outdated || (mode === 'prev' && anchorSide === 'old')) return false
  const f = files.find((x) => x.path === place.path)
  return f !== undefined && (f.oldText !== undefined || f.newText !== undefined)
}

/** 本地正在编辑的草稿盖在已保存的上面；刚新建、还没保存的排在最后。 */
export function mergeDrafts(view: Pick<ReviewView, 'drafts' | 'version'>, local: Readonly<Record<string, ReviewDraft>>, removed: ReadonlySet<string>): PlacedDraft[] {
  const saved = view.drafts.filter((d) => !removed.has(d.id)).map((d) => ({ ...d, body: local[d.id]?.body ?? d.body }))
  const known = new Set(view.drafts.map((d) => d.id))
  const fresh = Object.values(local)
    .filter((d) => !known.has(d.id) && !removed.has(d.id) && (!d.anchor || d.anchor.version === view.version))
    .map((d): PlacedDraft => (d.anchor ? { ...d, place: { path: d.anchor.path, start: d.anchor.start, end: d.anchor.end, outdated: false } } : d))
  return [...saved, ...fresh]
}

/** 会被提交的草稿：写了字的，或重新打开已解决意见的（可以不写字）。 */
export const submittableDrafts = <D extends ReviewDraft>(drafts: readonly D[], threads: readonly ReviewThread[]): D[] =>
  drafts.filter((d) => d.body.trim() !== '' || (d.threadId !== undefined && threads.some((t) => t.id === d.threadId && t.resolved)))

/** 点「合入」前的提醒；没有要提醒的返回 undefined。 */
export function mergeWarning(pending: number, unresolved: number): string | undefined {
  const parts = [pending > 0 ? `${pending} 条意见还没提交` : '', unresolved > 0 ? `${unresolved} 条意见还没解决` : ''].filter(Boolean)
  return parts.length > 0 ? `${parts.join('，')}。仍然合入吗？` : undefined
}

export interface CheckView {
  label: string
  tone: 'none' | 'ok' | 'bad' | 'busy'
  runs: readonly ReviewCheckRun[]
}

const stateOf = (runs: readonly ReviewCheckRun[]): Exclude<CheckView['tone'], 'none'> => (runs.some((r) => r.status === 'failed') ? 'bad' : runs.some((r) => r.status === 'running') ? 'busy' : 'ok')

/** 直改检查：没有设置时写「未设置」，不能显示成通过。 */
export function directCheckView(v: Pick<ReviewVersion, 'checks'>): CheckView {
  const runs = v.checks.direct ?? []
  if (runs.length === 0) return { label: '未设置', tone: 'none', runs }
  const tone = stateOf(runs)
  return { label: tone === 'ok' ? `✓ ${runs.length} 条通过` : tone === 'bad' ? `✗ ${runs.filter((r) => r.status === 'failed').length} 条失败` : '运行中…', tone, runs }
}

/** 修改的单元测试：改了但没跑时要写出来。 */
export function testCheckView(v: { checks: ReviewVersion['checks']; files: readonly ReviewFileInfo[] }): CheckView {
  const runs = v.checks.tests ?? []
  const files = testsToRun(v.files).length
  if (runs.length === 0) return { label: files > 0 ? `${files} 个文件，还没运行` : v.files.some((f) => f.group === 'test') ? '只删除了测试，没有要运行的' : '没有修改', tone: files > 0 ? 'bad' : 'none', runs }
  const tone = stateOf(runs)
  return { label: tone === 'ok' ? `✓ ${files} 个文件通过` : tone === 'bad' ? '✗ 失败' : '运行中…', tone, runs }
}

/** 改动很大的文件和单元测试先折叠；上面有意见或草稿的始终展开。 */
const LARGE_CHANGE = 500
export const openByDefault = (f: ReviewFile, hasComments: boolean): boolean => hasComments || (f.group === 'code' && f.added + f.removed <= LARGE_CHANGE)
