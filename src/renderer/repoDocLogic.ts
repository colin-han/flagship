import type { Discussion } from '@shared/types'
import { parseDiscussionBody } from '@shared/discussionLog'
import { repoBindingState, repoStateText, type RepoBindingState, type TopicSource } from '@shared/discussionRepo'

/**
 * 讨论入库（D-74）的界面逻辑：右栏「文档」分组、讨论详情里的绑定状态与版本来源。
 * 规格见 docs/requirements/discussion-repo.md §6。
 */

/** 已绑定仓库文件的讨论（有 repoPath）。 */
export const isBoundDiscussion = (d: Pick<Discussion, 'repoPath'>): boolean => typeof d.repoPath === 'string' && d.repoPath !== ''

/** 「文档」分组的排序：Pin 在前，其余按更新时间倒序（同时间按编号大的在前）。已定论的也在列表里，不随「已归档」折叠。 */
export function boundDiscussions(discussions: readonly Discussion[]): Discussion[] {
  const num = (id: string): number => Number(id.replace(/\D/g, '')) || 0
  return discussions
    .filter(isBoundDiscussion)
    .sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || b.updatedAt.localeCompare(a.updatedAt) || num(b.id) - num(a.id))
}

/** 搜索标题、路径与内容（主题 + 讨论记录），不区分大小写；空查询返回全部。 */
export function filterBoundDiscussions(list: readonly Discussion[], query: string): Discussion[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...list]
  return list.filter((d) => d.title.toLowerCase().includes(q) || (d.repoPath ?? '').toLowerCase().includes(q) || d.body.toLowerCase().includes(q))
}

/** 状态标记（讨论详情标题下、「文档」分组的行）：草稿，未入库 / 仓库里的文件已有更新 / 文件已不在；没有特别状态为空数组。 */
export function bindingBadges(d: Pick<Discussion, 'repoPath' | 'repoDraft' | 'repoBase' | 'repoSeen'>): Array<{ key: 'draft' | 'fileChanged' | 'missing'; text: string }> {
  const s = repoBindingState(d)
  if (!s) return []
  return [
    ...(s.draft ? [{ key: 'draft' as const, text: '草稿，未入库' }] : []),
    ...(s.fileChanged ? [{ key: 'fileChanged' as const, text: '仓库里的文件已有更新' }] : []),
    ...(s.missing ? [{ key: 'missing' as const, text: '文件已不在' }] : [])
  ]
}

export { repoBindingState, repoStateText }
export type { RepoBindingState }

/** 版本列表里的来源标记：来自仓库的标提交号，来自 agent 的标「草稿」或「已入库」；没有来源信息（普通讨论）为空串。 */
export function topicSourceLabel(source: TopicSource | undefined): string {
  if (!source) return ''
  if (source.kind === 'repo') return source.commit ? `来自提交 ${source.commit}` : '来自仓库'
  if (source.kind === 'draft') return '草稿'
  return source.commit ? `已入库 ${source.commit}` : '已入库'
}

/** 「与仓库文件对比」只在草稿时提供，并且文件还在。 */
export const canCompareWithRepo = (d: Pick<Discussion, 'repoPath' | 'repoDraft' | 'repoBase' | 'repoSeen'>): boolean => {
  const s = repoBindingState(d)
  return s !== undefined && s.draft && !s.missing
}

/** 讨论的当前主题文本（问题陈述，不含讨论记录）；解析不出来时取全文。 */
export const topicTextOf = (d: Pick<Discussion, 'body'>): string => parseDiscussionBody(d.body)?.question ?? d.body

/** 绑定 / 改路径对话框的校验：空串提示填写；改路径时没变化也提示。合法的校验交给后端（符号链接、已被别的讨论绑定等）。 */
export function bindPathProblem(input: string, current: string | undefined): string | null {
  const t = input.trim()
  if (t === '') return '请填写相对仓库根目录的文件路径'
  if (current !== undefined && t.replace(/\\/g, '/') === current) return '路径没有变化'
  return null
}
