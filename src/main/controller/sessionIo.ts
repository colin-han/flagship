
import type { ReviewService } from '../review/reviewService'
import { reviewSubmitHint } from '../review/reviewText'
import type { ReviewAction, ReviewMode, ReviewView } from '../../shared/review/types'
import type { SessionAction } from '../../shared/ipc'
import type { Discussion, DiscussionStatus, FlagshipEvent, ScreenSnapshot, SessionRuntime, Task } from '../../shared/types'

import type { DiscussionReads, QuestionVersion } from '@flagship/board-core'
import type { DiscussionTopicInfo } from '../../shared/discussionTopic'
import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { IPC_PUSH } from '../../shared/ipc'
import { artifactUrl } from '../artifacts/protocol'
import { repoPreviewDocId, type RepoFileSearch } from '../../shared/discussionRepo'
import type { FilePreview, RepoTreeResult } from '../../shared/fileRefs'
import type { IntegrationDirInfo } from '../../shared/integrationDir'
import { integrationLocationOfCtx, projectFileRoot } from './integration'
import { checkProjectFiles, previewProjectFile, projectFileBaseDir, repoTreeEntries, resolveProjectFile, REPO_TREE_TIMEOUT_MS, timeoutGit } from '../files/projectFiles'
import { listSubRepos, subRepoOf, subRepoTree } from '../files/subRepos'
import { isIgnoredFile, listDirs, treeStatus } from '../files/fileTreeFs'
import type { DirListing, FileTreeStatus } from '../../shared/fileRefs'
import { defaultGit } from '../update/selfUpdate'
import { USER, errMsg } from './constants'
import { visibleRuntimes } from '../../shared/roleSwitches'
import type { WindowId, ProjectContext } from './types'
import type { MainInput } from '../store/boardStore'
import type { AppController } from '../appController'

/** SessionIoService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type SessionIoServiceHost = Pick<AppController, 'bindings' | 'contexts' | 'interventions' | 'ptyHub' | 'pushProject' | 'requireBound' | 'requireSessionName' | 'notifyDiscussionReplied' | 'reportWatchdog' | 'deps'>

/** 窗口会话 / PTY / 干预 / 事件 / 讨论的界面 IPC 操作 */
export class SessionIoService {
  private interventionChain: Promise<void> = Promise.resolve()

  private readonly h: SessionIoServiceHost

  constructor(h: SessionIoServiceHost) {
    this.h = h
  }

  async getSessions(windowId: WindowId): Promise<SessionRuntime[]> {
    const slug = this.h.bindings.get(windowId)
    const ctx = slug === undefined ? undefined : this.h.contexts.get(slug)
    return ctx ? visibleRuntimes(ctx.cfg, ctx.sessions.list()) : []
  }

