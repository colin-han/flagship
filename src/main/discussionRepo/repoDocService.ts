import { lstat, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { subRepoOf } from '../files/subRepos'
import { IGNORED_NO_DISCUSSION, SUB_REPO_NO_DISCUSSION } from '../../shared/fileRefs'
import { dirname, join } from 'node:path'
import {
  fuzzyPathScore,
  looksLikeNewFilePath,
  normalizeRepoPath,
  repoBaseName,
  repoBindingState,
  repoCommitPrefix,
  repoDirOf,
  repoDocKind,
  repoDocTitle,
  type RepoDocKind,
  type RepoFileItem,
  type RepoFileSearch
} from '../../shared/discussionRepo'
import { USER_AUTHOR } from '@flagship/board-core'
import type { Discussion } from '../../shared/types'
import { FILE_PREVIEW_MAX_BYTES, invisibleCharsReason, stripBom } from '../../shared/fileRefs'
import { commitPaths, gitMove, withArtifactLock, type ArtifactGitDeps } from '../artifacts/artifactGit'
import { gitFnRunner, integrationLocationOf, type IntegrationCfg, type IntegrationLocation } from '../git/integrationDir'
import { integrationDirMissing } from '../../shared/integrationDir'
import type { BoardStore, CurrentTopic, MainInput } from '../store/boardStore'
import { topicMainOfDir, type TopicFile, type TopicFileInput } from '../store/discussionTopic'
import { lastCommitOf, listRepoDocs, readRepoBytes, readRepoHtml, readRepoText, repoFileState, symlinkProblem, textFileProblem, worktreeBlocked, type RepoFileState } from './repoGit'

/**
 * 讨论入库（D-74，docs/requirements/discussion-repo.md）：讨论绑定仓库里的一个文件。
 * - 没有草稿时主题跟随文件：app 发现文件版本变化就把内容镜像成讨论的一个新主题版本（来源写提交号），数据目录里因此始终留有最后一版；
 * - agent 改主题只存本机并标记草稿，**定论时**由 app 在集成目录持锁写文件并提交一次；文件被别人改过则不覆盖、定论失败；
 * - 改路径由 app `git mv` 并提交；解除绑定后讨论保留当时的主题。
 * 文件版本以主工作分支的提交为准，内容从**集成目录**（检出主工作分支的目录，本机看板 TK-47）读写；写入沿用 Artifact 的锁（artifactGit）。
 * 集成目录不一定是 `repoPath`：仓库目录检出的是仓库默认分支、主工作分支检出在另一个 worktree 的项目里两者不同，
 * 所以每个操作开始时都重新解析一次（`git worktree list --porcelain`，见 git/integrationDir.ts），主工作分支换了位置下一次操作就跟过去。
 * 集成目录还没创建时（TK-531）：写操作（绑定 / 入库 / 移动 / 按文件开讨论）经 ensureIntegration 按需建出它（复用 ensureWorktree）；读路径（@ 补全、路径检查、轮询）报「集成目录尚未创建」，轮询只记日志。
 * 集成目录检出的不是主工作分支这类不会自己消失的原因，withArtifactLock 立即报错，不退避等待。
 *
 * md / html 是文档；其余文本文件（代码、配置……，kind = text，本机看板 D-7 / TK-36）走同一套流程，区别只有：
 * - 主题是文件原文（text 格式，一字不改），定论时不要求 `## 结论` 段，原文原样写回文件（不追加换行）；
 * - 提交信息用 `chore(discussion): …`（文档是 `docs(discussion): …`）；
 * - 文件超过 1MB 或含不可见字符时不能绑定；已绑定的文件后来变成这样时不产生新版本，只记下原因（`repoTopicProblem`）。
 */

export const REPO_POLL_MS = 5000
/** 集成目录暂时读不了（正在合并 / 有未提交改动）时，隔这么久再试 */
export const REPO_RETRY_MS = 30_000
/** 还没能读到文件内容时 repoSeen 的占位值（不等于任何哈希，下次检查时会镜像） */
export const SEEN_PENDING = 'pending'
/** app 以这个身份记录来自仓库的主题版本 */
export const REPO_ACTOR = 'flagship'

export interface RepoDocDeps {
  /** worktreeRoot 可省略：省略时主工作分支没有检出的项目直接用仓库目录（老项目 / 测试） */
  cfg: () => IntegrationCfg
  board: BoardStore
  git: ArtifactGitDeps
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  /** 讨论的主题 / 绑定状态有变化（推给界面刷新看板） */
  onChange: () => void
  log?: (m: string) => void
  pollMs?: number
  /**
   * 创建集成目录（TK-531）：主工作分支没有在任何 worktree 检出、`<worktreeRoot>/integration` 也不存在时，写操作（绑定 / 入库 / 移动）先调它
   * 建出检出主工作分支的 worktree（复用 ensureWorktree）；失败抛带 git 真实原因的错误。不提供时不自动创建（读路径、老测试）。
   */
  ensureIntegration?: (loc: IntegrationLocation) => Promise<void>
}

export type TopicInput = { format: 'md'; content: string } | { format: 'html'; files: readonly TopicFileInput[] } | { format: 'text'; content: string }

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false
  )
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()
const short = (sha: string | undefined): string | undefined => (sha ? sha.slice(0, 7) : undefined)

/** 递归读目录里的全部文件（相对路径用 `/`）。 */
async function readDirFiles(dir: string, prefix = ''): Promise<TopicFile[]> {
  const out: TopicFile[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? e.name : `${prefix}/${e.name}`
    if (e.isDirectory()) out.push(...(await readDirFiles(join(dir, e.name), rel)))
    else if (e.isFile()) out.push({ path: rel, data: await readFile(join(dir, e.name)) })
  }
  return out
}

