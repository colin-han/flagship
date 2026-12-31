import type { EventAction } from '../../shared/eventAction'
import { join } from 'node:path'
import type { FlagshipEvent } from '../../shared/types'
import { writeFileAtomic, withLock } from '../store/atomicFile'
import type { EventLog, NewEvent } from '../store/eventLog'
import { asObject, readDataFile } from '../store/dataFile'

/**
 * 统一告警出口（本机看板 TK-27，主时间线降噪）：app 侧「要告诉用户出了问题」的写入都经这里定级。
 * 规则：红色（error）只留给「现在需要用户亲自处理、且没有别人在处理」的问题——
 * - 已有未结束的任务 / 话题在处理（trackedBy 显式给出，或从文本解析 TK-n / D-n 并查看板）→ notice；
 * - app 自己会接着处理（autoHandled：已排队重试 / 自动拉起中 / 已自动回滚）→ notice；
 * - 同一问题（同一 issueKey）重复报告：首次按本来级别，之后 notice / info（带累计次数与首次时间）；
 * - 用户点过「知道了」的 issueKey 重复出现不再 error，直到 resolve 后再次出现；
 * - resolve 写「已恢复」的 info 并清掉累计。
 * 只改写出去的事件级别，不改变任何自动处理行为。状态存 `<项目数据目录>/issues.json`，重启不丢。
 */

export interface IssueReportInput {
  text: string
  /** 相关会话 / 任务 / 话题号，写进事件的 ref */
  ref?: string
  /** 稳定的问题标识；缺省用规范化后的文本（去掉数字，同一问题的耗时变化不影响合并） */
  issueKey?: string
  /** 调用方已知的级别；缺省 warn。error 会在不满足「保持 error」条件时降级 */
  level?: 'error' | 'warn' | 'info'
  /** app 自己会继续处理时的说明（写进文本）；有它就不允许是 error */
  autoHandled?: string
  /** 已在处理这个问题的任务 / 话题；缺省从文本解析 TK-n / D-n 并查它们的状态 */
  trackedBy?: string[]
  /** 用户输入未送达这类事件需要带输入编号（界面的「重新发送」入口挂在气泡上） */
  inputSeq?: number
  /** 事件的结构化动作（巡检告警、失败类别） */
  action?: EventAction
}

export interface IssuesDeps {
  /** 项目的事件流（写入统一在这里） */
  events: EventLog
  /** 项目数据目录：状态文件 issues.json 与锁 issues.lock */
  dir: string
  now?: () => number
  /** 任务是否未结束（未 merged / released / done / cancelled）；查不到视为已结束 */
  taskOpen?: (id: string) => Promise<boolean>
  /** 话题是否未定论（未 settled）；查不到视为已结束 */
  discussionOpen?: (id: string) => Promise<boolean>
  log?: (m: string) => void
}

interface IssueRecord {
  /** 首次出现时间（ISO） */
  firstAt: string
  /** 累计次数（含首次） */
  count: number
  /** 已 resolve：清掉累计后再次出现按首次处理 */
  resolved?: boolean
  /** 用户点过「知道了」：重复出现不再 error */
  ack?: boolean
}

interface IssueState {
  version: 1
  issues: Record<string, IssueRecord>
}

const EMPTY: IssueState = { version: 1, issues: {} }

/** 缺省 issueKey：去掉数字（耗时 / 计数 / 序号），同一问题的文本骨架保持稳定。 */
const normalizeKey = (text: string): string => text.replace(/\d+/g, '#').slice(0, 160)

/** 从文本里解析任务 / 话题号。 */
const parseTrackedIds = (text: string): string[] => [...text.matchAll(/\b(?:TK|D)-\d+\b/g)].map((m) => m[0])

const iso = (ms: number): string => new Date(ms).toISOString()

export class IssuesService {
  private readonly deps: IssuesDeps
  /** 本进程内的写串行（issues.lock 跨进程保护） */
  private chain: Promise<unknown> = Promise.resolve()

  constructor(deps: IssuesDeps) {
    this.deps = deps
  }

  private stateFile(): string {
    return join(this.deps.dir, 'issues.json')
  }

  private async load(): Promise<IssueState> {
    const raw = (await readDataFile(this.stateFile(), asObject)) as IssueState | undefined
    if (raw === undefined || raw.version !== 1 || typeof raw.issues !== 'object' || raw.issues === null) return { ...EMPTY, issues: {} }
    return raw
  }

  private save(state: IssueState): Promise<void> {
    return writeFileAtomic(this.stateFile(), `${JSON.stringify(state)}\n`)
  }

  /** 在进程内串行 + 文件锁保护下改状态。 */
  private async mutate<T>(fn: (state: IssueState) => Promise<T> | T): Promise<T> {
    const run = async (): Promise<T> =>
      withLock(join(this.deps.dir, 'issues.lock'), async () => {
        const state = await this.load()
        const r = await fn(state)
        await this.save(state)
        return r
      })
    const prev = this.chain
    this.chain = prev.then(run, run).catch((e: unknown) => {
      this.deps.log?.(`更新问题状态失败：${e instanceof Error ? e.message : String(e)}`)
    })
    return (await this.chain) as T
  }

