import type { Discussion } from '@shared/types'
import { parseDiscussionBody } from '@flagship/board-core'
import { repoBindingState, repoDocKind, repoStateText, type RepoBindingState, type TopicSource } from '@shared/discussionRepo'

/**
 * 讨论入库（D-74）的界面逻辑：讨论详情里的绑定状态与版本来源。
 * 规格见 docs/requirements/discussion-repo.md §6。
 */

/** 状态标记（讨论详情标题下）：草稿，未入库 / 仓库里的文件已有更新 / 文件已不在；没有特别状态为空数组。 */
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

/** 「与仓库文件对比」只在草稿时提供，并且文件还在、是 md / html。 */
export const canCompareWithRepo = (d: Pick<Discussion, 'repoPath' | 'repoDraft' | 'repoBase' | 'repoSeen'>): boolean => {
  const s = repoBindingState(d)
  return s !== undefined && s.draft && !s.missing && repoDocKind(s.path) !== undefined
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

/** 绑定路径旁的类型标记：md / html → 文档；旧讨论里绑定的其他文件只能查看（D-151）。 */
export const repoKindLabel = (path: string): '文档' | '只读' => (repoDocKind(path) === undefined ? '只读' : '文档')

/** 绑定条的提示文案。 */
export const bindHint = (): string => '把讨论主题与仓库里的文件同步（只支持 md / html；定论时写回文件）'
