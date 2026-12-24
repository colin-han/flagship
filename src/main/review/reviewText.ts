import { testsToRun } from '../../shared/review/quickChange'
import type { ReviewCheckRun, ReviewChecks, ReviewDraft, ReviewFileInfo, ReviewThread, ReviewThreadEntry, ReviewVersion } from '../../shared/review/types'

/** 审查讨论写进讨论记录、发给 Architect 的文字（docs/requirements/quick-change.md §3）。纯函数。 */

export const shortSha = (sha: string): string => sha.slice(0, 9)

const quote = (text: string): string => text.split('\n').map((l) => `> ${l}`.trimEnd()).join('\n')

/** 路径写成行内代码：路径里有反引号时换用更长的定界符。 */
const codeSpan = (s: string): string => {
  const oneLine = s.replace(/\s*\n\s*/g, ' ')
  if (!oneLine.includes('`')) return `\`${oneLine}\``
  const ticks = '`'.repeat(Math.max(...(oneLine.match(/`+/g) ?? []).map((t) => t.length)) + 1)
  return `${ticks} ${oneLine} ${ticks}`
}

const lineLabel = (a: { start: number; end: number; side: 'old' | 'new' }): string => `${a.start === a.end ? `第 ${a.start} 行` : `第 ${a.start}–${a.end} 行`}${a.side === 'old' ? '（改动前）' : ''}`

/** 代码每行带行号：既写明位置，也保证代码里的 ``` 或标题不会打乱讨论记录的结构。 */
const codeBlock = (code: readonly string[], start: number): string => ['```', ...code.map((l, i) => `${start + i} | ${l.replace(/\r$/, '')}`), '```'].join('\n')

export const anchorText = (t: Pick<ReviewThread, 'anchor'>): string => `${codeSpan(t.anchor.path)} ${lineLabel(t.anchor)}，第 ${t.anchor.version} 版`

export interface SubmittedItem {
  thread: ReviewThread
  draft: ReviewDraft
  /** 提交前是已解决的：这次是重新打开 */
  reopened: boolean
}

/** 用户一次提交的全部意见（也是发给 Architect 的内容）。 */
export function submittedText(items: readonly SubmittedItem[], overall: string, latest: ReviewVersion): string {
  const parts: string[] = []
  if (items.length > 0) parts.push(`提交了 ${items.length} 条按行意见（当前第 ${latest.n} 版，提交 ${shortSha(latest.head)}）：`)
  for (const { thread, draft, reopened } of items) {
    const kind = draft.threadId === undefined ? '' : reopened ? '重新打开，' : '补充，'
    parts.push(`**${thread.id}** ${kind}${anchorText(thread)}`, codeBlock(thread.anchor.code, thread.anchor.start), ...(draft.body.trim() === '' ? [] : [quote(draft.body.trim())]))
  }
  if (overall.trim() !== '') parts.push(...(items.length > 0 ? ['整体意见：'] : []), overall.trim())
  return parts.join('\n\n')
}

/** 只发给 Architect、不写进讨论记录的操作提示。 */
export const reviewSubmitHint = (id: string): string => `\n\n（${id} 是审查讨论。改完提交后用 quick_change_submit 生成新的一版，再用 review_comment_reply 逐条回复，已处理的标 resolved=true；用户在回复里说“可以”不算同意合入，只有点「合入」才算；用 discussion_get 可看全部意见和它们现在的位置。）`

export const repliesText = (items: ReadonlyArray<{ id: string; body: string; resolved: boolean }>): string =>
  [`回复了 ${items.length} 条按行意见：`, ...items.map((r) => `**${r.id}**${r.resolved ? '（已解决）' : ''}\n\n${quote(r.body.trim() || '已解决')}`)].join('\n\n')

export const versionText = (v: ReviewVersion): string => `第 ${v.n} 版（提交 ${shortSha(v.head)}）：${v.note}`

const runsText = (runs: readonly ReviewCheckRun[]): string => (runs.some((r) => r.status === 'failed') ? '失败' : runs.some((r) => r.status === 'running') ? '运行中' : '通过')

/** 检查结果的一句话：没有设置直改检查时写「未设置」，不写成通过。 */
export function checksText(checks: ReviewChecks, files: readonly ReviewFileInfo[]): string {
  const direct = checks.direct?.length ? `${runsText(checks.direct)}（${checks.direct.map((r) => codeSpan(r.command)).join('、')}）` : '未设置'
  const testFiles = testsToRun(files).length
  const tests = checks.tests?.length ? `${runsText(checks.tests)}（${testFiles} 个文件）` : testFiles > 0 ? '还没运行' : '没有要运行的'
  return `直改检查：${direct}；修改的单元测试：${tests}`
}

const entryText = (e: ReviewThreadEntry): string => `${e.author}：${e.body.replace(/\s*\n\s*/g, ' ') || (e.action === 'reopen' ? '（重新打开）' : '（已解决）')}`

/** discussion_get 里的审查内容。places：意见在最新版里的位置说明。 */
export function reviewSummaryText(r: { targetBranch: string; branch: string; versions: readonly ReviewVersion[]; threads: ReadonlyArray<ReviewThread & { where: string }> }): string {
  const v = r.versions[r.versions.length - 1] as ReviewVersion
  const files = v.files.map((f) => `- ${codeSpan(f.path)} [${f.group === 'test' ? '单元测试' : '功能代码'}] +${f.added} −${f.removed}`)
  const threads = r.threads.map((t) => [`- **${t.id}** [${t.resolved ? '已解决' : '未解决'}] ${anchorText(t)}；${t.where}`, ...t.entries.map((e) => `  - ${entryText(e)}`)].join('\n'))
  return [
    `审查：合入到 ${codeSpan(r.targetBranch)}，改动分支 ${codeSpan(r.branch)}，最新第 ${v.n} 版（分叉点 ${shortSha(v.base)}，提交 ${shortSha(v.head)}）`,
    checksText(v.checks, v.files),
    `改动文件：\n${files.join('\n')}`,
    `按行意见：${threads.length === 0 ? '没有' : `\n${threads.join('\n')}`}`
  ].join('\n')
}
