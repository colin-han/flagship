import { mkdir, readFile, rename as fsRename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  discussionPathOf,
  kindOfFile,
  safeRelPath,
  type ArtifactContent,
  type ArtifactDiscussionFile,
  type ArtifactHistoryItem,
  type ArtifactListItem,
  type ArtifactMessage,
  type ArtifactSearchHit,
  type ArtifactsChanged
} from '../../shared/artifacts'
import type { ProjectConfig } from '../../shared/types'
import { writeFileAtomic } from '../store/atomicFile'
import { commitPaths, gitMove, isTracked, withArtifactLock, type ArtifactGitDeps } from './artifactGit'
import { scanArtifacts, scanSignature, type ScanCache, type ScannedDoc } from './scan'

/**
 * 项目的 Artifact（TK-339 / D-64）——D-74 之后只剩给旧界面用的部分，界面移除（讨论入库（二））后整体删除：
 * - 文档以集成目录（`repoPath`，检出主工作分支）下 `artifactDir` 中的文件为准：列表、搜索、读取、预览；
 * - Pin 与（迁移前留下的）暂存讨论存在数据目录 `artifacts/state.json`；迁移后该文件改名留档；
 * - 改名由 app 在集成目录持锁提交（artifactGit）。
 * 文档的讨论、写入与每天 00:00 的入库已取消：改为绑定仓库文件的讨论（discussionRepo/repoDocService）。
 */

export const ARTIFACT_POLL_MS = 5000
export const USER_ACTOR = 'user'

export interface ArtifactServiceDeps {
  cfg: () => Pick<ProjectConfig, 'repoPath' | 'mainBranch' | 'artifactDir'>
  /** 项目数据目录（`<数据目录>/projects/<slug>`） */
  dataDir: string
  git: ArtifactGitDeps
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  /** 列表 / 内容 / 讨论有变化（推给界面） */
  onChange: (c: ArtifactsChanged) => void
  log?: (m: string) => void
  pollMs?: number
  /** 过渡（D-74，Artifact 界面移除前）：绑定该文件（相对仓库根目录）的讨论里的留言，接在文档面板的讨论历史后面 */
  linkedHistory?: (repoPath: string) => Promise<ArtifactMessage[]>
}

interface StateFile {
  version: 1
  /** 文档 id → 未入库的讨论 */
  pending: Record<string, ArtifactMessage[]>
  pins: string[]
}

const emptyState = (): StateFile => ({ version: 1, pending: {}, pins: [] })

export class ArtifactService {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly cache: ScanCache = new Map()
  private pollTimer: unknown
  private lastSig: string | undefined
  private started = false

  constructor(private readonly d: ArtifactServiceDeps) {}

  /** 项目是否配置了 artifact 目录 */
  enabled(): boolean {
    return (this.d.cfg().artifactDir ?? '') !== ''
  }

  /** artifact 目录（集成目录下的绝对路径） */
  root(): string {
    const dir = this.d.cfg().artifactDir
    if (!dir) throw new Error('本项目没有配置 Artifact 目录（项目设置 → 基本信息 → Artifact 目录）')
    return join(this.d.cfg().repoPath, dir)
  }

  private get statePath(): string {
    return join(this.d.dataDir, 'artifacts', 'state.json')
  }

  private async readState(): Promise<StateFile> {
    const text = await readFile(this.statePath, 'utf8').catch(() => '')
    if (text === '') return emptyState()
    try {
      const raw = JSON.parse(text) as Partial<StateFile>
      return { version: 1, pending: raw.pending && typeof raw.pending === 'object' ? raw.pending : {}, pins: Array.isArray(raw.pins) ? raw.pins.filter((p) => typeof p === 'string') : [] }
    } catch (e) {
      this.d.log?.(`[artifact] state.json 解析失败，按空处理：${e instanceof Error ? e.message : String(e)}`)
      return emptyState()
    }
  }

  private async writeState(s: StateFile): Promise<void> {
    await mkdir(dirname(this.statePath), { recursive: true })
    await writeFileAtomic(this.statePath, `${JSON.stringify(s, null, 2)}\n`)
  }

