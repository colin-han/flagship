import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ResearchStatus } from '../../shared/research'
import type { SummaryUsage } from '../activity/summarizer'
import { writeFileAtomic } from '../store/atomicFile'
import type { Interpreter } from './sandbox'

export interface ScriptRecord {
  /** 开始时间（ISO） */
  at: string
  interpreter: Interpreter
  script: string
  output: string
  exitCode: number | null
  /** 没有正常跑完、或没能运行的原因 */
  stopped?: string
  ms: number
}

export interface ResearchRecord {
  id: string
  question: string
  background?: string
  /** 查看目标：提交或分支 */
  target?: string
  /** 接着哪一次 */
  continueFrom?: string
  /** 回应的是哪条用户消息；没有时结果只给 Architect */
  inputSeq?: number
  createdAt: string
  status: ResearchStatus
  /** 已经开始过几次（app 重启后重跑一次） */
  attempts: number
  startedAt?: string
  finishedAt?: string
  /** 开始时代码目录的提交 */
  commit?: string
  /** 结束时代码目录已经前进到的提交（查的过程中有合并） */
  movedTo?: string
  targetNote?: string
  /** 查的时候代码目录的状况（如还没初始化完） */
  dirNote?: string
  cwd?: string
  model?: string
  sessionId?: string
  /** 正在跑时的临时目录 */
  tmp?: string
  answer?: string
  summary?: string
  evidence?: string
  uncertain?: string
  needsLead?: string
  error?: string
  cancelledBy?: 'user' | 'lead'
  scripts: ScriptRecord[]
  usage: SummaryUsage[]
  /** claude 报的会话累计用量：恢复会话时它从头累计，下一次要减掉这些 */
  sessionUsage?: SummaryUsage[]
  /** 结果已写给用户的时间（不需要写的也记上） */
  userSentAt?: string
  /** 报告已写进 Architect 会话的时间（不需要送的也记上） */
  leadSentAt?: string
}

export const isFinal = (s: ResearchStatus): boolean => s === 'done' || s === 'failed' || s === 'cancelled'
export const researchDir = (projectDir: string): string => join(projectDir, 'research')
const FILE_RE = /^R-(\d+)\.json$/

/** 每次调研一个文件：`<项目数据目录>/research/R-n.json`。先写盘再改状态，app 随时退出都能接着处理。 */
export class ResearchStore {
  private records: Map<string, ResearchRecord> | undefined
  private loading: Promise<Map<string, ResearchRecord>> | undefined
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly dir: string,
    private readonly log: (m: string) => void = () => undefined
  ) {}

  private load(): Promise<Map<string, ResearchRecord>> {
    if (this.records) return Promise.resolve(this.records)
    this.loading ??= this.read().then((m) => (this.records = m))
    return this.loading
  }

  private async read(): Promise<Map<string, ResearchRecord>> {
    const out: ResearchRecord[] = []
    for (const name of await readdir(this.dir).catch(() => [])) {
      if (!FILE_RE.test(name)) continue
      try {
        out.push(JSON.parse(await readFile(join(this.dir, name), 'utf8')) as ResearchRecord)
      } catch (e) {
        this.log(`[调研] ${name} 读不出来：${e instanceof Error ? e.message : String(e)}`)
        const id = name.slice(0, -5)
        // 编号仍占着，不会被新的覆盖
        out.push({ id, question: '（记录已损坏）', createdAt: new Date(0).toISOString(), status: 'cancelled', attempts: 0, scripts: [], usage: [], userSentAt: '', leadSentAt: '' })
      }
    }
    return new Map(out.sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2))).map((r) => [r.id, r]))
  }

  async list(): Promise<ResearchRecord[]> {
    return [...(await this.load()).values()]
  }

  async get(id: string): Promise<ResearchRecord> {
    const r = (await this.load()).get(id)
    if (!r) throw new Error(`没有调研 ${id}`)
    return r
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn)
    this.chain = p.catch(() => undefined)
    return p
  }

  private async write(r: ResearchRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    await writeFileAtomic(join(this.dir, `${r.id}.json`), `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 })
  }

  create(input: Omit<ResearchRecord, 'id' | 'status' | 'attempts' | 'scripts' | 'usage'>): Promise<ResearchRecord> {
    return this.serial(async () => {
      const all = await this.load()
      const n = Math.max(0, ...[...all.keys()].map((id) => Number(id.slice(2)))) + 1
      const r: ResearchRecord = { id: `R-${n}`, status: 'queued', attempts: 0, scripts: [], usage: [], ...input }
      await this.write(r)
      all.set(r.id, r)
      return r
    })
  }

  update(id: string, change: (r: ResearchRecord) => void): Promise<ResearchRecord> {
    return this.serial(async () => {
      const all = await this.load()
      const next = structuredClone(await this.get(id))
      change(next)
      await this.write(next)
      all.set(id, next)
      return next
    })
  }

  /** 已经开始的写入全部结束（关闭项目时等它）。 */
  async idle(): Promise<void> {
    await this.chain
  }
}
