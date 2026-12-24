import type { Discussion, DiscussionStatus } from './types'

/**
 * 讨论分级（D-98，TK-470）：类别由「是否绑定文件」与 `quick` 标记派生，不单独存储。
 * - 审查：review=true（D-122）；
 * - 文档：绑定了仓库文件（不看 quick）；
 * - 确认：未绑定且 quick=true（一次性、一张表单问完、答完不再追问）；
 * - 讨论：其他。
 */
export type DiscussionKind = 'doc' | 'quick' | 'discussion' | 'review'

export const discussionKindOf = (d: Pick<Discussion, 'repoPath' | 'quick' | 'review'>): DiscussionKind => (d.review ? 'review' : d.repoPath ? 'doc' : d.quick ? 'quick' : 'discussion')

export const DISCUSSION_KIND_LABEL: Record<DiscussionKind, string> = { doc: '文档', quick: '确认', discussion: '讨论', review: '审查' }

/** 审查讨论的状态沿用讨论的五种，只是说法不同：等用户 → 修改中 → 等用户 → 已合入 / 已放弃。 */
export const REVIEW_STATUS_LABEL: Record<DiscussionStatus, string> = { 'needs-user': '等你审查', answered: '修改中', discussing: '修改中', settled: '已合入', closed: '已放弃' }

/** 归档区筛选：全部 / 某一类。 */
export type ArchiveKindFilter = 'all' | DiscussionKind
export const ARCHIVE_KIND_FILTERS: readonly ArchiveKindFilter[] = ['all', 'doc', 'discussion', 'review', 'quick']
export const ARCHIVE_FILTER_LABEL: Record<ArchiveKindFilter, string> = { all: '全部', doc: '文档', discussion: '讨论', review: '审查', quick: '确认' }

/** 归档区默认显示「文档 + 讨论 + 审查」，确认类收起（可切换）。 */
export const DEFAULT_ARCHIVE_SHOWN: readonly DiscussionKind[] = ['doc', 'discussion', 'review']

/** 筛选值 → 显示哪些类别；缺省（尚未选择）= 文档 + 讨论 + 审查。 */
export function kindsShownBy(filter: ArchiveKindFilter | undefined): readonly DiscussionKind[] {
  if (filter === undefined) return DEFAULT_ARCHIVE_SHOWN
  return filter === 'all' ? ['doc', 'discussion', 'review', 'quick'] : [filter]
}

/** 自动升级（quick → false）时写进事件的说明。 */
export const QUICK_UPGRADE_AGENT_NOTE = '已由「确认」升级为「讨论」：agent 又发出一条带问题的提问评论'
export const QUICK_UPGRADE_USER_NOTE = '已由「确认」升级为「讨论」：用户在表单答复之外追加了文字'
