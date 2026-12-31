import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { JEV_EVAL_SESSION, JEV_TRIAGE_SESSION } from '../../shared/cost'
import { type JevError, type RouteAnswer, type RouteContext, type RouteInput, type Router } from '../project/jevRouter'
import { aggregateMinutes, type MinuteRow } from './minuteStore'
import type { UsageRecord } from './transcriptReader'

/**
 * Jev 调用记账（TK-485）：Jev 是 HTTP 接口，没有 transcript，每次调用在这里追加一条 jsonl 记录，
 * 状态窗口把它转成与 transcript 同形的 {@link UsageRecord}，复用现有的汇总 / 时间线 / 实时查询。
 * 分诊记录放项目数据目录（jev-usage.jsonl）。离线评测功能已删除（TK-486），不再写入；
 * 它留下的历史记录（数据目录 cost/jev-eval-usage.jsonl，不属于任何项目）继续读取并显示在「未归属 / Jev（评测）」下，保证历史总成本不变。
 */

export type JevPurpose = 'triage' | 'eval'
export type JevCallResult = 'direct' | 'fallback' | 'ok' | 'error'

export interface JevUsageEntry {
  /** 调用时间（ISO） */
  t: string
  /** 项目 slug（评测不属于项目，缺省） */
  slug?: string
  purpose: JevPurpose
  model: string
  /** 拿不到 usage（超时 / 取消 / 出错）时为 0，但调用仍计一次 */
  inputTokens: number
  /** 当时按内置价算的费用（面板展示用当前价格表重算，改价会反映到历史记录） */
  costUsd?: number
  result: JevCallResult
  reason?: string
  /** 触发这次分诊的用户输入序号（仅分诊） */
  inputSeq?: number
}

export const triageUsageFile = (projectDir: string): string => join(projectDir, 'jev-usage.jsonl')
export const evalUsageFile = (dataDir: string): string => join(dataDir, 'cost', 'jev-eval-usage.jsonl')

/** 追加一条记录；失败只记日志，绝不影响路由 / 评测（TK-485）。 */
export async function appendJevUsage(file: string, entry: JevUsageEntry): Promise<void> {
  try {
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8')
  } catch (e) {
    console.error('[Jev 记账] 写入失败：', e instanceof Error ? e.message : String(e))
  }
}

const isEntry = (v: unknown): v is JevUsageEntry => {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>
  return typeof r.t === 'string' && Number.isFinite(Date.parse(r.t)) && typeof r.model === 'string' && typeof r.inputTokens === 'number' && (r.purpose === 'triage' || r.purpose === 'eval')
}

export async function readJevUsage(file: string): Promise<JevUsageEntry[]> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const out: JevUsageEntry[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const v: unknown = JSON.parse(line)
      if (isEntry(v)) out.push(v)
    } catch {
      // 截断行忽略
    }
  }
  return out
}

/** 转成 transcript 同形的用量记录：输出 / 缓存为 0；一次调用 = 一条「消息」。 */
export function jevEntriesToRecords(entries: readonly JevUsageEntry[]): UsageRecord[] {
  return entries.map((e, i) => {
    const session = e.purpose === 'triage' ? JEV_TRIAGE_SESSION : JEV_EVAL_SESSION
    return { t: Date.parse(e.t), id: `jev-${i}`, sid: session, n: session, m: e.model, i: e.inputTokens, o: 0, cw: 0, cr: 0 }
  })
}

export const jevMinuteRows = (entries: readonly JevUsageEntry[]): MinuteRow[] => aggregateMinutes(jevEntriesToRecords(entries))

/** 一次调用完成后的回报：用量与结果（评测包装用）。 */
export interface JevCallInfo {
  inputTokens: number
  costUsd?: number
  ok: boolean
  reason?: string
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * 给 Router 套一层记账：每次 route 结束（成功 / 出错 / 取消）调一次 onCall。onCall 抛错只记日志；原结果 / 错误原样透传。
 * 出错时若错误带 inputTokens（响应带了 usage）则记下，否则为 0。
 */
export function withUsageRecording(router: Router, onCall: (info: JevCallInfo) => void | Promise<void>): Router {
  const report = (info: JevCallInfo): void => {
    try {
      void Promise.resolve(onCall(info)).catch((e: unknown) => console.error('[Jev 记账] 失败：', errMsg(e)))
    } catch (e) {
      console.error('[Jev 记账] 失败：', errMsg(e))
    }
  }
  return {
    id: router.id,
    async route(input: Pick<RouteInput, 'text'>, ctx: RouteContext, signal?: AbortSignal): Promise<RouteAnswer> {
      try {
        const a = await router.route(input, ctx, signal)
        report({ inputTokens: a.inputTokens, ...(a.costUsd !== undefined ? { costUsd: a.costUsd } : {}), ok: true })
        return a
      } catch (e) {
        report({ inputTokens: (e as Partial<JevError>).inputTokens ?? 0, ok: false, reason: errMsg(e) })
        throw e
      }
    }
  }
}