  /** 串行执行（state.json 读改写、提交都走这里） */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn)
    this.chain = next.catch(() => undefined)
    return next
  }

  async scan(): Promise<ScannedDoc[]> {
    if (!this.enabled()) return []
    return scanArtifacts(this.root(), this.cache)
  }

  private item(doc: ScannedDoc, state: StateFile): ArtifactListItem {
    return { id: doc.id, title: doc.title, kind: doc.kind, folder: doc.folder, main: doc.main, discussion: doc.discussion, mtime: doc.mtime, pinned: state.pins.includes(doc.id), pending: state.pending[doc.id]?.length ?? 0 }
  }

  /** 列表：Pin 的在前，其余按最近更新排序 */
  async list(): Promise<ArtifactListItem[]> {
    const [docs, state] = await Promise.all([this.scan(), this.readState()])
    return docs.map((d) => this.item(d, state)).sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.mtime - a.mtime))
  }

  /** 按标题和内容搜索（不区分大小写；空格分隔的多个词都要命中） */
  async search(query: string, limit = 50): Promise<ArtifactSearchHit[]> {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    const [docs, state] = await Promise.all([this.scan(), this.readState()])
    if (words.length === 0) return docs.slice(0, limit).map((d) => ({ doc: this.item(d, state), field: 'title' as const }))
    const hits: Array<ArtifactSearchHit & { score: number }> = []
    for (const d of docs) {
      const title = `${d.title} ${d.id}`.toLowerCase()
      const text = d.text.toLowerCase()
      if (!words.every((w) => title.includes(w) || text.includes(w))) continue
      const inTitle = words.every((w) => title.includes(w))
      const first = words.find((w) => !title.includes(w)) ?? words[0]
      const at = text.indexOf(first)
      const snippet = at < 0 ? undefined : d.text.slice(Math.max(0, at - 40), at + first.length + 60).replace(/\s+/g, ' ').trim()
      hits.push({ doc: this.item(d, state), field: inTitle ? 'title' : 'content', ...(snippet && !inTitle ? { snippet } : {}), score: (inTitle ? 2 : 1) * 1e13 + d.mtime })
    }
    return hits
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((h): ArtifactSearchHit => ({ doc: h.doc, field: h.field, ...(h.snippet ? { snippet: h.snippet } : {}) }))
  }

  /** 按文档 id 或主文件路径找文档 */
  async find(ref: string): Promise<ScannedDoc> {
    const id = safeRelPath(ref)
    if (id === undefined) throw new Error(`不合法的文档路径：${ref}`)
    const docs = await this.scan()
    const doc = docs.find((d) => d.id === id) ?? docs.find((d) => d.main === id)
    if (!doc) throw new Error(`找不到文档 ${ref}（artifact_list 查看全部文档）`)
    return doc
  }

  private async repoDiscussion(doc: Pick<ScannedDoc, 'discussion'>): Promise<ArtifactMessage[]> {
    const text = await readFile(join(this.root(), doc.discussion), 'utf8').catch(() => '')
    if (text === '') return []
    try {
      const raw = JSON.parse(text) as Partial<ArtifactDiscussionFile>
      return Array.isArray(raw.messages) ? raw.messages.filter((m) => typeof m?.at === 'string' && typeof m.actor === 'string' && typeof m.body === 'string') : []
    } catch {
      this.d.log?.(`[artifact] ${doc.discussion} 不是合法 JSON，按空讨论处理`)
      return []
    }
  }

  /** 文档内容 + 讨论历史（仓库里的 + 未入库的） */
  async get(ref: string): Promise<ArtifactContent> {
    const doc = await this.find(ref)
    const state = await this.readState()
    const stored = await this.repoDiscussion(doc)
    const pending = state.pending[doc.id] ?? []
    const history: ArtifactHistoryItem[] = [...stored, ...pending.map((m) => ({ ...m, pending: true }))].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    const linked = (await this.d.linkedHistory?.(`${this.d.cfg().artifactDir}/${doc.main}`).catch(() => undefined)) ?? []
    return { doc: this.item(doc, state), content: doc.content, history: [...history, ...linked] }
  }

  /** 记一条讨论（用户发言 / agent 回答）到暂存，不写仓库 */
  async addMessage(ref: string, actor: string, body: string): Promise<ArtifactListItem> {
    const doc = await this.find(ref)
    if (body.trim() === '') throw new Error('内容不能为空')
    const item = await this.serial(async () => {
      const state = await this.readState()
      state.pending[doc.id] = [...(state.pending[doc.id] ?? []), { at: new Date(this.d.now()).toISOString(), actor, body }]
      await this.writeState(state)
      return this.item(doc, state)
    })
    this.d.onChange({ docs: [doc.id] })
    return item
  }

  async setPinned(ref: string, pinned: boolean): Promise<void> {
    const doc = await this.find(ref)
    await this.serial(async () => {
      const state = await this.readState()
      state.pins = state.pins.filter((p) => p !== doc.id)
      if (pinned) state.pins.push(doc.id)
      await this.writeState(state)
    })
    this.d.onChange({ docs: [doc.id] })
  }

  /** 相对 artifactDir → 相对仓库根 */
  private repoRel(p: string): string {
    return `${this.d.cfg().artifactDir}/${p}`
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const { repoPath, mainBranch } = this.d.cfg()
    return withArtifactLock(repoPath, mainBranch, fn, this.d.git)
  }

  /**
   * 改名 / 移动文档（git mv），讨论文件随之改名，暂存讨论与 Pin 改键，提交。
   * newPath：单文件文档为新的文件路径（扩展名须仍为 md / html），文件夹文档为新的文件夹路径。
   */
  async rename(ref: string, newPath: string): Promise<{ doc: ArtifactListItem; commit?: string }> {
    const to = safeRelPath(newPath)
    if (to === undefined) throw new Error(`不合法的新路径：${newPath}`)
    const result = await this.serial(() =>
      this.withLock(async () => {
        const root = this.root()
        const repo = this.d.cfg().repoPath
        const docs = await scanArtifacts(root, this.cache)
        const id = safeRelPath(ref)
        const doc = docs.find((d) => d.id === id) ?? docs.find((d) => d.main === id)
        if (!doc) throw new Error(`找不到文档 ${ref}`)
        if (to === doc.id) throw new Error('新路径与原路径相同')
        if (!doc.folder && kindOfFile(to) === undefined) throw new Error(`新文件名必须以 .md / .html 结尾：${to}`)
        if (await stat(join(root, to)).then(
          () => true,
          () => false
        ))
          throw new Error(`目标已存在：${to}`)
        await mkdir(dirname(join(root, to)), { recursive: true })
        const paths: string[] = [this.repoRel(doc.id), this.repoRel(to)]
        const move = async (from: string, dest: string): Promise<void> => {
          if (await isTracked(repo, this.repoRel(from), this.d.git)) await gitMove(repo, this.repoRel(from), this.repoRel(dest), this.d.git)
          else await fsRename(join(root, from), join(root, dest))
        }
        await move(doc.id, to)
        // 单文件文档的讨论文件在文档旁边，一起改名；文件夹文档的讨论文件在文件夹里，随文件夹移动
        let discussion = doc.discussion
        if (!doc.folder) {
          discussion = discussionPathOf(to)
          const had = await stat(join(root, doc.discussion)).then(
            () => true,
            () => false
          )
          if (had) {
            await move(doc.discussion, discussion)
            paths.push(this.repoRel(doc.discussion), this.repoRel(discussion))
          }
        }
        const state = await this.readState()
        const newDocs = await scanArtifacts(root, this.cache)
        const moved = newDocs.find((d) => d.id === to) ?? newDocs.find((d) => d.main === to)
        const newId = moved?.id ?? to
        if (state.pending[doc.id]) {
          state.pending[newId] = [...(state.pending[newId] ?? []), ...state.pending[doc.id]]
          delete state.pending[doc.id]
        }
        state.pins = state.pins.map((p) => (p === doc.id ? newId : p))
        await this.writeState(state)
        // 讨论文件里记的文档 id 同步更新
        const discAbs = join(root, discussion)
        const discText = await readFile(discAbs, 'utf8').catch(() => '')
        if (discText !== '') {
          try {
            const f = JSON.parse(discText) as ArtifactDiscussionFile
            if (f.doc !== newId) {
              await writeFile(discAbs, `${JSON.stringify({ ...f, doc: newId }, null, 2)}\n`)
              paths.push(this.repoRel(discussion))
            }
          } catch {
            // 讨论文件损坏：不改
          }
        }
        const commit = await commitPaths(repo, paths, `docs(artifact): 改名 ${doc.id} → ${newId}`, this.d.git)
        if (!moved) throw new Error(`已移动到 ${to}，但没有按识别规则识别为文档`)
        return { doc: this.item(moved, state), ...(commit ? { commit } : {}), oldId: doc.id }
      })
    )
    this.d.onChange({})
    return { doc: result.doc, ...(result.commit ? { commit: result.commit } : {}) }
  }

  /** 启动：轮询目录变化（≥5 秒）。D-74 后不再有讨论入库（每天 00:00 的入库已取消）。 */
  start(): void {
    if (this.started) return
    this.started = true
    const pollMs = Math.max(this.d.pollMs ?? ARTIFACT_POLL_MS, ARTIFACT_POLL_MS)
    const poll = (): void => {
      this.pollTimer = this.d.setTimer(() => {
        void this.checkChanges().finally(() => {
          if (this.started) poll()
        })
      }, pollMs)
    }
    poll()
  }

  /** 通知界面某个文档有变化（旧文档面板发言后刷新） */
  notifyChanged(id: string): void {
    this.d.onChange({ docs: [id] })
  }

  stop(): void {
    this.started = false
    if (this.pollTimer !== undefined) this.d.clearTimer(this.pollTimer)
    this.pollTimer = undefined
  }

  /** 扫描一次，有变化就推送 */
  async checkChanges(): Promise<boolean> {
    if (!this.enabled()) return false
    const sig = scanSignature(await this.scan().catch(() => []))
    const changed = this.lastSig !== undefined && sig !== this.lastSig
    this.lastSig = sig
    if (changed) this.d.onChange({})
    return changed
  }
}
