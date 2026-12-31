import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ACTIVITY_SESSION } from '../../shared/cost'
import type { SummaryUsage } from '../activity/summarizer'
import { aggregateMinutes, type MinuteRow } from './minuteStore'
import type { UsageRecord } from './transcriptReader'

/**
 * 「活动总结」调用记账（TK-540）：`claude -p --no-session-persistence` 不落会话记录，每次调用在项目数据目录追加一条 jsonl，
 * 状态窗口把它转成与 transcript 同形的记录，单独记在「活动总结」名下。
 */

export interface ActivityUsageEntry extends SummaryUsage {
  /** 调用时间（ISO） */
  t: string
  /** 为哪个话题或任务花的（D-n / TK-n）；只有调研会记 */
  ref?: string
}

export const activityUsageFile = (projectDir: string): string => join(projectDir, 'activity-usage.jsonl')

/** 追加一条记录；失败只记日志。 */
export async function appendActivityUsage(file: string, entry: ActivityUsageEntry): Promise<void> {
  try {
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8')
  } catch (e) {
    console.error('[活动总结记账] 写入失败：', e instanceof Error ? e.message : String(e))
  }
}

export async function readActivityUsage(file: string): Promise<ActivityUsageEntry[]> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const out: ActivityUsageEntry[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const v = JSON.parse(line) as Partial<ActivityUsageEntry>
      if (typeof v.t === 'string' && Number.isFinite(Date.parse(v.t)) && typeof v.model === 'string' && typeof v.inputTokens === 'number') out.push(v as ActivityUsageEntry)
    } catch {
      // 截断行忽略
    }
  }
  return out
}

/** 同样形状的记账文件还有合并审查的（TK-556），用 session 区分归到谁名下。 */
export function activityEntriesToRecords(entries: readonly ActivityUsageEntry[], session: string = ACTIVITY_SESSION): UsageRecord[] {
  return entries.map((e, i) => ({
    t: Date.parse(e.t),
    id: `${session}-${i}`,
    sid: session,
    n: session,
    m: e.model,
    i: e.inputTokens,
    o: e.outputTokens ?? 0,
    cw: e.cacheWriteTokens ?? 0,
    cr: e.cacheReadTokens ?? 0,
    ...(e.ref !== undefined ? { ref: e.ref } : {})
  }))
}

export const activityMinuteRows = (entries: readonly ActivityUsageEntry[], session: string = ACTIVITY_SESSION): MinuteRow[] => aggregateMinutes(activityEntriesToRecords(entries, session))

/** 调研助手调用记录（项目数据目录下） */
export const researchUsageFile = (projectDir: string): string => join(projectDir, 'research-usage.jsonl')

/** 合并审查（TK-556）和合并前验证选测试的调用记录（项目数据目录下） */
export const reviewUsageFile = (projectDir: string): string => join(projectDir, 'review-usage.jsonl')