  /** 从文本解析 TK-n / D-n 并查看板：只保留未结束的。 */
  private async openTracked(text: string): Promise<string[]> {
    if (!this.deps.taskOpen && !this.deps.discussionOpen) return []
    const ids = parseTrackedIds(text)
    const open: string[] = []
    for (const id of ids) {
      try {
        const isOpen = id.startsWith('TK-') ? await this.deps.taskOpen?.(id) : await this.deps.discussionOpen?.(id)
        if (isOpen) open.push(id)
      } catch {
        // 查不到（看板异常 / 不存在）：视为已结束，不当跟踪
      }
    }
    return open
  }

  async report(input: IssueReportInput): Promise<FlagshipEvent | undefined> {
    const now = this.deps.now?.() ?? Date.now()
    const key = input.issueKey ?? normalizeKey(input.text)
    const tracked = input.trackedBy ?? (await this.openTracked(input.text))
    let first = false
    let acked = false
    let repeat: { count: number; since: string } | undefined
    await this.mutate((state) => {
      const rec = state.issues[key]
      if (rec === undefined || rec.resolved === true) {
        first = true
        state.issues[key] = { firstAt: iso(now), count: 1, ...(rec?.ack === true ? { ack: true } : {}) }
      } else {
        rec.count += 1
        rec.resolved = undefined
        acked = rec.ack === true
        repeat = { count: rec.count, since: rec.firstAt }
      }
    })

    // 缺省级别 = error（与迁移前各写入点的现状一致）：需要降级的场景由 trackedBy / autoHandled / 重复合并 / 已知晓自动降
    const requested: 'error' | 'warn' | 'info' = input.level ?? 'error'
    const asNoticeLevel = (): 'warn' | 'info' => (requested === 'error' ? 'warn' : requested)
    let kind: 'error' | 'notice' = 'notice'
    let level: 'warn' | 'info' = 'warn'
    let suffix = ''
    if (tracked.length > 0) {
      level = asNoticeLevel()
      suffix = `（已由 ${tracked.join('、')} 跟踪）`
    } else if (input.autoHandled !== undefined) {
      level = asNoticeLevel()
      suffix = `（${input.autoHandled}）`
    } else if (repeat !== undefined || acked) {
      // 同一问题重复 / 用户已知晓：notice / info，不再 error
      level = 'info'
      if (repeat !== undefined) suffix = `（第 ${repeat.count} 次，自 ${repeat.since} 起）`
      else suffix = '（已知晓，后续重复不再标红）'
    } else if (first && requested === 'error') {
      kind = 'error'
    } else {
      level = asNoticeLevel()
    }

    const text = `${input.text}${suffix}`
    const e: NewEvent =
      kind === 'error'
        ? { actor: 'flagship', kind: 'error', text, ...(input.ref ? { ref: input.ref } : {}), ...(input.inputSeq !== undefined ? { inputSeq: input.inputSeq } : {}), issueKey: key, ...(tracked.length > 0 ? { trackedBy: tracked } : {}) }
        : {
            actor: 'flagship',
            kind: 'notice',
            level,
            text,
            ...(input.ref ? { ref: input.ref } : {}),
            ...(input.inputSeq !== undefined ? { inputSeq: input.inputSeq } : {}),
            issueKey: key,
            ...(tracked.length > 0 ? { trackedBy: tracked } : {}),
            ...(repeat ? { repeat } : {})
          }
    try {
      return await this.deps.events.append(input.action ? { ...e, action: input.action } : e)
    } catch (err) {
      this.deps.log?.(`写入 ${kind} 事件失败：${err instanceof Error ? err.message : String(err)}`)
      return undefined
    }
  }

  /** 问题解除：写一条「已恢复」的 info 并清掉累计（再次出现按首次处理）。 */
  async resolve(issueKey: string, text: string): Promise<void> {
    await this.mutate((state) => {
      delete state.issues[issueKey]
    })
    await this.deps.events
      .append({ actor: 'flagship', kind: 'notice', level: 'info', issueKey, text: `${text}（已恢复）`, action: { type: 'recovered' } })
      .catch((e: unknown) => this.deps.log?.(`写入恢复事件失败：${e instanceof Error ? e.message : String(e)}`))
  }

  /** 「知道了」：该 issueKey 之后的重复报告不再 error（直到 resolve 后再次出现）。 */
  async acknowledge(issueKey: string): Promise<void> {
    await this.mutate((state) => {
      const rec = state.issues[issueKey] ?? { firstAt: iso(this.deps.now?.() ?? Date.now()), count: 1 }
      state.issues[issueKey] = { ...rec, ack: true }
    })
  }
}
