import type { Discussion } from './types'
import { isUserAuthor, parseDiscussionBody } from './discussionLog'

/**
 * 讨论已读状态（TK-306）：讨论 id → 已读到的最新 agent 消息的序号。
 * 消息序号：0 = 问题陈述（作者为讨论创建者），1.. = 讨论记录里的条目（按顺序）；不含用户自己的发言。
 */
export type DiscussionReads = Record<string, number>

/** 已读文件的名字（项目数据目录下）。 */
export const DISCUSSION_READS_FILE = 'discussion-reads.json'

/**
 * 最新一条 agent 消息的序号：作者不是用户的消息里序号最大的那条（含 app 自动追加的"已修改问题陈述"说明）。
 * 没有 agent 消息（如用户创建且只有用户回复的讨论）返回 -1。
 */
export function latestAgentMarker(d: Pick<Discussion, 'body' | 'createdBy'>): number {
  const parsed = parseDiscussionBody(d.body)
  let marker = isUserAuthor(d.createdBy) ? -1 : 0
  if (!parsed) return marker
  parsed.entries.forEach((e, i) => {
    if (!isUserAuthor(e.author)) marker = i + 1
  })
  return marker
}

/** 最新 agent 消息是否未读：有 agent 消息，且序号大于已读到的序号（没有记录视为什么都没读过）。 */
export function isDiscussionUnread(d: Pick<Discussion, 'id' | 'body' | 'createdBy'>, reads: Readonly<DiscussionReads>): boolean {
  const marker = latestAgentMarker(d)
  return marker >= 0 && marker > (reads[d.id] ?? -1)
}

/** 未读讨论数。 */
export const countUnreadDiscussions = (ds: readonly Pick<Discussion, 'id' | 'body' | 'createdBy'>[], reads: Readonly<DiscussionReads>): number => ds.filter((d) => isDiscussionUnread(d, reads)).length

/** 标为已读后的值：读到当前最新 agent 消息（不回退已有的更大值）。 */
export const readValueAfterMarkRead = (d: Pick<Discussion, 'body' | 'createdBy'>, current: number | undefined): number => Math.max(current ?? -1, latestAgentMarker(d))

/** 标为未读后的值：退回到最新 agent 消息之前，使它恰好重新变成未读。 */
export const readValueAfterMarkUnread = (d: Pick<Discussion, 'body' | 'createdBy'>): number => latestAgentMarker(d) - 1

/**
 * 首次启用时的初始已读状态（迁移）：现有讨论都视为已读，只有 needs-user 的除外，避免一上线全部变成未读。
 * 没有 agent 消息的讨论不写记录。
 */
export function initialReads(ds: readonly Pick<Discussion, 'id' | 'status' | 'body' | 'createdBy'>[]): DiscussionReads {
  const out: DiscussionReads = {}
  for (const d of ds) {
    if (d.status === 'needs-user') continue
    const m = latestAgentMarker(d)
    if (m >= 0) out[d.id] = m
  }
  return out
}

/** 解析已读文件内容；格式不对返回 null（调用方按首次启用处理）。 */
export function parseReadsFile(text: string): DiscussionReads | null {
  try {
    const v: unknown = JSON.parse(text)
    if (typeof v !== 'object' || v === null) return null
    const reads = (v as { reads?: unknown }).reads
    if (typeof reads !== 'object' || reads === null || Array.isArray(reads)) return null
    const out: DiscussionReads = {}
    for (const [k, n] of Object.entries(reads)) if (/^D-\d+$/.test(k) && typeof n === 'number' && Number.isInteger(n)) out[k] = n
    return out
  } catch {
    return null
  }
}

export const serializeReadsFile = (reads: Readonly<DiscussionReads>): string => `${JSON.stringify({ version: 1, reads }, null, 2)}\n`