function clearRepoFields(doc: Discussion): void {
  delete doc.repoPath
  delete doc.repoDraft
  delete doc.repoBase
  delete doc.repoSeen
  delete doc.repoConflict
  delete doc.repoTopicProblem
  delete doc.topicSource
}

/** 进入草稿：已定论的讨论重新打开（保持「已定论 ⇒ 没有未入库的草稿」）。 */
function enterDraft(doc: Discussion, base: string): void {
  doc.repoDraft = true
  doc.repoBase = base
  delete doc.repoConflict
  doc.topicSource = { kind: 'draft' }
  if (doc.status === 'settled') doc.status = 'discussing'
}

export class RepoDocService {
  private chain: Promise<unknown> = Promise.resolve()
  private pollTimer: unknown
  private started = false
  private refSig: string | undefined
  private commonDir: string | undefined
  private index: string[] | undefined
  /** 上次建立索引时的集成目录 */
  private indexRepo: string | undefined
  private retryAt: number | undefined
  /** 有没有已绑定的讨论（没有时轮询什么都不做，不起 git 进程） */
  private hasBound = false
  /** 本次操作解析出的集成目录（串行操作入口、files / repoVersion 开始时刷新） */
  private loc: IntegrationLocation | undefined

  constructor(private readonly d: RepoDocDeps) {}

  /** 重新解析集成目录（每个操作开始时调用，不缓存到下一次）。 */
  private async locate(create = false): Promise<IntegrationLocation> {
    const resolve = (): Promise<IntegrationLocation> => integrationLocationOf(this.d.cfg(), gitFnRunner(this.d.git.git))
    this.loc = await resolve()
    // 写操作：集成目录还不存在就按需创建（只读路径继续提示「尚未创建」，不为读取去建 worktree）
    if (create && !this.loc.exists && this.d.ensureIntegration) {
      try {
        await this.d.ensureIntegration(this.loc)
      } catch (e) {
        throw new Error(`无法创建集成目录（${this.loc.dir}，主工作分支 ${this.branch} 的 worktree）：${errText(e)}`, { cause: e })
      }
      this.d.log?.(`[讨论入库] 已创建集成目录 ${this.loc.dir}（主工作分支 ${this.branch}）`)
      this.loc = await resolve()
    }
    return this.loc
  }

  /** 集成目录；还没创建时抛错说明原因（不报路径错误）。调用前须先 locate()（串行操作里由 serial 代劳）。 */
  private get repo(): string {
    if (!this.loc?.exists) throw new Error(integrationDirMissing({ dir: this.loc?.dir ?? this.d.cfg().repoPath, branch: this.branch }))
    return this.loc.dir
  }

  /** 串行操作之外的调用方（files / repoVersion / checkPath）用：解析后取集成目录。 */
  private async locateRepo(): Promise<string> {
    await this.locate()
    return this.repo
  }
  private get branch(): string {
    return this.d.cfg().mainBranch
  }

