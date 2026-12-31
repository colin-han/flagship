import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PushResult } from '../../shared/ipc'
import type { CommitReleaseOutcome } from '../update/release'
import { writeFileAtomic } from '../store/atomicFile'
import { asObject, readDataFile } from '../store/dataFile'

/**
 * 每晚全量通过后自动发布测过的那个提交（TK-686，docs/requirements/verification-agent.md）。
 * 一个提交只尝试一次（`auto-release.json`），app 重启也不重发；手动发布进行中时等它结束。
 */

const STATE_FILE = 'auto-release.json'

interface State {
  /** 等着发布的提交 */
  pending?: string
  /** 脚本正在跑的提交 */
  running?: string
  /** 已经尝试过的提交 */
  done?: string
}

export interface AutoReleaseDeps {
  /** 项目数据目录 */
  dir: string
  enabled: () => boolean
  /** 项目没有发布方式的原因 */
  unavailable: () => Promise<string | undefined>
  /** 现在不能发布的原因（全量测试发现的问题没修好） */
  blocked: () => Promise<string | undefined>
  mainBranch: () => string
  release: (commit: string) => Promise<CommitReleaseOutcome>
  /** 只补推落后的远端（TK-696） */
  catchUp: () => Promise<CommitReleaseOutcome>
  notify: (text: string) => Promise<void>
  log: (m: string) => void
}

/**
 * 项目的发布方式：仓库目录里声明支持 `--commit` 的 scripts/release.sh。没有时返回原因。
 * 只认独占一行的声明 `RELEASE_SUPPORTS_COMMIT=1`：注释里提到 --commit 不算（TK-692）。
 */
export async function releaseMethodProblem(repoPath: string): Promise<string | undefined> {
  const text = await readFile(join(repoPath, 'scripts', 'release.sh'), 'utf8').catch(() => undefined)
  if (text === undefined) return '项目没有发布方式：仓库目录里没有 scripts/release.sh'
  return /^RELEASE_SUPPORTS_COMMIT=1[ \t]*$/m.test(text) ? undefined : '仓库目录里的 scripts/release.sh 没有声明支持 --commit（缺少 RELEASE_SUPPORTS_COMMIT=1），没法只发布测过的提交'
}

const REMOTE_TEXT = { pushed: '已推送', failed: '失败', skipped: '连不上、没发到' } as const

const pushText = (push: PushResult | undefined): string => {
  if (!push) return ''
  const remotes = (push.remotes ?? []).map((r) => `${r.name} ${REMOTE_TEXT[r.status]}`).join('，')
  const summary = remotes || (push.status === 'skipped' ? '跳过' : push.status === 'pushed' ? '已推送' : '失败')
  const later = push.remotes?.some((r) => r.status === 'skipped') ? '没发到的下次发布（或下一晚）时补推；它上面如有别处发布的版本这次看不到，版本号可能重复。' : ''
  return `推送：${summary}${push.reason ? `（${push.reason}）` : ''}。${later}`
}

export class AutoRelease {
  private state: State | undefined
  private chain: Promise<void> = Promise.resolve()
  private flight: Promise<void> | undefined

  constructor(private readonly d: AutoReleaseDeps) {}

  get working(): boolean {
    return this.flight !== undefined
  }

  unavailable(): Promise<string | undefined> {
    return this.d.unavailable()
  }

  /** 每晚那次全量通过了这个提交。 */
  request(commit: string): Promise<void> {
    return this.queue(async (s) => {
      if (!this.d.enabled() || s.running === commit) return
      // 这个提交已经尝试过：不重发，只补推落后的远端
      if (s.done === commit) return this.beginCatchUp()
      s.pending = commit
      await this.save(s)
      await this.begin(s)
    })
  }

  /** 定时调用：接着发等着的；上次没跑完的（app 退出）只提示，不重发。 */
  tick(): Promise<void> {
    return this.queue(async (s) => {
      if (this.flight) return
      if (s.running !== undefined) {
        const commit = s.running
        s.done = commit
        delete s.running
        await this.save(s)
        await this.d.notify(`自动发布（${this.short(commit)}）没有跑完（app 中途退出），不会自动重发。请核对版本是否已发布、远端是否已推送。`)
      }
      await this.begin(s)
    })
  }

  async stopped(): Promise<void> {
    await this.chain
    while (this.flight) await this.flight
  }

  private queue(fn: (s: State) => Promise<void>): Promise<void> {
    this.chain = this.chain
      .then(async () => {
        this.state ??= ((await readDataFile(join(this.d.dir, STATE_FILE), asObject)) ?? {}) as State
        await fn(this.state)
      })
      .catch((e: unknown) => this.d.log(`[自动发布] 出错：${e instanceof Error ? e.message : String(e)}`))
    return this.chain
  }

  private save(s: State): Promise<void> {
    return writeFileAtomic(join(this.d.dir, STATE_FILE), `${JSON.stringify(s)}\n`)
  }

  private short(commit: string): string {
    return `${this.d.mainBranch()} ${commit.slice(0, 7)}`
  }

  /** 前置检查后开始跑脚本（不等它结束）。 */
  private async begin(s: State): Promise<void> {
    const commit = s.pending
    if (this.flight || commit === undefined) return
    if (!this.d.enabled()) {
      delete s.pending
      return this.save(s)
    }
    const problem = (await this.d.unavailable()) ?? (await this.d.blocked())
    if (problem !== undefined) {
      delete s.pending
      s.done = commit
      await this.save(s)
      return this.d.notify(`每晚全量测试通过后没有自动发布（${this.short(commit)}）：${problem}。`)
    }
    delete s.pending
    s.running = commit
    await this.save(s)
    this.flight = this.run(commit).then(
      (again) => {
        this.flight = undefined
        // 发布期间又来了新的提交
        if (again) void this.queue((x) => this.begin(x))
      },
      (e: unknown) => {
        this.flight = undefined
        this.d.log(`[自动发布] 出错：${e instanceof Error ? e.message : String(e)}`)
      }
    )
  }

  private beginCatchUp(): void {
    if (this.flight) return
    this.flight = this.d
      .catchUp()
      .then((r) => this.tellCatchUp(r))
      .catch((e: unknown) => this.d.log(`[自动发布] 补推出错：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => void (this.flight = undefined))
  }

  private async tellCatchUp(r: CommitReleaseOutcome): Promise<void> {
    if (r.status === 'failed') await this.d.notify(`补推远端失败：${r.error}。`)
    else if (r.status === 'nothing' && r.push) await this.d.notify(`${r.push.status === 'failed' ? '补推失败' : r.push.status === 'skipped' ? '补推没有完成' : '补推完成'}。${pushText(r.push)}`)
  }

  private async run(commit: string): Promise<boolean> {
    const r = await this.d.release(commit).catch((e: unknown): CommitReleaseOutcome => ({ status: 'failed', error: e instanceof Error ? e.message : String(e) }))
    await this.queue(async (s) => {
      delete s.running
      if (r.status === 'busy') s.pending ??= commit
      else s.done = commit
      await this.save(s)
    })
    if (r.status === 'busy') return false
    if (r.status === 'done') await this.d.notify(`自动发布成功：v${r.version}（${this.short(commit)}）。${pushText(r.push)}`)
    else if (r.status === 'nothing') await this.tellCatchUp(r)
    else if (r.status === 'failed') await this.d.notify(`自动发布失败：${r.version ? `v${r.version}` : '版本号未定'}（${this.short(commit)}）：${r.error}。`)
    return this.state?.pending !== undefined
  }
}