  async sessionAction(windowId: WindowId, role: string, action: SessionAction): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    if (!ctx.cfg.sessions.some((s) => s.role === role)) throw new Error(`角色 ${role} 不属于当前项目`)
    // 记录用户手动停止：巡检不把它当作意外离线；启动 / 重启后清除。
    const name = ctx.sessionNames[role]
    if (action === 'stop') ctx.manuallyStopped.add(name)
    else ctx.manuallyStopped.delete(name)
    if (action === 'restart-fresh') {
      await ctx.sessions.restart(role, { fresh: true })
      await ctx.events.append({ actor: USER, kind: 'session_restart', ref: name, text: `以新会话重启 ${name}（用户）：丢弃对话历史，从头开始` }).catch((e: unknown) => console.error('[重启] 写入事件失败：', errMsg(e)))
      return
    }
    if (action === 'stop') await ctx.sessions.stop(role, { persistStopped: true })
    else await ctx.sessions[action](role)
  }

  async ptySnapshot(windowId: WindowId, name: string): Promise<ScreenSnapshot | undefined> {
    this.h.requireSessionName(windowId, name)
    return this.h.ptyHub.snapshot(name)
  }

  /**
   * 进入 / 结束终端干预（null = 结束）。进入时校验会话属于本窗口项目；每次状态变化写一条中性事件，
   * 便于事后追溯 agent 行为被人为改变的时间点。切换到另一个会话视为先结束再开始。
   */
  async setIntervention(windowId: WindowId, name: string | null): Promise<void> {
    const ctx = name === null ? undefined : this.h.requireSessionName(windowId, name)
    this.recordIntervention(this.h.interventions.set(windowId, name), ctx ?? this.contextOf(windowId))
  }

  contextOf(windowId: WindowId): ProjectContext | undefined {
    const slug = this.h.bindings.get(windowId)
    return slug === undefined ? undefined : this.h.contexts.get(slug)
  }

  recordIntervention(change: { ended?: string; started?: string }, ctx: ProjectContext | undefined): void {
    if (!ctx) return
    const items = [
      { text: change.ended ? `用户结束干预 ${change.ended}` : '', ref: change.ended },
      { text: change.started ? `用户开始干预 ${change.started}` : '', ref: change.started }
    ].filter((i) => i.text !== '')
    // 串行写入：保证"结束 → 开始"的先后顺序，连续的状态变化也不会交错。
    this.interventionChain = this.interventionChain.then(async () => {
      for (const i of items) {
        try {
          await ctx.events.append({ actor: USER, kind: 'intervention', ref: i.ref, text: i.text })
        } catch (e) {
          console.error('[干预] 写入事件失败：', errMsg(e))
        }
      }
    })
  }

  async ptyWrite(windowId: WindowId, name: string, data: string): Promise<void> {
    this.h.requireSessionName(windowId, name)
    // 只有该窗口正在干预该会话时才接受用户输入；app 自身的注入（TriageBridge / 注入队列 / 登录触发）直接走 ptyHub，不经过这里。
    if (!this.h.interventions.allows(windowId, name)) {
      console.debug(`[干预] 拒绝非干预状态下的终端写入（窗口 ${windowId}，会话 ${name}）`)
      return
    }
    this.h.ptyHub.noteUserInput(name) // 窗口里的终端输入：用户在键入
    this.h.ptyHub.write(name, data)
  }

  async ptyResize(windowId: WindowId, name: string, cols: number, rows: number): Promise<void> {
    this.h.requireSessionName(windowId, name)
    this.h.ptyHub.resize(name, cols, rows)
  }

  async listEvents(windowId: WindowId, afterSeq?: number): Promise<FlagshipEvent[]> {
    return this.h.requireBound(windowId).events.list(afterSeq)
  }

  async listDiscussions(windowId: WindowId): Promise<Discussion[]> {
    return this.h.requireBound(windowId).board.listDiscussions()
  }

  /** 讨论问题陈述的历史版本（TK-131，只读）。 */
  async discussionQuestionHistory(windowId: WindowId, id: string): Promise<QuestionVersion[]> {
    return this.h.requireBound(windowId).board.questionHistory(id)
  }

  /** html 主题的预览信息（D-73）：地址、主文件、布局、版本；version 缺省 = 当前版本。主题不是 html / 该历史版本没有 html 副本返回 null。 */
  async discussionTopicInfo(windowId: WindowId, id: string, version?: number): Promise<DiscussionTopicInfo | null> {
    const ctx = this.h.requireBound(windowId)
    const info = await ctx.board.topicInfo(id, version)
    if (!info) return null
    const current = (await ctx.board.getDiscussion(id)).questionVersion ?? 1
    const docId = info.version === current ? `discussion:${id}` : `discussion:${id}@v${info.version}`
    return { url: artifactUrl(ctx.cfg.slug, docId, info.main), main: info.main, layout: info.layout, version: info.version }
  }

  /** html 主题主文件的源码（TK-569）：version 缺省 = 当前版本；取不到返回 null。 */
  async discussionTopicHtml(windowId: WindowId, id: string, version?: number): Promise<string | null> {
    const info = await this.h.requireBound(windowId).board.topicInfo(id, version)
    return info ? readFile(join(info.dir, info.main), 'utf8').catch(() => null) : null
  }

  /** 预览协议用：讨论 html 主题的资源目录；docId 形如 `discussion:D-5` 或 `discussion:D-5@v2`，不合法 / 不存在返回 undefined。 */
  async discussionTopicBaseDir(slug: string, docId: string): Promise<string | undefined> {
    const m = /^discussion:(D-\d+)(?:@(?:v(\d+)|(repo)))?$/.exec(docId)
    const ctx = this.h.contexts.get(slug)
    if (!m || !ctx) return undefined
    const id = m[1] as string
    if (m[3] !== undefined) {
      // 绑定文件在仓库里的版本（D-74「与仓库文件对比」）：资源目录 = 主文件所在目录
      const v = await ctx.repoDocs.repoVersion(id).catch(() => undefined)
      return v?.kind === 'html' ? v.dir : undefined
    }
    if (m[2] === undefined) return ctx.board.topicDir(id)
    return ctx.board.topicVersionDir(id, Number(m[2]))
  }

  /** 用户在讨论详情里绑定仓库文件 / 改路径 / 解除绑定（D-74 §2.3，path = null 解除）；返回结果说明。 */
  async discussionBind(windowId: WindowId, id: string, path: string | null): Promise<string> {
    return (await this.h.requireBound(windowId).repoDocs.bind(id, path, USER)).text
  }

  /** 用户放弃草稿：主题回到仓库文件（D-74 §3.2）。 */
  async discussionDiscardDraft(windowId: WindowId, id: string): Promise<void> {
    await this.h.requireBound(windowId).repoDocs.discardDraft(id, USER)
  }

  /** 绑定文件在仓库里的当前版本（「与仓库文件对比」）：md 给全文，text 给原文，html 给预览地址；没有绑定 / 文件不在返回 null。 */
  async discussionRepoVersion(windowId: WindowId, id: string): Promise<{ kind: 'md'; content: string } | { kind: 'text'; content: string } | { kind: 'html'; url: string } | null> {
    const ctx = this.h.requireBound(windowId)
    const v = await ctx.repoDocs.repoVersion(id)
    if (!v) return null
    return v.kind === 'html' ? { kind: 'html', url: artifactUrl(ctx.cfg.slug, repoPreviewDocId(id), v.main) } : v
  }

  /** text 主题（本机看板 D-7）的原文全文：version 缺省 = 当前版本，给了历史版本号则读该版本；该版本不是 text 格式 / 副本不存在返回 null。 */
  async discussionTextTopic(windowId: WindowId, id: string, version?: number): Promise<string | null> {
    return (await this.h.requireBound(windowId).board.textTopic(id, version)) ?? null
  }

  /** 主入口 @ 文件的补全（D-74 §4）：主工作分支上被 git 跟踪、可以绑定讨论的文件（md / html 与其余文本文件），按路径模糊匹配。 */
  async repoFileSearch(windowId: WindowId, query: string): Promise<RepoFileSearch> {
    return this.h.requireBound(windowId).repoDocs.searchFiles(query)
  }

  // ---------- 文件引用与预览（TK-488，只读，限定在项目集成目录内） ----------
  // 这里的根目录都是集成目录（检出主工作分支的目录，本机看板 TK-47），不是仓库目录 repoPath：见 ./integration.ts

  /**
   * 集成目录的信息（界面据此显示正在浏览的目录与分支、识别文件引用的根目录）：主工作分支已经检出时是它所在的 worktree，
   * 还没有检出时是它应该在的位置（此时 exists = false）。界面不自己拼这个路径。
   */
  async integrationDirInfo(windowId: WindowId): Promise<IntegrationDirInfo> {
    const ctx = this.h.requireBound(windowId)
    const loc = await integrationLocationOfCtx(ctx)
    // 仓库目录也给真实路径：界面用它判断「是不是同一个目录」（dir 是真实路径， macOS 上 /tmp 与 /private/var 这类符号链接要归一）
    const repoPath = await realpath(ctx.cfg.repoPath).catch(() => ctx.cfg.repoPath)
    return { slug: ctx.cfg.slug, dir: loc.dir, branch: loc.branch, exists: loc.exists, repoPath }
  }

  /** 批量检查哪些相对路径是集成目录里真实存在的文件；集成目录还没创建时都不存在（这里只返回真假，原因看文件树 / 预览）。 */
  async fileRefsCheck(windowId: WindowId, paths: string[]): Promise<Record<string, boolean>> {
    const ctx = this.h.requireBound(windowId)
    const root = await projectFileRoot(ctx).catch(() => undefined)
    return root === undefined ? Object.fromEntries(paths.map((p) => [p, false])) : checkProjectFiles(root, paths)
  }

  /** 文件预览；带上绑定了该文件的讨论（D-74）。集成目录还没创建时抛错说明原因。 */
  async filePreview(windowId: WindowId, path: string): Promise<FilePreview | null> {
    const ctx = this.h.requireBound(windowId)
    const root = await projectFileRoot(ctx)
    let subRepo: string | undefined
    const p = await previewProjectFile(root, path, {
      lastCommit: async (rel) => {
        // 子仓库里的文件取子仓库自己的提交记录
        subRepo = await subRepoOf(root, rel)
        const [dir, file] = subRepo === undefined ? [root, rel] : [join(root, subRepo), rel.slice(subRepo.length + 1)]
        const out = (await defaultGit(dir, ['log', '-1', '--format=%h%x1f%s%x1f%cI', '--', file])).trim()
        const [hash, subject, date] = out.split('\x1f')
        return hash && subject !== undefined && date ? { hash, subject, date } : undefined
      },
      htmlUrl: (rel) => artifactUrl(ctx.cfg.slug, `file:${rel}`, rel.split('/').pop() as string)
    })
    if (!p) return null
    if (subRepo !== undefined) p.subRepo = subRepo
    else if (await isIgnoredFile(root, p.path)) p.ignored = true
    const d = (await ctx.board.listDiscussions()).find((x) => x.repoPath === p.path)
    return d ? { ...p, discussion: { id: d.id, title: d.title, status: d.status } } : p
  }

  /** 右栏「文件」页：集成目录文件树（TK-32，只读；git ls-files，10 秒超时、2 万条上限；git 失败向上抛）。子仓库只给位置与分支（TK-610）。 */
  async repoTree(windowId: WindowId): Promise<RepoTreeResult> {
    const root = await projectFileRoot(this.h.requireBound(windowId))
    const git = timeoutGit(defaultGit, REPO_TREE_TIMEOUT_MS)
    const [main, repos] = await Promise.all([repoTreeEntries(root, git), listSubRepos(root, git)])
    if (repos.length === 0) return main
    return { ...main, files: main.files.filter((f) => !repos.some((r) => f === r.path || f.startsWith(`${r.path}/`))), repos }
  }

  /** 一个子仓库的文件（TK-610）：超时与条目上限各算各的。 */
  async repoSubTree(windowId: WindowId, repo: string): Promise<RepoTreeResult> {
    const root = await projectFileRoot(this.h.requireBound(windowId))
    return subRepoTree(root, repo, timeoutGit(defaultGit, REPO_TREE_TIMEOUT_MS))
  }

  /** 「文件」页展开目录：读磁盘（TK-610）。 */
  async fileTreeList(windowId: WindowId, dirs: string[]): Promise<DirListing[]> {
    return listDirs(await projectFileRoot(this.h.requireBound(windowId)), dirs)
  }

  async fileTreeStatus(windowId: WindowId): Promise<FileTreeStatus> {
    return treeStatus(await projectFileRoot(this.h.requireBound(windowId)))
  }

  /** 在系统文件管理器中显示该文件。 */
  async fileReveal(windowId: WindowId, path: string): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    const f = await resolveProjectFile((await integrationLocationOfCtx(ctx)).dir, path)
    if (!f) throw new Error('文件不存在')
    this.h.deps.host.revealPath?.(f.real)
  }

  /** 预览协议用：`file:<相对路径>` 文档的资源目录（主文件所在目录）；不合法 / 不存在返回 undefined。 */
  async projectFileBaseDir(slug: string, docId: string): Promise<string | undefined> {
    const ctx = this.h.contexts.get(slug)
    if (!ctx || !docId.startsWith('file:')) return undefined
    return projectFileBaseDir((await integrationLocationOfCtx(ctx)).dir, docId.slice('file:'.length))
  }

  async listTasks(windowId: WindowId): Promise<Task[]> {
    return this.h.requireBound(windowId).board.listTasks()
  }

  async replyDiscussion(windowId: WindowId, id: string, body: string, status?: DiscussionStatus, input?: MainInput): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    let seq = 0
    const d = await ctx.board.replyDiscussion(id, USER, body, status, { answerIfNeedsUser: true, onSaved: (n) => (seq = n), ...(input ? { input } : {}) })
    // 从主入口回复审查讨论，与在审查里提意见一样：之前点的「合入」作废
    if (d.review)
      await ctx.reviews.withdraw(id).catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e)
        console.error(`[直改] 撤回 ${id} 的合入失败：`, msg)
        // 「合入」可能仍然有效，之后会被自动合入而用户不知道：告诉用户去审查里处理
        this.h.reportWatchdog({ slug: ctx.cfg.slug, session: `${ctx.cfg.slug}-architect`, label: '直改的合入没有撤回', detail: `审查讨论 ${id} 的「合入」撤回失败（${msg}），它可能仍会被自动合入；你的回复已保存，请到审查里处理`, level: 'error' })
      })
    this.h.notifyDiscussionReplied(ctx, d, body, seq)
  }

  // ---------- 审查讨论（D-122） ----------

  reviewView(windowId: WindowId, id: string, version?: number, mode?: ReviewMode): Promise<ReviewView> {
    return this.h.requireBound(windowId).reviews.view(id, version, mode)
  }

  reviewSaveDraft(windowId: WindowId, id: string, draft: Parameters<ReviewService['saveDraft']>[1]): Promise<void> {
    return this.h.requireBound(windowId).reviews.saveDraft(id, draft)
  }

  reviewDeleteDraft(windowId: WindowId, id: string, draftId: string): Promise<void> {
    return this.h.requireBound(windowId).reviews.deleteDraft(id, draftId)
  }

  reviewSaveOverall(windowId: WindowId, id: string, text: string): Promise<void> {
    return this.h.requireBound(windowId).reviews.saveOverallDraft(id, text)
  }

  /** 按行意见草稿与整体意见一次提交，并作为一条消息发给 Architect。 */
  async reviewSubmit(windowId: WindowId, id: string, overall: string): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    const r = await ctx.reviews.submit(id, overall)
    this.h.notifyDiscussionReplied(ctx, r.discussion, `${r.text}${reviewSubmitHint(id)}`, r.seq)
  }

  reviewAction(windowId: WindowId, id: string, action: ReviewAction, version: number): Promise<string> {
    return this.h.requireBound(windowId).reviews.runAction(id, action, version)
  }

  /** 讨论已读状态快照（TK-306）。 */
  async discussionReads(windowId: WindowId): Promise<DiscussionReads> {
    return this.h.requireBound(windowId).board.discussionReads()
  }

  async discussionMarkRead(windowId: WindowId, id: string): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    if (await ctx.board.markDiscussionRead(id)) this.h.pushProject(ctx.cfg.slug, IPC_PUSH.boardChanged)
  }

  async discussionMarkUnread(windowId: WindowId, id: string): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    if (await ctx.board.markDiscussionUnread(id)) this.h.pushProject(ctx.cfg.slug, IPC_PUSH.boardChanged)
  }

  async setDiscussionPinned(windowId: WindowId, id: string, pinned: boolean): Promise<void> {
    await this.h.requireBound(windowId).board.setDiscussionPinned(id, USER, pinned)
  }

  /** 改讨论状态；closed（作废）必须带原因，作为一条留言写入（TK-469）。 */
  async setDiscussionStatus(windowId: WindowId, id: string, status: DiscussionStatus, reason?: string): Promise<void> {
    const board = this.h.requireBound(windowId).board
    if (status === 'closed') {
      const text = reason?.trim() ?? ''
      if (text === '') throw new Error('关闭讨论必须填写原因')
      await board.replyDiscussion(id, USER, `已关闭：${text}`, 'closed')
      return
    }
    await board.setDiscussionStatus(id, USER, status)
  }
}