  /** 串行执行（同一讨论的绑定 / 镜像 / 入库不交错） */
  private serial<T>(fn: () => Promise<T>, opts: { create?: boolean } = {}): Promise<T> {
    const run = async (): Promise<T> => {
      await this.locate(opts.create)
      return fn()
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    return withArtifactLock(this.repo, this.branch, fn, this.d.git)
  }

  private state(path: string, kind: RepoDocKind): Promise<RepoFileState> {
    return repoFileState(this.repo, this.branch, path, kind, this.d.git)
  }

  /** 这个文件版本涉及的路径（状态检查 / 提交用）：带资源时是整个文件夹 */
  private pathsOf(path: string, st: RepoFileState): string[] {
    return st.folder ? [st.folder.dir] : [path]
  }

  // ---------- 路径校验 ----------

  /**
   * 校验绑定路径（规则 + 符号链接 + 一份文件只能绑定一个讨论 + 文本文件的内容）；selfId = 正在改路径的讨论（不算冲突）。
   * 绑定、改路径、discussion_create(repoPath)、主入口 @ 文件都经过这里。
   */
  async checkPath(raw: string, selfId?: string): Promise<{ path: string; kind: RepoDocKind }> {
    return this.serial(() => this.checkPathIn(raw, selfId))
  }

  /** checkPath 的本体：在串行操作内部调用（已经解析过集成目录）。 */
  private async checkPathIn(raw: string, selfId?: string): Promise<{ path: string; kind: RepoDocKind }> {
    const norm = normalizeRepoPath(raw)
    if ('error' in norm) throw new Error(norm.error)
    const problem = await symlinkProblem(this.repo, norm.path)
    if (problem) throw new Error(problem)
    if ((await subRepoOf(this.repo, norm.path)) !== undefined) throw new Error(`${norm.path}：${SUB_REPO_NO_DISCUSSION}`)
    if ((await this.d.git.git(this.repo, ['check-ignore', '-q', '--', norm.path])).code === 0) throw new Error(`${norm.path}：${IGNORED_NO_DISCUSSION}`)
    {
      // 含不可见字符的文件（任何类型）不能作为主题；文本文件另加 1MB 上限。文件不存在 = 新建，定论时按同样的规则校验主题内容
      const content = await textFileProblem(this.repo, this.branch, norm.path, this.d.git, norm.kind === 'text' ? FILE_PREVIEW_MAX_BYTES : undefined)
      if (content) throw new Error(`${norm.path} ${content}，不能转为讨论`)
    }
    const other = await this.boundTo(norm.path)
    if (other && other.id !== selfId) throw new Error(`${norm.path} 已绑定讨论 ${other.id}《${other.title}》：一份文件只对应一个讨论，请在 ${other.id} 里继续`)
    return norm
  }

  /** 绑定了这个文件的讨论（路径比较不区分大小写：macOS 文件系统默认不区分）。 */
  async boundTo(path: string): Promise<Discussion | undefined> {
    const key = path.toLowerCase()
    return (await this.d.board.listDiscussions()).find((x) => x.repoPath?.toLowerCase() === key)
  }

  // ---------- 镜像：主题跟随文件 ----------

  /**
   * 把仓库里的文件内容写成讨论的一个新主题版本（来源写提交号）。集成目录现在读不了时返回 false（稍后重试）。
   * patch 在同一次写入里修改绑定字段。
   */
  private async mirror(id: string, path: string, kind: RepoDocKind, st: RepoFileState, reason: string, opts: { patch: (doc: Discussion) => void; silent: boolean; actor: string }): Promise<boolean> {
    const paths = this.pathsOf(path, st)
    const blocked = await worktreeBlocked(this.repo, this.branch, paths, this.d.git)
    if (blocked) {
      this.d.log?.(`[讨论入库] ${id} 暂时读不了 ${path}：${blocked}`)
      return false
    }
    const commit = await lastCommitOf(this.repo, this.branch, paths, this.d.git)
    const source = { kind: 'repo' as const, ...(commit ? { commit } : {}) }
    const text = commit ? `${reason}（提交 ${commit}）` : reason
    const patch = (doc: Discussion): void => {
      opts.patch(doc)
      doc.repoSeen = st.hash
    }
    if (kind === 'md') {
      const content = (await readRepoText(this.repo, path)).replace(/\r\n/g, '\n')
      // 读完再确认版本没变（读的过程中又有合并则下次再镜像）
      if ((await this.state(path, kind)).hash !== st.hash) return false
      const cur = await this.d.board.currentTopic(id)
      if (cur.format === 'md' && cur.content === content.trim()) {
        await this.d.board.patchDiscussion(id, (doc) => {
          patch(doc)
          doc.topicSource = source
        })
        return true
      }
      await this.d.board.updateTopic(id, opts.actor, { format: 'md', content }, text, { source, silent: opts.silent, allowEmpty: true, patch })
      return true
    }
    if (kind === 'text') {
      const data = await readRepoBytes(this.repo, path)
      // 读完再确认版本没变（读的过程中又有合并则下次再镜像）
      if ((await this.state(path, kind)).hash !== st.hash) return false
      const cur: CurrentTopic = await this.d.board.currentTopic(id)
      const markSeen = (extra: (doc: Discussion) => void): Promise<Discussion> =>
        this.d.board.patchDiscussion(id, (doc) => {
          opts.patch(doc)
          extra(doc)
          doc.repoSeen = st.hash
        })
      if (cur.format === 'text' && cur.content === data.toString('utf8')) {
        await markSeen((doc) => void (doc.topicSource = source))
        return true
      }
      // 文件变成了不能作为主题的样子（含不可见字符 / 超过 1MB，比如任务合并带进来的）：不产生新版本，主题保留最后一版，记下原因
      const problem = data.length > FILE_PREVIEW_MAX_BYTES ? `文件超过 ${FILE_PREVIEW_MAX_BYTES / 1024 / 1024} MB` : invisibleCharsReason(data)
      if (problem) {
        const reasonText = `文件当前不能作为主题显示（${problem}）`
        this.d.log?.(`[讨论入库] ${id} 的 ${path} ${reasonText}：主题保留最后一版`)
        await markSeen((doc) => void (doc.repoTopicProblem = reasonText))
        return true
      }
      await this.d.board.updateTopic(id, opts.actor, { format: 'text', content: data.toString('utf8') }, text, {
        source,
        silent: opts.silent,
        patch: (doc) => {
          opts.patch(doc)
          doc.repoSeen = st.hash
          delete doc.repoTopicProblem
        }
      })
      return true
    }
    const loaded = await readRepoHtml(this.repo, path, st)
    if ((await this.state(path, kind)).hash !== st.hash) return false
    await this.d.board.updateTopic(id, opts.actor, { format: 'html', loaded }, text, { source, silent: opts.silent, patch })
    return true
  }

  /** 检查一个已绑定讨论的文件版本，有变化就处理（§3.1 / §3.2）；返回讨论是否有变化。 */
  private async syncOne(d: Discussion): Promise<boolean> {
    const path = d.repoPath
    if (!path) return false
    const kind = repoDocKind(path)
    if (!kind) return false
    const st = await this.state(path, kind)
    if (st.hash === (d.repoSeen ?? '')) return false
    // 文件已不在：主题保留最后一版；草稿期间文件变了：只记下新版本（界面提示「仓库里的文件已有更新」）
    if (!st.exists || d.repoDraft) {
      // 草稿期间主题显示草稿、文件已不在时主题显示最后一版：都不是「文件作为主题」，之前记下的「不能作为主题显示」不再适用
      await this.d.board.patchDiscussion(d.id, (doc) => {
        doc.repoSeen = st.hash
        delete doc.repoTopicProblem
      })
      return true
    }
    try {
      const done = await this.mirror(d.id, path, kind, st, '主题随仓库文件更新', { patch: () => undefined, silent: true, actor: REPO_ACTOR })
      if (!done) this.retryAt = this.d.now() + REPO_RETRY_MS
      return done
    } catch (e) {
      this.d.log?.(`[讨论入库] ${d.id} 镜像 ${path} 失败：${errText(e)}`)
      return false
    }
  }

  /**
   * 检查全部已绑定的文件（项目打开时、主工作分支前进后——合并 / 发布同步 / app 自己写入——都会走到这里）。
   * 返回有变化的讨论数。
   */
  sync(): Promise<number> {
    return this.serial(async () => {
      this.index = undefined
      this.retryAt = undefined
      const bound = (await this.d.board.listDiscussions()).filter((x) => x.repoPath)
      this.hasBound = bound.length > 0
      // 集成目录还没创建（项目刚建、worktree 还没建）：现在没有文件可跟，等它出现后的下一次主工作分支变化再检查
      if (!this.loc?.exists) {
        this.d.log?.(`[讨论入库] ${integrationDirMissing({ dir: this.loc?.dir ?? '', branch: this.branch })}`)
        return 0
      }
      let n = 0
      for (const x of bound) {
        try {
          if (await this.syncOne(x)) n++
        } catch (e) {
          this.d.log?.(`[讨论入库] 检查 ${x.id} 的文件失败：${errText(e)}`)
        }
      }
      if (n > 0) this.d.onChange()
      return n
    })
  }

  /** 读取前刷新单个讨论（discussion_get：没有草稿时主题取文件内容）。失败只记日志。 */
  refresh(id: string): Promise<void> {
    return this.serial(async () => {
      try {
        const d = await this.d.board.getDiscussion(id)
        if (await this.syncOne(d)) this.d.onChange()
      } catch (e) {
        this.d.log?.(`[讨论入库] 刷新 ${id} 失败：${errText(e)}`)
      }
    })
  }

  // ---------- 绑定 / 改路径 / 解除 ----------

  /**
   * 绑定、改路径、解除（§2.3 / §2.4）。rawPath 为 null = 解除绑定。返回说明文字（给工具 / 界面）。
   */
  bind(id: string, rawPath: string | null, actor: string): Promise<{ discussion: Discussion; text: string }> {
    return this.serial(async () => {
      const d = await this.d.board.getDiscussion(id)
      let text: string
      if (rawPath === null) {
        if (!d.repoPath) throw new Error(`讨论 ${id} 没有绑定仓库文件`)
        await this.d.board.patchDiscussion(id, clearRepoFields, { touch: true })
        text = `已解除 ${id} 与 ${d.repoPath} 的绑定：文件留在仓库，讨论保留当前主题，不再同步`
      } else {
        if (d.review) throw new Error(`${id} 是审查讨论，不能绑定仓库文件`)
        const { path, kind } = await this.checkPathIn(rawPath, id)
        this.hasBound = true
        if (!d.repoPath) text = await this.bindFresh(d, path, kind, actor)
        else if (d.repoPath === path) throw new Error(`讨论 ${id} 已经绑定 ${path}`)
        else text = await this.changePath(d, path, kind)
      }
      this.index = undefined
      this.d.onChange()
      return { discussion: await this.d.board.getDiscussion(id), text }
    }, { create: rawPath !== null })
  }

  /** 首次绑定的三种情况（§2.3 表）。 */
  private async bindFresh(d: Discussion, path: string, kind: RepoDocKind, actor: string): Promise<string> {
    const st = await this.state(path, kind)
    const topic = await this.d.board.currentTopic(d.id)
    const empty = topic.format === 'md' && topic.content.trim() === ''
    if (!empty && topic.format !== kind) {
      const how = kind === 'text' ? `文本文件的主题就是文件原文：请用 discussion_update_topic(format="text") 把主题改成 text 格式后再绑定；新建讨论时 body 留空即可直接绑定` : `请换一个扩展名相符的路径，或先把主题改成 ${kind} 格式`
      throw new Error(`讨论 ${d.id} 的主题是 ${topic.format} 格式，不能绑定 ${kind} 文件 ${path}；${how}`)
    }
    if (!st.exists) {
      // 文件不存在：现有主题（可以为空）成为草稿，定论时新建文件
      await this.d.board.patchDiscussion(
        d.id,
        (doc) => {
          doc.repoPath = path
          doc.repoSeen = ''
          enterDraft(doc, '')
        },
        { touch: true }
      )
      // 文件在集成目录里但没提交到主工作分支：按「不存在」处理（定论时不会覆盖它），把原因说清楚
      if (await exists(join(this.repo, ...path.split('/'))))
        return `已绑定 ${path}：集成目录里有这个文件，但还没有提交到 ${this.branch}，主题暂时不能显示它的内容。请先把它提交到 ${this.branch}，再用 discussion_update_topic(discardDraft=true) 让主题回到文件；在那之前当前主题是草稿，定论不会覆盖未提交的文件`
      return `已绑定 ${path}（文件还不存在）：当前主题是草稿，定论时由 app 新建文件并提交`
    }
    if (empty) {
      // 文件存在、讨论还没有主题：主题直接显示文件内容，没有草稿
      const setPath = (doc: Discussion): void => {
        doc.repoPath = path
        delete doc.repoDraft
        delete doc.repoBase
        delete doc.repoConflict
      }
      const done = await this.mirror(d.id, path, kind, st, `绑定仓库文件 ${path}`, { patch: setPath, silent: true, actor })
      if (!done) {
        // 集成目录暂时读不了：先记下绑定，内容稍后补上
        await this.d.board.patchDiscussion(d.id, (doc) => {
          setPath(doc)
          doc.repoSeen = SEEN_PENDING
        })
        this.retryAt = this.d.now() + REPO_RETRY_MS
        return `已绑定 ${path}：集成目录暂时读不了（正在合并或有未提交的改动），主题稍后自动显示文件内容`
      }
      return `已绑定 ${path}：主题显示文件内容，没有草稿`
    }
    // 文件存在、讨论已有主题：内容相同则直接跟随文件，否则现有主题成为草稿
    if ((topic.format === 'md' || topic.format === 'text') && !(await worktreeBlocked(this.repo, this.branch, [path], this.d.git))) {
      // md 比 trim 后的内容；text 比原文（不 trim，CRLF 与末尾换行都要一样）
      const file = topic.format === 'text' ? (await readRepoBytes(this.repo, path)).toString('utf8') : (await readRepoText(this.repo, path)).replace(/\r\n/g, '\n').trim()
      if (file === topic.content) {
        const commit = await lastCommitOf(this.repo, this.branch, [path], this.d.git)
        await this.d.board.patchDiscussion(
          d.id,
          (doc) => {
            doc.repoPath = path
            doc.repoSeen = st.hash
            doc.topicSource = { kind: 'repo', ...(commit ? { commit } : {}) }
          },
          { touch: true }
        )
        return `已绑定 ${path}：主题与文件内容相同，没有草稿`
      }
    }
    await this.d.board.patchDiscussion(
      d.id,
      (doc) => {
        doc.repoPath = path
        doc.repoSeen = st.hash
        enterDraft(doc, st.hash)
      },
      { touch: true }
    )
    return `已绑定 ${path}（文件已存在）：当前主题成为草稿（未入库），定论时写进文件；定论前请确认草稿包含了文件里要保留的内容`
  }

  /** 改路径（§2.4）：文件存在时在主工作分支上 git mv 并立即提交；文件不在时只改指向。 */
  private async changePath(d: Discussion, path: string, kind: RepoDocKind): Promise<string> {
    const old = d.repoPath as string
    const oldKind = repoDocKind(old) as RepoDocKind
    if (oldKind !== kind) throw new Error(`改路径不能改变文档类型（${old} 是 ${oldKind}，${path} 是 ${kind}）`)
    const stOld = await this.state(old, oldKind)
    if (!stOld.exists) {
      // 原文件不在（还没创建 / 被删除或移走）：只改指向；新路径上已有文件时按它的版本继续跟随 / 比较
      const stNew = await this.state(path, kind)
      if (!d.repoDraft && stNew.exists) {
        const done = await this.mirror(d.id, path, kind, stNew, `改绑到 ${path}`, {
          patch: (doc) => {
            doc.repoPath = path
          },
          silent: true,
          actor: REPO_ACTOR
        })
        if (!done)
          await this.d.board.patchDiscussion(d.id, (doc) => {
            doc.repoPath = path
            doc.repoSeen = SEEN_PENDING
          })
      } else {
        await this.d.board.patchDiscussion(
          d.id,
          (doc) => {
            doc.repoPath = path
            doc.repoSeen = stNew.hash
          },
          { touch: true }
        )
      }
      return `已把 ${d.id} 改为绑定 ${path}（原路径 ${old} 上没有文件，未移动任何文件）`
    }
    const moveFolder = stOld.folder !== undefined && repoDirOf(old) !== repoDirOf(path)
    const commit = await this.withLock(async () => {
      const repo = this.repo
      if ((await this.state(path, kind)).exists || (await exists(join(repo, path)))) throw new Error(`新路径 ${path} 已有文件，不能移动过去`)
      const blocked = await worktreeBlocked(repo, this.branch, this.pathsOf(old, stOld), this.d.git)
      if (blocked) throw new Error(`现在不能移动 ${old}：${blocked}`)
      const newDir = repoDirOf(path)
      if (moveFolder) {
        // 带资源的文档整个文件夹一起移动：目标文件夹必须不存在
        if (newDir === '' || (await exists(join(repo, newDir)))) throw new Error(`${old} 带资源文件，只能整个文件夹移动：目标文件夹 ${newDir || '（仓库根目录）'} 必须是一个不存在的文件夹`)
        await mkdir(dirname(join(repo, newDir)), { recursive: true })
        await gitMove(repo, repoDirOf(old), newDir, this.d.git)
        if (repoBaseName(old) !== repoBaseName(path)) await gitMove(repo, `${newDir}/${repoBaseName(old)}`, path, this.d.git)
        return commitPaths(repo, [repoDirOf(old), newDir], `${repoCommitPrefix(kind)}(discussion): ${d.id} 移动到 ${path}`, this.d.git)
      }
      await mkdir(dirname(join(repo, path)), { recursive: true })
      await gitMove(repo, old, path, this.d.git)
      return commitPaths(repo, [old, path], `${repoCommitPrefix(kind)}(discussion): ${d.id} 移动到 ${path}`, this.d.git)
    })
    const stNew = await this.state(path, kind)
    await this.d.board.patchDiscussion(
      d.id,
      (doc) => {
        doc.repoPath = path
        // 内容没变：草稿的比较基准跟着换成新位置上的版本
        if (doc.repoDraft && (doc.repoBase ?? '') === stOld.hash) doc.repoBase = stNew.hash
        doc.repoSeen = stNew.hash
      },
      { touch: true }
    )
    return `已把 ${old} 移动到 ${path} 并提交${commit ? `（${short(commit)}）` : ''}${d.repoDraft ? '；草稿不受影响' : ''}`
  }

  // ---------- 草稿 ----------

  /**
   * 更新主题（discussion_update_topic）：没绑定的讨论照旧；绑定了的只存本机并标记草稿（第一次进入草稿时记下 repoBase）。
   * 上次定论因文件被别人改过而失败后，这次更新表示「已把两边合到一起」：比较基准改为当时告知的文件版本（内容没变也接受）。
   */
  async updateTopic(id: string, author: string, input: TopicInput, reason: string): Promise<{ discussion: Discussion; draft: boolean; reopened: boolean }> {
    const d0 = await this.d.board.getDiscussion(id)
    if (!d0.repoPath) return { discussion: await this.d.board.updateTopic(id, author, input, reason), draft: false, reopened: false }
    return this.serial(async () => {
      const d = await this.d.board.getDiscussion(id)
      const path = d.repoPath
      if (!path) return { discussion: await this.d.board.updateTopic(id, author, input, reason), draft: false, reopened: false }
      const kind = repoDocKind(path) as RepoDocKind
      if (input.format !== kind) throw new Error(`讨论 ${id} 绑定的是 ${kind} 文件 ${path}，主题必须用 ${kind} 格式（要换格式请先用 discussion_bind 改到扩展名相符的路径）`)
      const base = d.repoConflict ?? (d.repoDraft ? (d.repoBase ?? '') : (d.repoSeen ?? ''))
      const reopened = d.status === 'settled'
      const patch = (doc: Discussion): void => enterDraft(doc, base)
      if (d.repoConflict !== undefined && (input.format === 'md' || input.format === 'text')) {
        // md 比 trim 后的内容；text 比原文（不做 trim）
        const cur = await this.d.board.currentTopic(id)
        if (cur.format === input.format && cur.content === (input.format === 'text' ? input.content : input.content.replace(/\r\n/g, '\n').trim())) {
          // 草稿已经包含了文件里的修改：只确认合并，不产生新版本
          const discussion = await this.d.board.patchDiscussion(id, patch, { touch: true })
          this.d.onChange()
          return { discussion, draft: true, reopened }
        }
      }
      const discussion = await this.d.board.updateTopic(id, author, input, reason, { source: { kind: 'draft' }, patch })
      await this.syncOne(discussion).catch(() => false)
      this.d.onChange()
      return { discussion: await this.d.board.getDiscussion(id), draft: true, reopened }
    })
  }

  /** 放弃草稿（§3.2）：主题回到跟随文件。文件不存在时没有可回到的版本，拒绝。 */
  discardDraft(id: string, actor: string): Promise<Discussion> {
    return this.serial(async () => {
      const d = await this.d.board.getDiscussion(id)
      const path = d.repoPath
      if (!path) throw new Error(`讨论 ${id} 没有绑定仓库文件`)
      if (!d.repoDraft) throw new Error(`讨论 ${id} 没有草稿`)
      const kind = repoDocKind(path) as RepoDocKind
      const st = await this.state(path, kind)
      if (!st.exists) throw new Error(`${path} 在仓库里不存在，没有可以回到的版本；要放弃这份草稿请解除绑定（discussion_bind(id, null)）或改路径`)
      const done = await this.mirror(id, path, kind, st, '放弃草稿，主题回到仓库文件', {
        patch: (doc) => {
          delete doc.repoDraft
          delete doc.repoBase
          delete doc.repoConflict
        },
        silent: false,
        actor
      })
      if (!done) throw new Error(`集成目录暂时读不了 ${path}（正在合并或有未提交的改动），请稍后再试`)
      this.d.onChange()
      return this.d.board.getDiscussion(id)
    })
  }

  // ---------- 定论时入库 ----------

  /**
   * 定论前入库（§3.3，由 BoardStore.beforeSettle 调用）：没有绑定或没有草稿时什么都不做。
   * 取写入锁 → 比较文件当前版本与 repoBase（不同则不覆盖，抛错）→ 写文件 → 只提交涉及的路径 → 清除草稿标记。
   * 任何一步失败都抛错：讨论不进入 settled，草稿保留。
   */
  async commitDraft(id: string): Promise<void> {
    const d0 = await this.d.board.getDiscussion(id)
    if (!d0.repoPath || !d0.repoDraft) return
    await this.serial(() =>
      this.withLock(async () => {
        const d = await this.d.board.getDiscussion(id)
        const path = d.repoPath
        if (!path || !d.repoDraft) return
        const kind = repoDocKind(path) as RepoDocKind
        const repo = this.repo
        const st = await this.state(path, kind)
        if (st.hash !== (d.repoBase ?? '')) {
          await this.d.board.patchDiscussion(id, (doc) => {
            doc.repoSeen = st.hash
            doc.repoConflict = st.hash
          })
          this.d.onChange()
          if (!st.exists) {
            throw new Error(
              `定论失败，草稿没有入库：${path} 在草稿期间已被删除或移走，讨论状态未变、草稿保留。下一步三选一：① 仍按草稿重新创建这个文件——再调用一次 discussion_update_topic（内容不变也可以）确认后重新定论；② 文件被移到了别处——discussion_bind 改到新路径；③ 不再入库——discussion_bind(id, null) 解除绑定`
            )
          }
          const commit = await lastCommitOf(repo, this.branch, this.pathsOf(path, st), this.d.git)
          throw new Error(
            `定论失败，草稿没有入库：${path} 在草稿期间已被${commit ? `提交 ${commit} ` : '别的提交'}修改，为避免覆盖没有写入；讨论状态未变、草稿保留。下一步：① 读取集成目录里最新的 ${path}（主工作分支 ${this.branch}）；② 把文件里的修改合进主题，调用 discussion_update_topic（草稿已经包含这些修改时内容不变也要调用一次，表示已合并）；③ 重新定论`
          )
        }
        const title = oneLine(d.title)
        const written: string[] = []
        const created: string[] = []
        const commitList: string[] = []
        const put = async (rel: string, data: Buffer | string): Promise<void> => {
          const abs = join(repo, ...rel.split('/'))
          if (!(await exists(abs))) created.push(rel)
          await mkdir(dirname(abs), { recursive: true })
          await writeFile(abs, data)
          written.push(rel)
          commitList.push(rel)
        }
        const topic = await this.d.board.currentTopic(id)
        if (topic.format !== kind) throw new Error(`定论失败：讨论 ${id} 的主题是 ${topic.format} 格式，与绑定的 ${kind} 文件 ${path} 不符`)
        const problem = await symlinkProblem(repo, path)
        if (problem) throw new Error(`定论失败：${problem}`)
        // 绑定之后这个位置才挂上子仓库的情况：不能往子仓库里写，也不能把它加进主仓库
        if ((await subRepoOf(repo, path)) !== undefined) throw new Error(`定论失败，草稿没有入库：${path}：${SUB_REPO_NO_DISCUSSION}`)
        if ((await this.d.git.git(repo, ['check-ignore', '-q', '--', path])).code === 0) throw new Error(`定论失败，草稿没有入库：${path}：${IGNORED_NO_DISCUSSION}`)
        const removals: string[] = []
        let resources: TopicFile[] = []
        let mainData: Buffer | string
        if (topic.format === 'md') {
          mainData = `${topic.content}\n`
        } else if (topic.format === 'text') {
          // 文本文件：原文原样写回，不追加换行（主题更新时已经校验过大小与不可见字符）
          mainData = topic.content
        } else {
          const main = await topicMainOfDir(topic.dir)
          if (!main) throw new Error(`定论失败：讨论 ${id} 的 html 主题缺少主文件`)
          const files = await readDirFiles(topic.dir)
          mainData = (files.find((f) => f.path === main.main) as TopicFile).data
          resources = files.filter((f) => f.path !== main.main)
          const dir = repoDirOf(path)
          if (resources.length > 0 && !st.folder) {
            // 带资源：主文件所在文件夹必须是专用文件夹；新建时要求这个文件夹还不存在，避免把别的文件当成资源
            const dirTaken = dir === '' || (await this.d.git.git(repo, ['rev-parse', '--verify', '-q', `${this.branch}:${dir}`])).code === 0 || (await exists(join(repo, dir)))
            if (st.exists || dirTaken) {
              throw new Error(
                `定论失败，草稿没有入库：主题带 ${resources.length} 个资源文件，但 ${dir || '仓库根目录'} 不是这份文档的专用文件夹（带资源的 html 要独占一个文件夹，顶层只有这一个 md / html）。请用 discussion_bind 把路径改到一个新的文件夹（如 ${dir ? `${dir}/` : ''}${repoBaseName(path).replace(/\.[^.]+$/, '').replace(/\.slide$/, '')}/${repoBaseName(path)}），或去掉资源后再定论`
              )
            }
          }
          if (st.folder) for (const e of st.folder.entries) if (e.path !== repoBaseName(path) && !resources.some((r) => r.path === e.path)) removals.push(`${dir}/${e.path}`)
          if (resources.some((r) => r.path === repoBaseName(path))) throw new Error(`定论失败：资源文件 ${repoBaseName(path)} 与主文件同名`)
        }
        const scope = st.folder || resources.length > 0 ? [repoDirOf(path)] : [path]
        const blocked = await worktreeBlocked(repo, this.branch, scope, this.d.git)
        if (blocked) throw new Error(`定论失败，草稿没有入库：${blocked}。请先处理集成目录里的这些改动（或稍后重试），讨论状态未变、草稿保留`)
        let commit: string | undefined
        try {
          await put(path, mainData)
          const dir = repoDirOf(path)
          for (const r of resources) await put(`${dir}/${r.path}`, r.data)
          for (const rel of removals) {
            await unlink(join(repo, ...rel.split('/'))).catch(() => undefined)
            commitList.push(rel)
          }
          commit = await commitPaths(repo, commitList, `${repoCommitPrefix(kind)}(discussion): ${id} ${title}`, this.d.git)
        } catch (e) {
          await this.rollback(written, created, removals)
          throw new Error(`定论失败，草稿没有入库：写入或提交 ${path} 出错：${errText(e)}。讨论状态未变、草稿保留`, { cause: e })
        }
        const after = await this.state(path, kind)
        await this.d.board.patchDiscussion(id, (doc) => {
          delete doc.repoDraft
          delete doc.repoBase
          delete doc.repoConflict
          doc.repoSeen = after.hash
          doc.topicSource = { kind: 'committed', ...(commit ? { commit: short(commit) } : {}) }
        })
        this.index = undefined
        this.d.onChange()
      })
    , { create: true })
  }

  /** 写入 / 提交失败后尽力把集成目录恢复原状（失败只记日志，不掩盖原始错误）。 */
  private async rollback(written: readonly string[], created: readonly string[], removed: readonly string[]): Promise<void> {
    try {
      const repo = this.repo
      const tracked = [...written.filter((p) => !created.includes(p)), ...removed]
      for (const p of created) await rm(join(repo, ...p.split('/')), { force: true })
      if (written.length + removed.length > 0) await this.d.git.git(repo, ['--literal-pathspecs', 'reset', '-q', '--', ...written, ...removed])
      if (tracked.length > 0) await this.d.git.git(repo, ['--literal-pathspecs', 'checkout', '-q', 'HEAD', '--', ...tracked])
    } catch (e) {
      this.d.log?.(`[讨论入库] 回滚集成目录失败：${errText(e)}`)
    }
  }

  // ---------- 仓库版本（界面「与仓库文件对比」） ----------

  /** 绑定文件在集成目录里的当前版本（界面「与仓库文件对比」）：md 返回全文；text 返回原文（BOM 去掉，与预览一致）；html 返回资源目录与主文件名（预览协议用）。文件不在返回 undefined。 */
  async repoVersion(id: string): Promise<{ kind: 'md'; content: string } | { kind: 'text'; content: string } | { kind: 'html'; dir: string; main: string } | undefined> {
    const d = await this.d.board.getDiscussion(id)
    const path = d.repoPath
    const kind = path ? repoDocKind(path) : undefined
    if (!path || !kind) return undefined
    const repo = await this.locateRepo()
    const abs = join(repo, ...path.split('/'))
    if (!(await lstat(abs).catch(() => undefined))?.isFile()) return undefined
    if (kind === 'md') return { kind, content: await readFile(abs, 'utf8') }
    if (kind === 'text') return { kind, content: stripBom(await readFile(abs, 'utf8')) }
    return { kind, dir: dirname(abs), main: repoBaseName(path) }
  }

  // ---------- @ 文件 ----------

  /** 主工作分支上被 git 跟踪、可以绑定讨论的文件：md / html 文档与其余全部文本文件（缓存；主工作分支前进或集成目录换位置后失效）。索引取自集成目录的 `git ls-files`（本机看板 TK-47）。 */
  async files(): Promise<string[]> {
    // 集成目录换了位置（主工作分支被检出到别的 worktree）后缓存作废：与上次解析结果不同就重读
    const repo = await this.locateRepo()
    if (this.indexRepo !== repo) this.index = undefined
    this.indexRepo = repo
    this.index ??= await listRepoDocs(repo, this.d.git)
    return this.index
  }

  /** @ 文件补全：按路径模糊匹配；已绑定讨论的带上 D-n 与状态；输入像一个新文件的路径（looksLikeNewFilePath）但文件不存在时给出「新建文档」项。 */
  async searchFiles(query: string, limit = 30): Promise<RepoFileSearch> {
    const q = query.trim()
    const all = await this.files()
    const bound = new Map((await this.d.board.listDiscussions()).filter((x) => x.repoPath).map((x) => [x.repoPath as string, x]))
    const scored = all.flatMap((path) => {
      const score = fuzzyPathScore(path, q)
      return score === undefined ? [] : [{ path, score }]
    })
    scored.sort((a, b) => a.score - b.score || (a.path < b.path ? -1 : 1))
    const files = scored.slice(0, limit).map(({ path }): RepoFileItem => {
      const x = bound.get(path)
      return { path, kind: repoDocKind(path) as RepoDocKind, ...(x ? { discussion: { id: x.id, status: x.status, title: x.title } } : {}) }
    })
    const norm = normalizeRepoPath(q)
    const create = looksLikeNewFilePath(q) && !('error' in norm) && !all.includes(norm.path) && !bound.has(norm.path) ? norm.path : undefined
    return { files, ...(create ? { create } : {}) }
  }

  /**
   * 用户 @ 了一个文件（§4）：已绑定讨论 → 返回它；否则新建讨论并绑定（标题取文档标题，用户的话是第一条评论，状态 discussing，订阅者为 architect）。
   * 文件不存在时主题为空，由 architect 起草。
   */
  async openForFile(rawPath: string, comment: string, subscriber: string, input?: MainInput): Promise<{ discussion: Discussion; created: boolean; /** 新建时，用户那条话的编号 */ seq: number; fileExists: boolean; uncommitted?: boolean; bindError?: string }> {
    const norm = normalizeRepoPath(rawPath)
    if ('error' in norm) throw new Error(norm.error)
    return this.serial(async () => {
      const existing = await this.boundTo(norm.path)
      if (existing) return { discussion: existing, created: false, seq: 0, fileExists: !repoBindingState(existing)?.missing }
      const { path, kind } = await this.checkPathIn(norm.path)
      const st = await this.state(path, kind)
      // 标题：文档取 md 第一个一级标题 / html <title>；文本文件（代码、配置）取文件名（去扩展名）
      let title = repoDocTitle(path, '')
      // 文件在集成目录里但还没提交到主工作分支：标题照样取文档标题，主题要等它提交后才能显示
      const uncommitted = !st.exists && (await exists(join(this.repo, ...path.split('/'))))
      if (kind !== 'text' && (st.exists || uncommitted)) {
        const text = await readRepoText(this.repo, path).catch(() => undefined)
        if (text !== undefined) title = repoDocTitle(path, text)
      }
      let seq = 0
      const created = await this.d.board.createDiscussion({
        title,
        body: '',
        needsUser: false,
        createdBy: USER_AUTHOR,
        subscribers: [subscriber],
        entries: [{ at: new Date(this.d.now()).toISOString(), author: USER_AUTHOR, body: comment }],
        ...(input ? { input } : {}),
        onSaved: (n) => (seq = n)
      })
      this.hasBound = true
      // 讨论已建好（用户的话已记下）：绑定失败不丢讨论，把原因带给 architect 处理
      const bindError = await this.bindFresh(created, path, kind, REPO_ACTOR).then(
        () => undefined,
        (e: unknown) => errText(e)
      )
      this.index = undefined
      this.d.onChange()
      return { discussion: await this.d.board.getDiscussion(created.id), created: true, seq, fileExists: st.exists, ...(uncommitted ? { uncommitted } : {}), ...(bindError ? { bindError } : {}) }
    }, { create: true })
  }

  // ---------- 生命周期 ----------

  /** 项目打开：立即检查一次；之后每 5 秒看一眼主工作分支的引用文件（只 stat，不起进程），变了才检查。 */
  start(): void {
    if (this.started) return
    this.started = true
    void this.sync().catch((e: unknown) => this.d.log?.(`[讨论入库] 启动检查失败：${errText(e)}`))
    const pollMs = Math.max(this.d.pollMs ?? REPO_POLL_MS, 1000)
    const poll = (): void => {
      this.pollTimer = this.d.setTimer(() => {
        void this.tick()
          .catch((e: unknown) => this.d.log?.(`[讨论入库] 轮询失败：${errText(e)}`))
          .finally(() => {
            if (this.started) poll()
          })
      }, pollMs)
    }
    poll()
  }

  stop(): void {
    this.started = false
    if (this.pollTimer !== undefined) this.d.clearTimer(this.pollTimer)
    this.pollTimer = undefined
  }

  /** 主工作分支引用文件的签名（mtime + 大小）：提交、合并、快进、切换分支都会改变它。公共 git 目录是整个仓库共用的，从仓库目录读（不依赖集成目录存在）。 */
  private async refSignature(): Promise<string> {
    if (this.commonDir === undefined) {
      const r = await this.d.git.git(this.d.cfg().repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      if (r.code !== 0) throw new Error(r.stderr.trim())
      this.commonDir = r.stdout.trim()
    }
    const sig = async (p: string): Promise<string> => {
      const s = await stat(p).catch(() => undefined)
      return s ? `${s.mtimeMs}:${s.size}` : '-'
    }
    return (await Promise.all([sig(join(this.commonDir, 'refs', 'heads', ...this.branch.split('/'))), sig(join(this.commonDir, 'packed-refs')), sig(join(this.commonDir, 'HEAD'))])).join('|')
  }

  /** 一次轮询：引用变了（或上次有读不了的文件、到了重试时间）就检查全部已绑定的文件。返回是否做了检查。 */
  async tick(): Promise<boolean> {
    if (!this.hasBound) return false
    const sig = await this.refSignature()
    const changed = this.refSig !== undefined && sig !== this.refSig
    this.refSig = sig
    const retry = this.retryAt !== undefined && this.d.now() >= this.retryAt
    if (!changed && !retry) return false
    await this.sync()
    return true
  }
}
